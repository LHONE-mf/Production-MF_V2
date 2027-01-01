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

// Keep the original in the blocking set even if its status, receipt or ACK cannot be verified.
export async function lateSubmissions(tx: PoolClient, org: string, operation: string, batch: BatchFacts) {
  const { transition, id, startVersion, effective } = batch
  const { rows } = await tx.query(`
    SELECT e.event_id AS "eventId", e.author_id AS "authorId", to_jsonb(e.received_at) AS "receivedAt",
      e.original::jsonb->>'versionId' AS "versionId", p.conflict_id AS "conflictId",
      e.original AS original, encode(e.original_hash,'hex') AS hash,
      r.author_id AS chief, r.reason, r.decided_at AS "decidedAt", r.evidence,
      p.status='conflict' AND p.reason_code='late_mixing_submission' AND p.conflict_id IS NOT NULL
      AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND e.original::jsonb @> jsonb_build_object('type',e.kind,'eventId',e.event_id,'authorId',e.author_id,
        'deviceId',e.device_id,'operationId',$3::text,'versionId',$4::text)
      AND c.status_code=409 AND c.response @> jsonb_build_object('code',p.reason_code,'status',p.status,
        'conflictId',p.conflict_id,'eventId',e.event_id,'originalHash',encode(e.original_hash,'hex'),
        'operationId',$3::text,'versionId',$4::text,'startAuthorizationId',$2::text,'authorId',e.author_id,
        'deviceId',e.device_id,'requirementsVersionId',$5::text,'transitionId',$6::text) AS valid
    FROM server_events e LEFT JOIN event_processing p USING(event_id)
    LEFT JOIN command_idempotency c ON (c.org_id,c.operation,c.actor_scope,c.request_id)=
      (e.org_id,'mixing_submitted',e.author_id::text||':'||e.device_id::text,e.event_id)
    LEFT JOIN submission_resolutions r ON (r.org_id,r.event_id,r.conflict_id)=(e.org_id,e.event_id,p.conflict_id)
    WHERE e.org_id=$1 AND e.kind='mixing_submission' AND e.original::jsonb->>'startAuthorizationId'=$2
    ORDER BY e.received_at,e.event_id`, [org, id, operation, startVersion, effective.version, transition?.eventId])
  if (!rows.length) return { pending: [], resolved: [] }
  const { rows: [ack] } = await tx.query(`
    SELECT e.event_id AS "eventId", e.author_id AS "authorId", encode(e.original_hash,'hex') AS hash,
      e.original::jsonb#>>'{payload,completed}' AS completed, e.original::jsonb#>>'{payload,reason}' AS reason,
      e.original::jsonb#>'{payload,evidence,diff}' AS diff, to_jsonb(e.received_at) AS "receivedAt"
    FROM operation_version_acknowledgements a JOIN server_events e USING(org_id,event_id)
    JOIN event_processing p USING(event_id)
    JOIN start_authorizations s ON (s.org_id,s.operation_id,s.employee_id)=(a.org_id,a.operation_id,a.employee_id)
    JOIN command_idempotency c ON (c.org_id,c.operation,c.actor_scope,c.request_id)=
      (e.org_id,e.kind,e.author_id::text||':'||e.device_id::text,e.event_id)
    WHERE (a.org_id,s.id,a.operation_id,a.base_version_id,a.version_id)=($1,$2,$3,$4,$5)
      AND e.kind='operation_version_acknowledged' AND e.author_id=a.employee_id AND p.status='received'
      AND e.received_at <= $6 AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND e.original::jsonb @> jsonb_build_object('type',e.kind,'eventId',e.event_id,'authorId',e.author_id,
        'deviceId',e.device_id,'startAuthorizationId',s.id,'versionId',a.base_version_id,
        'payload',jsonb_build_object('operationId',a.operation_id,'versionId',a.version_id))
      AND c.status_code=200 AND c.response @> jsonb_build_object('eventId',e.event_id,'authorId',e.author_id,
        'operationId',a.operation_id,'startAuthorizationId',s.id,'proposalId',a.version_id,
        'baseVersionId',a.base_version_id,'originalHash',encode(e.original_hash,'hex'),'applied',false)`,
  [org, id, operation, startVersion, effective.version, transition?.effectiveAt])
  const pending = [], resolved = []
  for (const { original, hash, valid, evidence, chief, reason, decidedAt, ...source } of rows) {
    const verified = valid && transition && ack && ack.diff?.field === transition.field &&
      ack.diff.nextStage === transition.nextStage && canonicalJson(ack.diff.viscosity) === canonicalJson(transition.viscosity)
    const binding = verified ? { hash, transition, ack } : undefined
    if (binding && chief && canonicalJson(evidence.binding) === canonicalJson(binding)) {
      resolved.push({ ...source, chief, reason, decidedAt, original, hash })
    } else pending.push({ source, original, binding: chief ? undefined : binding })
  }
  return { pending, resolved }
}
