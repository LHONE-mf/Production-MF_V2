import { randomUUID, verify } from 'node:crypto'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret } from '../../db.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { matchesRequirements, type BatchFacts } from './mixing-batch.js'

export type Submission = { versionId: string; startAuthorizationId: string; snapshot?: string; signedOriginal?: string }

// Only the signed command travels between devices and server. An applied server fact
// has its own kind, readings and revision. Never infer one from a signature.
export async function verifySubmission(tx: PoolClient, actor: AuthorizedActor, operationId: string,
  key: string, input: Submission, fail: RouteAccess['fail']) {
  const { signedOriginal, versionId, startAuthorizationId, snapshot } = input
  if (signedOriginal === undefined) return
  const denied = () => fail(403, 'permission_denied', 'Проверьте подпись передачи и устройство')
  let parsed
  try { parsed = JSON.parse(signedOriginal) } catch { return denied() }
  const { occurredAt, deviceSignature } = parsed ?? {}
  if (!snapshot || typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt)) ||
      typeof deviceSignature !== 'string' || key !== key.toLowerCase()) return denied()
  const event = { type: 'mixing_submission', eventId: key, authorId: actor.employee_id, deviceId: actor.device_id,
    operationId, versionId, startAuthorizationId, snapshot, occurredAt }
  if (signedOriginal !== canonicalJson({ ...event, deviceSignature })) return denied()
  const { rows: [device] } = await tx.query(
    "SELECT public_key FROM devices WHERE org_id=$1 AND id=$2 AND status='approved'", [actor.org_id, actor.device_id])
  const signature = Buffer.from(deviceSignature, 'base64')
  if (!device || signature.toString('base64') !== deviceSignature ||
      !verify('sha256', Buffer.from(canonicalJson(event)), { key: device.public_key, type: 'spki', format: 'der' }, signature)) return denied()
  return { event, original: signedOriginal }
}

export async function conflictSubmission(tx: PoolClient, actor: AuthorizedActor, batch: BatchFacts,
  signed: NonNullable<Awaited<ReturnType<typeof verifySubmission>>>, fail: RouteAccess['fail']) {
  const { event, original } = signed
  const { eventId, operationId, versionId, startAuthorizationId, authorId, deviceId, occurredAt } = event
  const org = actor.org_id
  if (!batch.transition || batch.startVersion !== versionId || batch.id !== startAuthorizationId ||
      !await matchesRequirements(tx, org, batch, operationId)) {
    return fail(409, 'version_stale', 'Проверьте версию передачи')
  }
  const hash = hashSecret(original)
  const { rows: [saved] } = await tx.query(`
    INSERT INTO server_events(org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING received_at`,
  [org, eventId, authorId, deviceId, event.type, original, hash, actor.access_revision])
  if (!saved) return fail(409, 'idempotency_mismatch', 'Идентификатор передачи уже использован')
  const conflictId = randomUUID()
  await tx.query(`INSERT INTO event_processing(event_id,status,reason_code,conflict_id)
    VALUES ($1,'conflict','late_mixing_submission',$2)`, [eventId, conflictId])
  const body = { code: 'late_mixing_submission', status: 'conflict', conflictId, eventId, operationId, versionId,
    startAuthorizationId, authorId, deviceId, occurredAt, receivedAt: saved.received_at.toISOString(),
    originalHash: hash.toString('hex'), requirementsVersionId: batch.effective.version, transitionId: batch.transition.eventId,
    message: 'Передача сохранена как конфликт прежней версии. Закрытие замеса заблокировано.' }
  await audit(tx, org, event.type, { actor: authorId, device: deviceId, detail: body })
  return { status: 409, body }
}

// No approved release predicate yet. Missing processing or receipt must never lift the block.
export async function lateSubmissions(tx: PoolClient, org: string, start: string) {
  return (await tx.query(`
    SELECT e.event_id AS "eventId", e.author_id AS "authorId", e.received_at AS "receivedAt",
      e.original::jsonb->>'versionId' AS "versionId", p.conflict_id AS "conflictId"
    FROM server_events e LEFT JOIN event_processing p USING(event_id)
    WHERE e.org_id=$1 AND e.kind='mixing_submission' AND e.original::jsonb->>'startAuthorizationId'=$2
    ORDER BY e.received_at,e.event_id`, [org, start])).rows
}
