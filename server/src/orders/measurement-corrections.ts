import { currentBatch, requireOpenMix } from './mixing/mixing-batch.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import type { RouteAccess } from '../identity/route-access.js'
import { assignedOperator } from './operation-assignments.js'

type Correction = {
  measurementId: string; previousCorrectionId?: string; oldValue: string; newValue: string
  reason: string; occurredAt: string
}

const uuid = { type: 'string', pattern: uuidPattern }
const decimal = { type: 'string', maxLength: 36, pattern: '^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$' }

export function registerMeasurementCorrections(api: FastifyInstance, { withAccess, fail, command }: RouteAccess) {
  api.post<{ Params: { operationId: string }; Body: Correction }>('/operations/:operationId/measurements/corrections', {
    schema: {
      params: { type: 'object', required: ['operationId'], properties: { operationId: uuid } },
      body: {
        type: 'object', additionalProperties: false,
        required: ['measurementId', 'oldValue', 'newValue', 'reason', 'occurredAt'],
        properties: {
          measurementId: uuid, previousCorrectionId: uuid, oldValue: decimal, newValue: decimal,
          reason: { type: 'string', maxLength: 800, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$' },
          occurredAt: { type: 'string', format: 'date-time' },
        },
      },
    },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const input = request.body
    const { measurementId, previousCorrectionId, oldValue, newValue, reason, occurredAt } = input
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
      if (actor.role !== 'operator' || !deviceId || !await assignedOperator(tx, actor, operationId)) {
        return fail(403, 'permission_denied', 'Исправлять свои измерения может назначенный оператор')
      }
      // withAccess holds the organization write lock. Check ownership even on replay.
      const { rows: [source] } = await tx.query(`
        SELECT e.original::jsonb#>>'{payload,measurementPurpose}' AS purpose, m.original_value, m.authorization_id, lower(e.original::jsonb#>>'{payload,versionId}') AS version, m.event_id,
          $5::timestamptz BETWEEN m.occurred_at AND clock_timestamp() AS in_range
        FROM measurements m
        JOIN server_events e USING (org_id,event_id)
        JOIN event_processing p USING (event_id)
        JOIN start_authorizations a ON (a.org_id,a.id)=(m.org_id,m.authorization_id)
        JOIN production_orders o ON (o.org_id,o.id,o.current_version_id,o.approved_version_id)=
          (a.org_id,a.order_id,a.order_version_id,a.order_version_id)
        WHERE (m.org_id,m.id,a.operation_id,e.author_id)=($1,$2,$3,$4)
          AND a.used_at IS NOT NULL AND o.status='approved' AND p.status='applied' AND e.kind='measurement_recorded'`,
      [org, measurementId, operationId, authorId, occurredAt])
      if (!source) return fail(404, 'not_found', 'Собственное измерение открытого замеса не найдено')

      return command(tx, request, org, authorId + ':' + deviceId, 'measurement_corrected',
        [operationId, canonicalJson(input)], async () => {
          await requireOpenMix(tx, org, operationId, fail)
          const batch = await currentBatch(tx, actor, operationId, fail)
          if (batch.id !== source.authorization_id || batch.effective.version !== source.version) {
            return fail(409, 'version_stale', 'Нужен замер применимой версии ПЗ')
          }
          const { rows: [last] } = await tx.query(`
            SELECT id, revision, new_value FROM measurement_corrections
            WHERE (org_id,measurement_id)=($1,$2) ORDER BY revision DESC LIMIT 1`, [org, measurementId])
          if (last?.id !== previousCorrectionId?.toLowerCase() || (last?.new_value ?? source.original_value) !== oldValue) {
            return fail(409, 'version_stale', 'Обновите историю исправлений измерения')
          }
          if (!source.in_range || oldValue === newValue ||
              (source.purpose === 'suspension_mass' && (newValue.startsWith('-') || !/[1-9]/.test(newValue)))) {
            return fail(400, 'invalid_request', 'Проверьте время исправления и новое значение')
          }
          const eventId = randomUUID()
          const correctionId = randomUUID()
          const original = canonicalJson({ type: 'measurement_corrected', eventId, authorId, deviceId, occurredAt,
            operationId, versionId: source.version, startAuthorizationId: source.authorization_id,
            measurementEventId: source.event_id, correctionId, payload: input })
          const { rows: [event] } = await tx.query(`
            INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
            VALUES ($1,$2,$3,$4,'measurement_corrected',$5,$6,$7) RETURNING received_at`,
          [org, eventId, authorId, deviceId, original, hashSecret(original), actor.access_revision])
          await tx.query(`
            INSERT INTO measurement_corrections
              (org_id,measurement_id,id,event_id,previous_id,revision,old_value,new_value,reason,occurred_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [org, measurementId, correctionId, eventId, last?.id, (last?.revision ?? 0) + 1, oldValue, newValue, reason, occurredAt])
          await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
          await audit(tx, org, 'measurement_corrected', { actor: authorId, device: deviceId,
            detail: { operationId, measurementId, eventId, correctionId, previousCorrectionId } })
          return { status: 201, body: { operationId, measurementId, correctionId, eventId, authorId,
            occurredAt, receivedAt: event.received_at.toISOString() } }
        })
    })
    return reply.code(outcome.status).send({ ...outcome.body as object, replayed: outcome.replayed === true })
  })
}
