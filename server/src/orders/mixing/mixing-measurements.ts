import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import { massInMilligrams, mixingIndicator, type MixingIndicator, type Requirements } from '../../documents/order-planning.js'
import type { PoolClient } from 'pg'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { missingComponentFacts, remainingCoverage, submissionDraws } from '../mixing-consumption.js'
import { checkJournalAccess, currentBatch } from './mixing-batch.js'
import { assignedOperator } from '../operation-assignments.js'

type Reading = {
  measurementId: string; versionId: string; startAuthorizationId: string; lotId?: string;
  measurementPurpose?: 'suspension_mass'
  mixingIndicator?: MixingIndicator; occurredAt: string; parameter: string; value: string; unit: string; sampleContext: Record<string, string>;
}

const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number) => ({
  type: 'string', maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$',
})

function indicatorUnits(requirements: Requirements | null) {
  const { targets = [], criteria = [] } = requirements ?? {}
  const units: Partial<Record<MixingIndicator, string>> = {}
  const rows = [...targets, ...criteria]
  for (const code of mixingIndicator.enum) {
    const matches = rows.filter(row => row.mixingIndicator === code)
    if (matches.length && matches.every(row => row.unit === matches[0].unit)) units[code] = matches[0].unit
  }
  return units
}

async function readBatch(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const org = actor.org_id
  const batch = await currentBatch(tx, actor, operationId, fail)
  const { rows: measurements } = await tx.query(`
    SELECT m.id AS "measurementId", m.parameter, COALESCE(history.entries->-1->>'newValue',m.original_value) AS value, m.unit,
      COALESCE(history.entries,'[]'::jsonb) AS corrections,
      e.original::jsonb #>> '{payload,mixingIndicator}' AS "mixingIndicator",
      e.original::jsonb #>> '{payload,measurementPurpose}' AS "measurementPurpose",
      m.sample_context AS "sampleContext", m.lot_id AS "lotId", e.author_id AS "authorId",
      to_jsonb(m.occurred_at) AS "occurredAt",
      lead(m.id) OVER (PARTITION BY m.parameter ORDER BY m.occurred_at,m.id) IS NULL AS "isLatestForParameter"
    FROM measurements m
    JOIN server_events e ON (e.org_id,e.event_id)=(m.org_id,m.event_id)
    JOIN event_processing p ON p.event_id=e.event_id
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'correctionId',c.id,'previousCorrectionId',c.previous_id,'oldValue',c.old_value,'newValue',c.new_value,
        'reason',c.reason,'authorId',ce.author_id,'occurredAt',c.occurred_at,'receivedAt',ce.received_at
      ) ORDER BY c.revision) AS entries
      FROM measurement_corrections c
      JOIN server_events ce USING (org_id,event_id)
      JOIN event_processing cp USING (event_id)
      WHERE (c.org_id,c.measurement_id)=(m.org_id,m.id) AND cp.status='applied'
    ) history
    WHERE (m.org_id,m.authorization_id)=($1,$2) AND e.kind='measurement_recorded' AND p.status='applied'
    ORDER BY m.occurred_at,m.id`, [org, batch.id])
  // The journal is already ordered by observation time and ID. Corrections never reorder it.
  const units = indicatorUnits(batch.requirements)
  const latestMeasurementIds: Partial<Record<MixingIndicator, string>> = {}
  let suspensionMassMeasurementId: string | undefined
  for (const row of measurements) {
    if (row.measurementPurpose === 'suspension_mass') suspensionMassMeasurementId = row.measurementId
    else delete row.measurementPurpose
    const code: MixingIndicator | null = row.mixingIndicator
    if (code && units[code] === row.unit) latestMeasurementIds[code] = row.measurementId
    if (row.mixingIndicator === null) delete row.mixingIndicator
  }
  const missingMixingIndicators = mixingIndicator.enum.filter(code => !latestMeasurementIds[code])
  const journal = { suspensionMassMeasurementId, latestMeasurementIds, missingMixingIndicators,
    operationId, versionId: batch.version, operationStatus: 'Операция не закрыта', measurements }
  const ids = new Set([...Object.values(journal.latestMeasurementIds), journal.suspensionMassMeasurementId])
  const readings = journal.measurements.filter(row => ids.has(row.measurementId)).map(row => ({
    measurementId: row.measurementId, correctionId: row.corrections.at(-1)?.correctionId ?? null,
  }))
  return { journal, batch, readings, units }
}

