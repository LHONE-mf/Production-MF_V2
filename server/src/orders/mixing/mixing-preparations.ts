import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import { massInMilligrams } from '../../documents/order-planning.js'
import type { RouteAccess } from '../../identity/route-access.js'
import { checkJournalAccess, currentBatch } from './mixing-batch.js'
import { assignedOperator } from '../operation-assignments.js'

type Observation = {
  startAuthorizationId: string; versionId: string; itemId: string; occurredAt: string
  massBefore: string; massAfter: string; unit: string; steps: { type: string; mode?: string }[]
}

const uuid = { type: 'string', pattern: uuidPattern }
const mass = { type: 'string', maxLength: 36, pattern: '^(0|[1-9][0-9]*)(\\.[0-9]+)?$' }
const text = { type: 'string', maxLength: 500, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$' }
const body = {
  type: 'object', additionalProperties: false,
  required: ['startAuthorizationId', 'versionId', 'itemId', 'occurredAt', 'massBefore', 'massAfter', 'unit', 'steps'],
  properties: {
    startAuthorizationId: uuid, versionId: uuid, itemId: uuid, occurredAt: { type: 'string', format: 'date-time' },
    massBefore: mass, massAfter: mass, unit: { enum: Object.keys(massInMilligrams) },
    steps: { type: 'array', minItems: 1, items: {
      type: 'object', additionalProperties: false, required: ['type'], properties: { type: text, mode: text },
    } },
  },
}

export function registerMixingPreparations(api: FastifyInstance, { withAccess, fail, command }: RouteAccess) {
  const path = '/operations/:operationId/mixing-preparations'
  const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'] }
  const kind = 'component_preparation_recorded'

  api.get<{ Params: { operationId: string } }>(path, { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      const operationId = request.params.operationId.toLowerCase()
      await checkJournalAccess(tx, actor, operationId, fail)
      const batch = await currentBatch(tx, actor, operationId, fail)
      const { rows } = await tx.query(`
        SELECT e.event_id AS "eventId", e.author_id AS "authorId", e.received_at AS "receivedAt",
          e.original::jsonb->'payload' AS observation
        FROM server_events e JOIN event_processing p USING(event_id)
        WHERE e.org_id=$1 AND e.kind=$2 AND p.status='applied'
          AND (e.original::jsonb->>'startAuthorizationId')::uuid=$3
        ORDER BY e.received_at,e.event_id`, [actor.org_id, kind, batch.id])
      return { operationId, versionId: batch.version, startAuthorizationId: batch.id, observations: rows }
    }))

  api.post<{ Params: { operationId: string }; Body: Observation }>(path, { schema: { params, body } },
    async (request, reply) => {
      const operationId = request.params.operationId.toLowerCase()
      const input = request.body
      const result = await withAccess(request, 'write', 'active', async (tx, actor) => {
        const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
        if (actor.role !== 'operator' || !deviceId || !await assignedOperator(tx, actor, operationId)) {
          return fail(403, 'permission_denied', 'Подготовку записывает назначенный оператор участка')
        }
        const batch = await currentBatch(tx, actor, operationId, fail)
        return command(tx, request, org, authorId + ':' + deviceId, kind, [operationId, canonicalJson(input)], async () => {
          if (batch.id !== input.startAuthorizationId.toLowerCase() || batch.version !== input.versionId.toLowerCase()) {
            return fail(409, 'version_stale', 'Проверьте запуск и утверждённую версию ПЗ')
          }
          const itemId = input.itemId.toLowerCase()
          const rows = batch.requirements?.materials?.filter(row => row.itemId.toLowerCase() === itemId)
          if (rows?.length !== 1 || rows[0].preparationRequired !== true) {
            return fail(409, 'invalid_request', 'В рецептуре запуска не указана подготовка этого компонента')
          }
          const time = await tx.query(`SELECT 1 FROM start_authorizations
            WHERE org_id=$1 AND id=$2 AND $3::timestamptz BETWEEN used_at AND clock_timestamp()`,
          [org, batch.id, input.occurredAt])
          if (!time.rowCount) return fail(400, 'invalid_request', 'Проверьте время подготовки относительно старта и времени сервера')
          const eventId = randomUUID()
          const context = { operationId, startAuthorizationId: batch.id, versionId: batch.version, itemId, eventId, authorId }
          const original = canonicalJson({ ...context, type: kind, deviceId, requestId: request.headers['idempotency-key'], payload: input })
          const { rows: [event] } = await tx.query(`
            INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING received_at`,
          [org, eventId, authorId, deviceId, kind, original, hashSecret(original), actor.access_revision])
          if (!event) return fail(409, 'version_stale', 'Для компонента уже есть исходная запись подготовки')
          await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
          await audit(tx, org, kind, { actor: authorId, device: deviceId, detail: context })
          return { status: 201, body: { ...context, receivedAt: event.received_at.toISOString() } }
        })
      })
      return reply.code(result.status).send(result.body)
    })
}
