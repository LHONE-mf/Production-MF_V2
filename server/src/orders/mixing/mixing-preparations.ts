import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import { massInMilligrams } from '../../documents/order-planning.js'
import type { RouteAccess } from '../../identity/route-access.js'
import { checkJournalAccess, currentBatch, requireOpenMix } from './mixing-batch.js'
import { assignedOperator } from '../operation-assignments.js'

type Observation = {
  startAuthorizationId: string; versionId: string; itemId: string; occurredAt: string
  massBefore: string; massAfter: string; unit: string; steps: { type: string; mode?: string }[]
}

type ModeAddition = Pick<Observation, 'startAuthorizationId' | 'versionId' | 'itemId' | 'occurredAt'> & {
  observationEventId: string; stepNumber: number; mode: string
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

const addition = {
  type: 'object', additionalProperties: false,
  required: ['startAuthorizationId', 'versionId', 'itemId', 'occurredAt', 'observationEventId', 'stepNumber', 'mode'],
  properties: {
    startAuthorizationId: uuid, versionId: uuid, itemId: uuid, occurredAt: body.properties.occurredAt,
    observationEventId: uuid, stepNumber: { type: 'integer', minimum: 1, maximum: 2147483647 }, mode: text,
  },
}

export function registerMixingPreparations(api: FastifyInstance, { withAccess, fail, command }: RouteAccess) {
  const path = '/operations/:operationId/mixing-preparations'
  const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'] }
  const recorded = 'component_preparation_recorded'
  const added = 'preparation_mode_added'

  api.get<{ Params: { operationId: string } }>(path, { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      const operationId = request.params.operationId.toLowerCase()
      await checkJournalAccess(tx, actor, operationId, fail)
      const batch = await currentBatch(tx, actor, operationId, fail)
      const { rows } = await tx.query(`
        SELECT e.event_id AS "eventId", e.author_id AS "authorId", e.received_at AS "receivedAt",
          e.original::jsonb->'payload' AS observation,
          (SELECT jsonb_agg(jsonb_build_object(
            'eventId',a.event_id,'authorId',a.author_id,
            'receivedAt',to_char(a.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'stepNumber',a.original::jsonb->'stepNumber','mode',a.original::jsonb#>>'{payload,mode}',
            'occurredAt',a.original::jsonb#>>'{payload,occurredAt}')
            ORDER BY (a.original::jsonb->>'stepNumber')::int)
           FROM server_events a JOIN event_processing ap ON ap.event_id=a.event_id
           WHERE a.org_id=e.org_id AND a.kind=$4 AND ap.status='applied'
             AND (a.original::jsonb->>'observationEventId')::uuid=e.event_id) AS "modeAdditions"
        FROM server_events e JOIN event_processing p USING(event_id)
        WHERE e.org_id=$1 AND e.kind=$2 AND p.status='applied'
          AND (e.original::jsonb->>'startAuthorizationId')::uuid=$3
        ORDER BY e.received_at,e.event_id`, [actor.org_id, recorded, batch.id, added])
      for (const row of rows) if (!row.modeAdditions) delete row.modeAdditions
      return { operationId, versionId: batch.effective.version, startAuthorizationId: batch.id, observations: rows }
    }))

  api.post<{ Params: { operationId: string }; Body: Observation | ModeAddition }>(path, { schema: { params, body: { oneOf: [body, addition] } } },
    async (request, reply) => {
      const operationId = request.params.operationId.toLowerCase()
      const input = request.body
      const result = await withAccess(request, 'write', 'active', async (tx, actor) => {
        const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
        if (actor.role !== 'operator' || !deviceId || !await assignedOperator(tx, actor, operationId)) {
          return fail(403, 'permission_denied', 'Подготовку записывает назначенный оператор участка')
        }
        const batch = await currentBatch(tx, actor, operationId, fail)
        return command(tx, request, org, authorId + ':' + deviceId, recorded, [operationId, canonicalJson(input)], async () => {
          await requireOpenMix(tx, org, operationId, fail)
          if (batch.id !== input.startAuthorizationId.toLowerCase() || batch.effective.version !== input.versionId.toLowerCase()) {
            return fail(409, 'version_stale', 'Проверьте запуск и утверждённую версию ПЗ')
          }
          const itemId = input.itemId.toLowerCase()
          const rows = batch.effective.requirements?.materials?.filter(row => row.itemId.toLowerCase() === itemId)
          if (rows?.length !== 1 || rows[0].preparationRequired !== true) {
            return fail(409, 'invalid_request', 'В рецептуре запуска не указана подготовка этого компонента')
          }
          const time = await tx.query(`SELECT 1 FROM start_authorizations
            WHERE org_id=$1 AND id=$2 AND $3::timestamptz BETWEEN coalesce($4::timestamptz,used_at) AND clock_timestamp()`,
          [org, batch.id, input.occurredAt, batch.transition?.effectiveAt])
          if (!time.rowCount) return fail(400, 'invalid_request', 'Проверьте время подготовки относительно старта и времени сервера')
          let link
          if ('observationEventId' in input) {
            const observationEventId = input.observationEventId.toLowerCase()
            const { rows: [source] } = await tx.query(`
              SELECT e.original::jsonb#>'{payload,steps}' AS steps
              FROM server_events e JOIN event_processing p USING(event_id)
              WHERE (e.org_id,e.event_id,e.author_id,e.kind)=($1,$2,$3,$4) AND p.status='applied'
                AND e.original::jsonb->>'operationId'=$5 AND e.original::jsonb->>'versionId'=$6
                AND e.original::jsonb->>'startAuthorizationId'=$7 AND e.original::jsonb->>'itemId'=$8`,
            [org, observationEventId, authorId, recorded, operationId, batch.effective.version, batch.id, itemId])
            if (!source) return fail(404, 'not_found', 'Собственная запись подготовки не найдена')
            const step = source.steps[input.stepNumber - 1]
            if (!step || step.mode !== undefined) return fail(409, 'version_stale', 'Нет такого шага с пропущенным режимом')
            link = { observationEventId, stepNumber: input.stepNumber }
          }
          const kind = link ? added : recorded
          const eventId = randomUUID()
          const context = { operationId, startAuthorizationId: batch.id, versionId: batch.effective.version, itemId, eventId, authorId, ...link }
          const original = canonicalJson({ ...context, type: kind, deviceId, requestId: request.headers['idempotency-key'], payload: input })
          const { rows: [event] } = await tx.query(`
            INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING received_at`,
          [org, eventId, authorId, deviceId, kind, original, hashSecret(original), actor.access_revision])
          if (!event) return fail(409, 'version_stale', link ? 'Режим уже добавлен' : 'Для компонента уже есть исходная запись подготовки')
          await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
          await audit(tx, org, kind, { actor: authorId, device: deviceId, detail: context })
          return { status: 201, body: { ...context, receivedAt: event.received_at.toISOString() } }
        })
      })
      return reply.code(result.status).send(result.body)
    })
}
