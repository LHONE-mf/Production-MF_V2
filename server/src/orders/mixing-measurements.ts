import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import type { RouteAccess } from '../identity/route-access.js'
import { assignedOperator } from './operation-assignments.js'

type Reading = {
  measurementId: string; versionId: string; startAuthorizationId: string; lotId?: string;
  occurredAt: string; parameter: string; value: string; unit: string; sampleContext: Record<string, string>;
}

const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number) => ({
  type: 'string', maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$',
})

export function registerMixingMeasurements(api: FastifyInstance, { withAccess, fail, command }: RouteAccess) {
  api.post<{ Params: { operationId: string }; Body: Reading }>('/operations/:operationId/measurements', {
    schema: {
      params: { type: 'object', properties: { operationId: uuid }, required: ['operationId'] },
      body: {
        type: 'object', additionalProperties: false,
        required: ['measurementId', 'versionId', 'startAuthorizationId', 'occurredAt', 'parameter', 'value', 'unit', 'sampleContext'],
        properties: {
          measurementId: uuid, versionId: uuid, startAuthorizationId: uuid, lotId: uuid,
          occurredAt: { type: 'string', format: 'date-time' }, parameter: text(160), unit: text(32),
          value: { type: 'string', maxLength: 36, pattern: '^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$' },
          sampleContext: { type: 'object', maxProperties: 32, propertyNames: text(80), additionalProperties: text(400) },
        },
      },
    },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const input = request.body
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const org = actor.org_id
      const authorId = actor.employee_id
      const deviceId = actor.device_id
      if (actor.role !== 'operator' || !deviceId || !await assignedOperator(tx, actor, operationId)) {
        return fail(403, 'permission_denied', 'Измерение вносит назначенный оператор участка')
      }
      return command(tx, request, org, authorId + ':' + deviceId, 'measurement_recorded',
        [operationId, canonicalJson(input)], async () => {
          const { startAuthorizationId, versionId, measurementId, occurredAt, parameter, unit, value, sampleContext } = input
          const { rows: [start] } = await tx.query<{ used_at: Date; now: Date }>(`
            SELECT used_at, clock_timestamp() AS now FROM start_authorizations
            WHERE (org_id,operation_id,id,order_version_id)=($1,$2,$3,$4) AND used_at IS NOT NULL`,
          [org, operationId, startAuthorizationId, versionId])
          if (!start) return fail(409, 'version_stale', 'Нет подтверждённого старта этого замеса по указанной версии')
          const at = Date.parse(occurredAt)
          if (!Number.isFinite(at) || at < start.used_at.getTime() || at > start.now.getTime()) {
            return fail(400, 'invalid_request', 'Проверьте время измерения относительно старта и времени сервера')
          }
          if (input.lotId && !(await tx.query(`
            SELECT 1 FROM reservations r JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
            WHERE (r.org_id,r.authorization_id,p.lot_id)=($1,$2,$3)`, [org, startAuthorizationId, input.lotId])).rowCount) {
            return fail(409, 'version_stale', 'Партия не относится к резерву замеса')
          }
          const eventId = randomUUID()
          const original = canonicalJson({ type: 'measurement_recorded', eventId, authorId, deviceId, occurredAt,
            payload: { operationId, measurementId, parameter, value, unit, sampleContext, versionId, startAuthorizationId,
              ...(input.lotId && { lotId: input.lotId }) } })
          const { rows: [event] } = await tx.query<{ received_at: Date }>(`
            INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
            VALUES ($1,$2,$3,$4,'measurement_recorded',$5,$6,$7) RETURNING received_at`,
          [org, eventId, authorId, deviceId, original, hashSecret(original), actor.access_revision])
          const saved = await tx.query(`
            INSERT INTO measurements (org_id,id,event_id,authorization_id,lot_id,occurred_at,parameter,original_value,unit,sample_context)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (org_id,id) DO NOTHING`,
          [org, measurementId, eventId, startAuthorizationId, input.lotId, occurredAt, parameter, value, unit, sampleContext])
          if (!saved.rowCount) return fail(409, 'idempotency_mismatch', 'Измерение с этим идентификатором уже записано')
          await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
          await audit(tx, org, 'measurement_recorded', { actor: authorId, device: deviceId,
            detail: { operationId, versionId, startAuthorizationId, measurementId, eventId } })
          return { status: 201, body: { operationId, measurementId, eventId, versionId, startAuthorizationId,
            authorId, occurredAt, receivedAt: event.received_at.toISOString() } }
        })
    })
    return reply.code(outcome.status).send({ ...outcome.body as object, replayed: outcome.replayed === true })
  })
}
