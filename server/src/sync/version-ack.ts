import { requireOpenMix } from '../orders/mixing/mixing-batch.js'
import { mixingIndicator } from '../documents/order-planning.js'
import { readBatch } from '../orders/mixing/mixing-measurements.js'
import { singleOutput } from '../orders/mixing/mixing-close.js'
import { submissionDraws } from '../orders/mixing/mixing-consumption.js'
import { approvedChange, storedVersionAck } from '../orders/mixing/mixing-signatures.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { eligibleMixInputs } from '../inventory.js'
import { ackSchema, type VersionAck } from './sync-event.js'
import type { registerProductionOrders } from '../orders/production-orders.js'

type Start = { id: string; event_id: string; order_id: string; order_version_id: string; assignment_revision: number }
type Params = { operationId: string }
export type PreviewMix = ReturnType<typeof registerProductionOrders>
type VerifyAck = (tx: PoolClient, actor: AuthorizedActor, event: VersionAck) => Promise<void>

export function registerVersionAck(api: FastifyInstance, { withAccess, command, fail }: RouteAccess, verify: VerifyAck,
  preview: PreviewMix, originals: WeakMap<FastifyRequest, string>) {
  const path = '/operations/:operationId/version-acknowledgements'
  const params = { type: 'object', required: ['operationId'], properties: { operationId: { type: 'string', pattern: uuidPattern } } }
  const denied = () => fail(403, 'permission_denied', 'Требуется личное назначение оператора запуска')
  const stale = () => fail(409, 'version_stale', 'Обновите утверждённые различия и факты до передачи')

  async function assignment(tx: PoolClient, actor: AuthorizedActor, operation: string) {
    if (actor.role !== 'operator' || !actor.device_id) return denied()
    const { rows: [start] } = await tx.query<Start>(`
      SELECT a.id, a.event_id, a.order_id, a.order_version_id, a.assignment_revision FROM start_authorizations a
      JOIN current_operation_assignments x ON (x.org_id,x.operation_id,x.employee_id,x.revision)=
        (a.org_id,a.operation_id,a.employee_id,a.assignment_revision)
      JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
      JOIN employee_workshops w ON (w.org_id,w.employee_id,w.workshop_id)=(a.org_id,a.employee_id,o.workshop_id)
      WHERE (a.org_id,a.operation_id,a.employee_id)=($1,$2,$3) AND a.used_at IS NOT NULL`,
    [actor.org_id, operation, actor.employee_id])
    return start ?? denied()
  }

  async function evidence(tx: PoolClient, actor: AuthorizedActor, operation: string, start: Start) {
    const org = actor.org_id
    // Only new evidence depends on live admission and quality. Replay returns the stored receipt.
    await requireOpenMix(tx, org, operation, fail)
    const admission = await tx.query(`
      SELECT FROM start_authorizations a
      JOIN server_events e ON (e.org_id,e.event_id,e.author_id,e.device_id,e.scope_revision)=
        (a.org_id,a.event_id,a.employee_id,a.device_id,a.access_revision)
      JOIN command_idempotency c ON c.org_id=a.org_id AND c.actor_scope=a.employee_id::text || ':' || a.device_id::text
        AND c.operation='critical_start_confirm' AND c.status_code=200
      WHERE (a.org_id,a.id)=($1,$2) AND a.used_at>=a.authorized_at AND a.used_at<=clock_timestamp()
        AND e.original::jsonb->>'unit'=a.unit
        AND (e.original::jsonb->>'requestedQuantity')::numeric=a.max_quantity
        AND (e.original::jsonb->>'authorizedAt')::timestamptz=a.authorized_at
        AND c.response @> jsonb_build_object('operationId',a.operation_id,'versionId',a.order_version_id,'startAuthorizationId',a.id)
        AND (c.response->>'startedAt')::timestamptz=a.used_at
        AND EXISTS (
          SELECT FROM command_idempotency permit
          WHERE (permit.org_id,permit.actor_scope,permit.operation,permit.status_code)=(a.org_id,c.actor_scope,'critical_start',200)
            AND permit.response->>'startAuthorizationId'=a.id::text
            AND permit.response->>'authorizedAt'=e.original::jsonb->>'authorizedAt'
            AND ARRAY(SELECT jsonb_array_elements_text(permit.response->'reservationIds') ORDER BY 1)=
              ARRAY(SELECT id::text FROM reservations WHERE org_id=a.org_id AND authorization_id=a.id ORDER BY 1))`, [org, start.id])
    if (admission.rowCount !== 1) return stale()
    if (!await eligibleMixInputs(tx, org, start.id)) {
      return fail(409, 'quality_restricted', 'Проверьте качество сырья и обеспечение резервов замеса')
    }
    const decision = await approvedChange(tx, org, start.order_id, start.order_version_id)
    if (!decision) return stale()
    // reviewProposal also requires this to be the latest version, including undecided proposals.
    const diff = await preview(tx, actor, start.order_id, decision.id)
    if (!diff.projection || diff.operationId !== operation || diff.projection.startAuthorizationId !== start.id) return stale()
    const { rows: facts } = await tx.query(`
      SELECT e.kind, to_jsonb(e.received_at) AS "receivedAt", e.event_id AS "eventId", encode(e.original_hash,'hex') AS hash,
        coalesce(doc->>'versionId',doc#>>'{payload,versionId}') AS "versionId",
        doc#>>'{payload,measurementId}' AS "measurementId", doc->>'correctionId' AS "correctionId",
        p.status='applied' AND NOT EXISTS (SELECT FROM event_variants v WHERE v.event_id=e.event_id)
          AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
          AND doc @> jsonb_build_object('eventId',e.event_id,'authorId',e.author_id,'type',e.kind,'deviceId',e.device_id)
          AND lower(coalesce(doc->>'operationId',doc#>>'{payload,operationId}'))=$3 AS valid
      FROM server_events e LEFT JOIN event_processing p USING(event_id)
      CROSS JOIN LATERAL (SELECT e.original::jsonb AS doc) original
      WHERE e.org_id=$1 AND e.kind <> 'operation_version_acknowledged'
        AND lower(coalesce(doc->>'startAuthorizationId',doc#>>'{payload,startAuthorizationId}'))=$2
      ORDER BY e.event_id`, [org, start.id, operation])
    if (!facts.some(f => f.kind === 'critical_start_authorized' && f.eventId === start.event_id) ||
        facts.some(f => !f.valid || f.versionId?.toLowerCase() !== start.order_version_id)) return stale()
    const reference = diff.viscosity
    if (reference && (!facts.some(f => f.kind === 'measurement_recorded' && f.measurementId?.toLowerCase() === reference.measurementId) ||
        (reference.correctionId && !facts.some(f => f.kind === 'measurement_corrected' && f.correctionId === reference.correctionId)))) return stale()
    return { applied: false, orderId: start.order_id, assignmentRevision: start.assignment_revision, decision, diff, facts }
  }

  api.get<{ Params: Params }>(path, { schema: { params } }, request => withAccess(request, 'read', 'active', async (tx, actor) => {
    const operation = request.params.operationId.toLowerCase()
    if (request.protocol !== 'https') return denied()
    return evidence(tx, actor, operation, await assignment(tx, actor, operation))
  }))

  api.post<{ Params: Params; Body: VersionAck }>(path, { bodyLimit: 48 * 1024, schema: { params, body: ackSchema } }, async (request, reply) => {
    const operation = request.params.operationId.toLowerCase()
    const event = request.body
    const { eventId, authorId, deviceId, type, versionId, startAuthorizationId, payload } = event
    const apply = type === 'operation_version_apply'
    const original = originals.get(request)
    if (!original || request.protocol !== 'https') return denied()
    if (request.headers['idempotency-key'] !== eventId || !payload.reason.trim() || !payload.completed.trim()) {
      return fail(400, 'invalid_request', 'Укажите ключ события, причину и выполненную часть')
    }
    const result = await withAccess(request, 'write', 'active', async (tx, actor) => {
      if (actor.employee_id !== authorId || actor.device_id !== deviceId) return denied()
      const start = await assignment(tx, actor, operation)
      const org = actor.org_id
      const hash = hashSecret(original)
      const outcome = await command(tx, request, org, authorId + ':' + deviceId, type, [operation, hash.toString('hex')], async () => {
        await verify(tx, actor, event)
        const current = await evidence(tx, actor, operation, start)
        const signedAt = Date.parse(event.occurredAt)
        if (start.id !== startAuthorizationId || start.order_version_id !== versionId || payload.operationId !== operation ||
            payload.versionId !== current.decision.id || versionId === payload.versionId ||
            signedAt < Date.parse(current.decision.approvedAt) || current.facts.some(f => signedAt < Date.parse(f.receivedAt)) ||
            canonicalJson(current) !== canonicalJson(payload.evidence)) return stale()
        if (apply && (current.diff.field !== 'viscosityTarget' || event.offlineProof.elapsedMillis !== 0 ||
            (await tx.query('SELECT FROM reservations WHERE org_id=$1 AND authorization_id=$2 AND remaining<>0',
              [org, start.id])).rowCount)) return stale()
        const { rows: [saved] } = await tx.query(`
          INSERT INTO server_events(org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING received_at`,
        [org, eventId, authorId, deviceId, type, original, hash, actor.access_revision])
        if (!saved) return stale()
        const ack = await tx.query(`
          INSERT INTO ${apply ? 'operation_version_applications' : 'operation_version_acknowledgements'}(org_id,order_id,operation_id,employee_id,base_version_id,version_id,event_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [org, start.order_id, operation, authorId, versionId, payload.versionId, eventId])
        if (!ack.rowCount) return stale()
        await tx.query("INSERT INTO event_processing(event_id,status) VALUES ($1,$2)", [eventId, apply ? 'applied' : 'received'])
        const body = { eventId, authorId, deviceId, operationId: operation, startAuthorizationId, baseVersionId: versionId,
          proposalId: payload.versionId, applied: apply, originalHash: hash.toString('hex'), receivedAt: saved.received_at.toISOString() }
        await audit(tx, org, type, { actor: authorId, device: deviceId, reason: payload.reason, detail: body })
        return { status: 200, body }
      })
      // Validate the persisted boundary, including the new receipt, before committing any change.
      if (apply && !outcome.replayed) {
        const { batch, verified, coverage, units } = await readBatch(tx, actor, operation, fail)
        if (!verified || batch.transition?.eventId !== eventId.toLowerCase()) return stale()
        const { requirements } = singleOutput(batch, fail)
        if (mixingIndicator.enum.some(code => !units[code]) ||
            [...requirements.targets ?? [], ...requirements.criteria ?? []].some(row => !row.mixingIndicator)) return stale()
        await submissionDraws(tx, actor, operation, fail, coverage, batch)
      }
      if (outcome.replayed) {
        const ack = await storedVersionAck(tx, org, startAuthorizationId, operation, versionId, payload.versionId, undefined, apply)
        if (ack?.eventId !== eventId.toLowerCase() || ack.hash !== hash.toString('hex')) {
          return fail(409, 'idempotency_mismatch', 'Не удалось сверить квитанцию с подписанным оригиналом. Сохраните его для повтора')
        }
      }
      return outcome
    })
    return reply.code(result.status).send(result.body)
  })
}
