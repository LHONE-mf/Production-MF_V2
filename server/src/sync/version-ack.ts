import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { eligibleMixInputs } from '../inventory.js'
import { validEventSignature, ackSchema, type VersionAck } from './sync-event.js'
import type { registerProductionOrders } from '../orders/production-orders.js'

type Start = { id: string; event_id: string; order_id: string; order_version_id: string; assignment_revision: number }
type Params = { operationId: string }
export type PreviewMix = ReturnType<typeof registerProductionOrders>
type VerifyAck = (tx: PoolClient, actor: AuthorizedActor, event: VersionAck) => Promise<void>

// A historical receipt proves delivery only. Never renew a permit or infer activation from it.
export async function storedVersionAck(tx: PoolClient, org: string, start: string, operation: string,
  base: string, proposal: string, through?: string) {
  const { rows } = await tx.query(`
    SELECT e.original, d.public_key, e.event_id AS "eventId", e.author_id AS "authorId", encode(e.original_hash,'hex') AS hash,
      e.original::jsonb#>>'{payload,completed}' AS completed, e.original::jsonb#>>'{payload,reason}' AS reason,
      e.original::jsonb#>'{payload,evidence,diff}' AS diff, to_jsonb(e.received_at) AS "receivedAt"
    FROM operation_version_acknowledgements a JOIN server_events e USING(org_id,event_id)
    JOIN devices d ON (d.org_id,d.id)=(e.org_id,e.device_id)
    JOIN event_processing p USING(event_id)
    JOIN start_authorizations s ON (s.org_id,s.order_id,s.order_version_id,s.operation_id,s.employee_id)=
      (a.org_id,a.order_id,a.base_version_id,a.operation_id,a.employee_id)
    JOIN command_idempotency c ON (c.org_id,c.operation,c.actor_scope,c.request_id)=
      (e.org_id,e.kind,e.author_id::text||':'||e.device_id::text,e.event_id)
    WHERE (a.org_id,s.id,a.operation_id,a.base_version_id,a.version_id)=($1,$2,$3,$4,$5)
      AND e.kind='operation_version_acknowledged' AND e.author_id=a.employee_id AND p.status='received'
      AND ($6::timestamptz IS NULL OR e.received_at <= $6) AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND lower(e.original::jsonb->>'eventId')=e.event_id::text
      AND e.original::jsonb @> jsonb_build_object('type',e.kind,'authorId',e.author_id,
        'deviceId',e.device_id,'startAuthorizationId',s.id,'versionId',a.base_version_id,
        'payload',jsonb_build_object('operationId',a.operation_id,'versionId',a.version_id))
      AND c.status_code=200 AND c.response = jsonb_build_object('eventId',e.original::jsonb->>'eventId','authorId',e.author_id,
        'deviceId',e.device_id,'receivedAt',to_char(e.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'operationId',a.operation_id,'startAuthorizationId',s.id,'proposalId',a.version_id,
        'baseVersionId',a.base_version_id,'originalHash',encode(e.original_hash,'hex'),'applied',false)`,
  [org, start, operation, base, proposal, through])
  if (rows.length !== 1) return
  const { original, public_key, ...ack } = rows[0]
  const event: VersionAck = JSON.parse(original)
  if (!validEventSignature(event, public_key)) return
  return ack
}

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
    const { rows: [decision] } = await tx.query(`
      SELECT v.id, v.reason, v.author_id AS "authorId", to_jsonb(v.at) AS "proposedAt",
        d.action, d.reason AS "decisionReason", d.author_id AS "approvedBy", to_jsonb(d.at) AS "approvedAt"
      FROM production_order_versions v JOIN order_decisions d ON (d.org_id,d.order_id,d.version_id)=(v.org_id,v.order_id,v.id)
      WHERE (v.org_id,v.order_id,v.base_version_id)=($1,$2,$3) AND v.proposal AND d.action IN ('approve','force_approve')
      ORDER BY v.version DESC LIMIT 1`, [org, start.order_id, start.order_version_id])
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
        const { rows: [saved] } = await tx.query(`
          INSERT INTO server_events(org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING received_at`,
        [org, eventId, authorId, deviceId, type, original, hash, actor.access_revision])
        if (!saved) return stale()
        const ack = await tx.query(`
          INSERT INTO operation_version_acknowledgements(org_id,order_id,operation_id,employee_id,base_version_id,version_id,event_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [org, start.order_id, operation, authorId, versionId, payload.versionId, eventId])
        if (!ack.rowCount) return stale()
        await tx.query("INSERT INTO event_processing(event_id,status) VALUES ($1,'received')", [eventId])
        const body = { eventId, authorId, deviceId, operationId: operation, startAuthorizationId, baseVersionId: versionId,
          proposalId: payload.versionId, applied: false, originalHash: hash.toString('hex'), receivedAt: saved.received_at.toISOString() }
        await audit(tx, org, type, { actor: authorId, device: deviceId, reason: payload.reason, detail: body })
        return { status: 200, body }
      })
      if (outcome.replayed) {
        const ack = await storedVersionAck(tx, org, startAuthorizationId, operation, versionId, payload.versionId)
        if (ack?.eventId !== eventId.toLowerCase() || ack.hash !== hash.toString('hex')) {
          return fail(409, 'idempotency_mismatch', 'Не удалось сверить квитанцию с подписанным оригиналом. Сохраните его для повтора')
        }
      }
      return outcome
    })
    return reply.code(result.status).send(result.body)
  })
}