export function registerMixingMeasurements(api: FastifyInstance, { withAccess, fail, command }: RouteAccess) {
  const path = '/operations/:operationId/measurements'
  const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'] }

  api.get<{ Params: { operationId: string } }>(path, { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      const org = actor.org_id
      const operationId = request.params.operationId.toLowerCase()
      await checkJournalAccess(tx, actor, operationId, fail)
      const { journal, batch, readings, units } = await readBatch(tx, actor, operationId, fail)
      const { missingMixingIndicators, suspensionMassMeasurementId } = journal
      if (actor.role === 'operator') return { ...journal, startAuthorizationId: batch.id, indicatorUnits: units }

      // Same read-only snapshot as the journal. Never expose package data or infer permission to close.
      const reviewGaps = []
      if (missingMixingIndicators.length) reviewGaps.push('mixing_indicators')
      if (!suspensionMassMeasurementId) reviewGaps.push('suspension_mass')
      const coverage = await remainingCoverage(tx, org, operationId, batch.version)
      if (typeof coverage === 'string') reviewGaps.push(coverage)
      else if (coverage.missingConfirmationHandlingUnitIds.length) reviewGaps.push('remaining_confirmations')
      if (!batch.requirements?.materials?.length) return { ...journal, reviewGaps }
      const { missingConsumptionItemIds } = await missingComponentFacts(tx, actor, operationId, fail)
      const unconfirmed = new Set(typeof coverage === 'string' ? [] : coverage.missingConfirmationHandlingUnitIds)
      const latestDraws = typeof coverage === 'string' ? undefined : coverage.sources.map(source => ({
        consumptionEventId: source.eventId, remainingConfirmed: !unconfirmed.has(source.handlingUnitId),
      }))
      // remainingCoverage orders by package, exactly as in the immutable submission.
      const drawIds = typeof coverage !== 'string' && coverage.balanced
        ? latestDraws?.map(draw => draw.consumptionEventId) : undefined
      const { rows: [submission] } = await tx.query(`
        SELECT e.event_id AS "eventId", (e.original::jsonb->'readings')=$5::jsonb AS "matchesSubmittedReadings",
          (e.original::jsonb->'latestDrawIds')=$6::jsonb AS "matchesSubmittedDraws"
        FROM server_events e JOIN event_processing p USING(event_id)
        JOIN command_idempotency c ON (c.org_id,c.operation,c.actor_scope)=
          (e.org_id,e.kind,e.author_id::text||':'||e.device_id::text)
          AND c.request_id::text=lower(e.original::jsonb->>'requestId')
        WHERE c.status_code=201 AND c.response @> jsonb_build_object('eventId',e.event_id,'authorId',e.author_id,
            'operationId',$3::text,'versionId',$4::text,'startAuthorizationId',$2::uuid)
          AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
          AND e.original::jsonb @> jsonb_build_object('type',e.kind,'eventId',e.event_id,
            'authorId',e.author_id,'deviceId',e.device_id)
          AND lower(e.original::jsonb#>>'{payload,startAuthorizationId}')=$2::uuid::text
          AND lower(e.original::jsonb#>>'{payload,versionId}')=$4::text
          AND jsonb_typeof(e.original::jsonb->'readings')='array'
          AND jsonb_typeof(e.original::jsonb->'latestDrawIds')='array'
          AND e.org_id=$1 AND e.kind='mixing_submitted' AND p.status='applied'
          AND (e.original::jsonb->>'startAuthorizationId')::uuid=$2
          AND e.original::jsonb->>'operationId'=$3 AND e.original::jsonb->>'versionId'=$4`,
      [org, batch.id, operationId, batch.version, JSON.stringify(readings), JSON.stringify(drawIds)])
      const submissionReview = submission && { ...submission, currentReadings: readings }
      return { ...journal, submissionReview, reviewGaps, hasMissingConsumptionFact: missingConsumptionItemIds.length > 0,
        consumptionReview: { missingConsumptionItemIds, latestDraws } }
    }))

  api.post<{ Params: { operationId: string }; Body: { versionId: string; startAuthorizationId: string } }>(
    '/operations/:operationId/mixing-submissions', {
      schema: { params, body: { type: 'object', additionalProperties: false,
        required: ['versionId', 'startAuthorizationId'], properties: { versionId: uuid, startAuthorizationId: uuid } } },
    }, async (request, reply) => {
      const operationId = request.params.operationId.toLowerCase()
      const kind = 'mixing_submitted'
      const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
        const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
        if (actor.role !== 'operator' || !deviceId || !await assignedOperator(tx, actor, operationId)) {
          return fail(403, 'permission_denied', 'Замес передаёт назначенный оператор участка')
        }
        // The organization write lock covers assignment, observations, consumption and this event.
        return command(tx, request, org, authorId + ':' + deviceId, kind, [operationId, canonicalJson(request.body)], async () => {
          const { batch, journal, readings } = await readBatch(tx, actor, operationId, fail)
          if (batch.id !== request.body.startAuthorizationId.toLowerCase() || batch.version !== request.body.versionId.toLowerCase()) {
            return fail(409, 'version_stale', 'Проверьте запуск и утверждённую версию ПЗ')
          }
          const alreadySubmitted = () => fail(409, 'version_stale', 'Этот замес уже передан на проверку')
          const prior = await tx.query(`
            SELECT 1 FROM server_events WHERE org_id=$1 AND kind='mixing_submitted'
              AND (original::jsonb->>'startAuthorizationId')::uuid=$2`, [org, batch.id])
          if (prior.rowCount) return alreadySubmitted()
          const materials = batch.requirements?.materials
          if (!materials?.length || materials.some(row => row.preparationRequired !== false)) {
            return fail(409, 'invalid_request', 'Передача пока доступна только для рецептуры явно без подготовки сырья')
          }
          if (journal.missingMixingIndicators.length || !journal.suspensionMassMeasurementId) {
            return fail(409, 'invalid_request', 'Запишите обязательные показатели и массу суспензии')
          }
          const latestDrawIds = await submissionDraws(tx, actor, operationId, fail)
          const eventId = randomUUID()
          const context = { operationId, versionId: batch.version, startAuthorizationId: batch.id, eventId, authorId }
          const original = canonicalJson({ ...context, type: kind, deviceId, requestId: request.headers['idempotency-key'],
            payload: request.body, readings, latestDrawIds })
          const { rows: [event] } = await tx.query(`
            INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING received_at`,
          [org, eventId, authorId, deviceId, kind, original, hashSecret(original), actor.access_revision])
          if (!event) return alreadySubmitted()
          await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
          await audit(tx, org, kind, { actor: authorId, device: deviceId, detail: context })
          return { status: 201, body: { ...context, receivedAt: event.received_at.toISOString() } }
        })
      })
      return reply.code(outcome.status).send(outcome.body)
    })

  api.post<{ Params: { operationId: string }; Body: Reading }>(path, {
    schema: {
      params,
      body: {
        type: 'object', additionalProperties: false,
        required: ['measurementId', 'versionId', 'startAuthorizationId', 'occurredAt', 'parameter', 'value', 'unit', 'sampleContext'],
        properties: {
          measurementPurpose: { const: 'suspension_mass' },
          measurementId: uuid, mixingIndicator, versionId: uuid, startAuthorizationId: uuid, lotId: uuid,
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
          if (input.measurementPurpose && (input.mixingIndicator || input.lotId || !Object.hasOwn(massInMilligrams, unit))) {
            return fail(400, 'invalid_request', 'Укажите массу суспензии в единице массы без показателя контроля и партии сырья')
          }
          const { rows: [start] } = await tx.query<{ in_range: boolean }>(`
            SELECT $5::timestamptz BETWEEN used_at AND clock_timestamp() AS in_range
            FROM start_authorizations a
            WHERE (a.org_id,a.operation_id,a.id,a.order_version_id)=($1,$2,$3,$4) AND a.used_at IS NOT NULL
              AND (NOT $6::boolean OR EXISTS (
                SELECT 1 FROM production_orders p WHERE p.status='approved'
                  AND (p.org_id,p.id,p.current_version_id,p.approved_version_id)=(a.org_id,a.order_id,$4,$4)
              ))`,
          [org, operationId, startAuthorizationId, versionId, occurredAt, !!input.measurementPurpose])
          if (!start) return fail(409, 'version_stale', 'Нет подтверждённого старта этого замеса по указанной версии')
          if (!start.in_range) {
            return fail(400, 'invalid_request', 'Проверьте время измерения относительно старта и времени сервера')
          }
          if (input.mixingIndicator) {
            const { rows: [version] } = await tx.query<{ requirements: Requirements | null }>(`
              SELECT snapshot #> '{plan,requirements}' AS requirements FROM production_order_versions
              WHERE (org_id,id)=($1,$2)`, [org, versionId])
            if (indicatorUnits(version.requirements)[input.mixingIndicator] !== unit) {
              return fail(400, 'invalid_request', 'Проверьте показатель и единицу по версии ПЗ запуска')
            }
          }
          if (input.lotId && !(await tx.query(`
            SELECT 1 FROM reservations r JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
            WHERE (r.org_id,r.authorization_id,p.lot_id)=($1,$2,$3)`, [org, startAuthorizationId, input.lotId])).rowCount) {
            return fail(409, 'version_stale', 'Партия не относится к резерву замеса')
          }
          const eventId = randomUUID()
          const original = canonicalJson({ type: 'measurement_recorded', eventId, authorId, deviceId, occurredAt,
            payload: { operationId, measurementId, parameter, value, unit, sampleContext, versionId, startAuthorizationId,
              ...(input.measurementPurpose && { measurementPurpose: input.measurementPurpose }),
              ...(input.mixingIndicator && { mixingIndicator: input.mixingIndicator }),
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
