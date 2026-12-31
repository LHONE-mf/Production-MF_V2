import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import { massInMilligrams, mixingIndicator, type MixingIndicator, type Requirements } from '../../documents/order-planning.js'
import type { PoolClient } from 'pg'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { missingComponentFacts, remainingCoverage, submissionDraws } from './mixing-consumption.js'
import { checkJournalAccess, currentBatch, requireOpenMix } from './mixing-batch.js'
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

export function missingIndicators(ids: Partial<Record<MixingIndicator, string>>) {
  return mixingIndicator.enum.filter(code => !ids[code])
}

async function observations(tx: PoolClient, org: string, operationId: string,
  batch: { id: string; startVersion: string; closed: boolean; effective: { version: string; requirements: Requirements | null } }) {
  const { rows: measurements } = await tx.query(`
    SELECT m.id AS "measurementId", m.parameter,
      (e.original_hash=sha256(convert_to(e.original,'UTF8')) AND coalesce(history.valid,true)
       AND e.original::jsonb @> jsonb_build_object('authorId',e.author_id,'eventId',e.event_id,
         'payload',jsonb_build_object('value',m.original_value,'unit',m.unit,'operationId',$4::uuid))
       AND e.original::jsonb#>'{payload,sampleContext}'=m.sample_context
       AND lower(e.original::jsonb#>>'{payload,measurementId}')=m.id::text
       AND lower(e.original::jsonb#>>'{payload,versionId}')=$3::uuid::text
       AND lower(e.original::jsonb#>>'{payload,startAuthorizationId}')=m.authorization_id::text) AS verified,
      COALESCE(history.entries->-1->>'newValue',m.original_value) AS value, m.unit,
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
      SELECT bool_and(ce.original_hash=sha256(convert_to(ce.original,'UTF8'))
        AND ce.author_id=e.author_id AND ce.original::jsonb @> jsonb_build_object(
          'correctionId',c.id,'measurementEventId',m.event_id,'payload',jsonb_build_object('newValue',c.new_value))) AS valid,
        jsonb_agg(jsonb_build_object(
        'correctionId',c.id,'previousCorrectionId',c.previous_id,'oldValue',c.old_value,'newValue',c.new_value,
        'reason',c.reason,'authorId',ce.author_id,'occurredAt',c.occurred_at,'receivedAt',ce.received_at
      ) ORDER BY c.revision) AS entries
      FROM measurement_corrections c
      JOIN server_events ce USING (org_id,event_id)
      JOIN event_processing cp USING (event_id)
      WHERE (c.org_id,c.measurement_id)=(m.org_id,m.id) AND cp.status='applied'
    ) history
    WHERE (m.org_id,m.authorization_id)=($1,$2) AND e.kind='measurement_recorded' AND p.status='applied'
    ORDER BY m.occurred_at,m.id`, [org, batch.id, batch.startVersion, operationId])
  // The journal is already ordered by observation time and ID. Corrections never reorder it.
  const units = indicatorUnits(batch.effective.requirements)
  const latestMeasurementIds: Partial<Record<MixingIndicator, string>> = {}
  let suspensionMassMeasurementId: string | undefined
  const verified = measurements.every(row => row.verified === true)
  for (const row of measurements) {
    const valid = row.verified
    delete row.verified
    if (row.measurementPurpose === 'suspension_mass') {
      if (valid && Object.hasOwn(massInMilligrams, row.unit) && !row.value.startsWith('-') && /[1-9]/.test(row.value)) {
        suspensionMassMeasurementId = row.measurementId
      }
    } else delete row.measurementPurpose
    const code: MixingIndicator | null = row.mixingIndicator
    if (valid && code && units[code] === row.unit) latestMeasurementIds[code] = row.measurementId
    if (row.mixingIndicator === null) delete row.mixingIndicator
  }
  const missingMixingIndicators = missingIndicators(latestMeasurementIds)
  const journal = { suspensionMassMeasurementId, latestMeasurementIds, missingMixingIndicators,
    operationId, versionId: batch.startVersion, requirementsVersionId: batch.effective.version,
    operationStatus: batch.closed ? 'Операция закрыта' : 'Операция не закрыта', measurements }
  const ids = new Set([...Object.values(journal.latestMeasurementIds), journal.suspensionMassMeasurementId])
  const readings = journal.measurements.filter(row => ids.has(row.measurementId)).map(row => ({
    measurementId: row.measurementId, correctionId: row.corrections.at(-1)?.correctionId ?? null,
  }))
  return { journal, readings, units, verified }
}

export async function readBatch(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const org = actor.org_id
  const batch = await currentBatch(tx, actor, operationId, fail)
  const { journal, readings, units, verified } = await observations(tx, org, operationId, batch)
  const { measurements } = journal
  const coverage = await remainingCoverage(tx, org, operationId, batch.startVersion)
  const drawIds = typeof coverage !== 'string' && coverage.balanced
    ? coverage.sources.map(source => source.eventId) : undefined
  const snapshot = hashSecret(canonicalJson({ operationId, start: batch.id, version: batch.startVersion,
    observations: measurements.map(row => [row.measurementId, row.corrections.at(-1)?.correctionId ?? null]),
    consumption: typeof coverage === 'string' ? coverage : [coverage.drawEvents, coverage.confirmations] })).toString('hex')
  const { rows: [submission] } = await tx.query(`
    WITH latest AS (
      SELECT *, coalesce((original::jsonb->>'revision')::integer,1) AS revision FROM server_events
      WHERE org_id=$1 AND kind='mixing_submitted' AND (original::jsonb->>'startAuthorizationId')::uuid=$2
      ORDER BY revision DESC LIMIT 1
    )
    SELECT e.event_id AS "eventId", e.author_id AS "authorId", e.received_at AS "receivedAt", e.revision,
      e.original::jsonb->>'snapshot' AS snapshot, (e.original::jsonb->'readings')=$5::jsonb AS "matchesSubmittedReadings",
      (e.original::jsonb->'latestDrawIds')=$6::jsonb AS "matchesSubmittedDraws"
    FROM latest e JOIN event_processing p USING(event_id)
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
      AND (e.original::jsonb->>'snapshot' IS NULL OR e.original::jsonb->>'snapshot'=e.original::jsonb#>>'{payload,snapshot}')
      AND jsonb_typeof(e.original::jsonb->'readings')='array'
      AND jsonb_typeof(e.original::jsonb->'latestDrawIds')='array'
      AND e.org_id=$1 AND e.kind='mixing_submitted' AND p.status='applied'
      AND (e.original::jsonb->>'startAuthorizationId')::uuid=$2
      AND e.original::jsonb->>'operationId'=$3 AND e.original::jsonb->>'versionId'=$4`,
  [org, batch.id, operationId, batch.startVersion, JSON.stringify(readings), JSON.stringify(drawIds)])
  const current = verified && submission?.snapshot === snapshot && submission.matchesSubmittedDraws === true &&
    submission.matchesSubmittedReadings === true && typeof coverage !== 'string' && !!coverage.chargedMg &&
    !coverage.missingConfirmationHandlingUnitIds.length
  return { journal, batch, readings, units, coverage, snapshot, submission, current, verified }
}

export function registerMixingMeasurements(api: FastifyInstance, { withAccess, fail, command }: RouteAccess) {
  api.get<{ Params: { orderId: string; versionId: string } }>('/production-orders/:orderId/versions/:versionId/closed-mixes', {
    schema: { params: { type: 'object', required: ['orderId', 'versionId'], properties: { orderId: uuid, versionId: uuid } } },
  }, request => withAccess(request, 'read', 'chief', async (tx, actor) => {
    const { orderId, versionId } = request.params
    // Follow the immutable start and close, independent of today's order, route and stock.
    const { rows } = await tx.query(`
      SELECT a.operation_id AS "operationId", a.order_version_id AS "versionId", a.id AS "startAuthorizationId",
        v.snapshot#>'{plan,requirements}' AS requirements, s.original::jsonb->'readings' AS submitted,
        a.used_at AS "startedAt", s.event_id AS "submissionEventId", s.author_id AS "submittedBy",
        c.event_id AS "closeEventId", c.author_id AS "closedBy", c.received_at AS "closedAt",
        r.event_id AS "resultEventId", r.original::jsonb#>>'{payload,outputLotId}' AS "outputLotId",
        r.original::jsonb#>>'{payload,quantity}' AS quantity, r.original::jsonb#>>'{payload,unit}' AS unit,
        r.original::jsonb#>'{payload,consumptionActionIds}' AS "consumptionActionIds"
      FROM start_authorizations a
      JOIN closed_operations x USING (org_id,operation_id)
      JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(a.org_id,a.order_id,a.order_version_id)
      JOIN server_events c ON (c.org_id,c.event_id)=(x.org_id,x.event_id)
      JOIN server_events r ON r.org_id=a.org_id AND r.event_id=(c.original::jsonb->>'resultEventId')::uuid
      JOIN server_events s ON s.org_id=a.org_id AND s.event_id=(c.original::jsonb->>'submissionEventId')::uuid
      JOIN event_processing cp ON cp.event_id=c.event_id AND cp.status='applied'
      JOIN event_processing rp ON rp.event_id=r.event_id AND rp.status='applied'
      JOIN event_processing sp ON sp.event_id=s.event_id AND sp.status='applied'
      WHERE (a.org_id,a.order_id,a.order_version_id)=($1,$2,$3) AND a.used_at IS NOT NULL
        AND r.author_id=c.author_id AND r.kind='operation_result' AND s.kind='mixing_submitted'
        AND c.original_hash=sha256(convert_to(c.original,'UTF8'))
        AND r.original_hash=sha256(convert_to(r.original,'UTF8'))
        AND s.original_hash=sha256(convert_to(s.original,'UTF8'))
        AND c.original::jsonb @> jsonb_build_object('type',c.kind,'eventId',c.event_id,'authorId',c.author_id,
          'versionId',a.order_version_id,'startAuthorizationId',a.id,'decision','close')
        AND r.original::jsonb @> jsonb_build_object('type',r.kind,'eventId',r.event_id,'authorId',c.author_id,
          'versionId',a.order_version_id,'startAuthorizationId',a.id,'submissionEventId',s.event_id,
          'payload',jsonb_build_object('operationId',a.operation_id))
        AND s.original::jsonb @> jsonb_build_object('type',s.kind,'eventId',s.event_id,'authorId',s.author_id,
          'versionId',a.order_version_id,'startAuthorizationId',a.id,'operationId',a.operation_id)
      ORDER BY c.received_at,c.event_id`, [actor.org_id, orderId, versionId])
    if (!rows.length) return fail(404, 'not_found', 'Нет закрытых замесов этой версии ПЗ')
    const history = []
    for (const { requirements, submitted, ...mix } of rows) {
      const { journal, readings, verified } = await observations(tx, actor.org_id, mix.operationId, {
        id: mix.startAuthorizationId, startVersion: mix.versionId, effective: { version: mix.versionId, requirements }, closed: true,
      })
      if (!verified || !readings.length || canonicalJson(readings) !== canonicalJson(submitted)) {
        return fail(409, 'version_stale', 'Не удалось сверить измерения замеса')
      }
      history.push({ ...mix, measurements: journal.measurements })
    }
    return history
  }, { bindWebSession: true }))

  const path = '/operations/:operationId/measurements'
  const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'] }

  api.get<{ Params: { operationId: string } }>(path, { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      const operationId = request.params.operationId.toLowerCase()
      await checkJournalAccess(tx, actor, operationId, fail)
      const { journal, batch, readings, units, coverage, snapshot, submission, current } = await readBatch(tx, actor, operationId, fail)
      const { missingMixingIndicators, suspensionMassMeasurementId } = journal
      if (actor.role === 'operator') return { ...journal, startAuthorizationId: batch.id, indicatorUnits: units,
        snapshot, submittedEventId: current ? submission.eventId : undefined, resubmissionRequired: !!submission && !current }

      // Same read-only snapshot as the journal. Never expose package data or infer permission to close.
      const reviewGaps = []
      if (missingMixingIndicators.length) reviewGaps.push('mixing_indicators')
      if (!suspensionMassMeasurementId) reviewGaps.push('suspension_mass')
      if (typeof coverage === 'string') reviewGaps.push(coverage)
      else if (coverage.missingConfirmationHandlingUnitIds.length) reviewGaps.push('remaining_confirmations')
      if (!batch.effective.requirements?.materials?.length) return { ...journal, reviewGaps }
      const { missingConsumptionItemIds } = await missingComponentFacts(tx, actor, operationId, fail)
      const unconfirmed = new Set(typeof coverage === 'string' ? [] : coverage.missingConfirmationHandlingUnitIds)
      const latestDraws = typeof coverage === 'string' ? undefined : coverage.sources.map(source => ({
        consumptionEventId: source.eventId, remainingConfirmed: !unconfirmed.has(source.handlingUnitId),
      }))
      const mass = journal.measurements.find(row => row.measurementId === suspensionMassMeasurementId)
      const chargedMg = typeof coverage === 'string' || missingConsumptionItemIds.length ? null : coverage.chargedMg
      const balance = mass && chargedMg ? (await tx.query(`
        SELECT $1::text AS "chargedMg", trim_scale($2::numeric * $3::numeric - $1::numeric)::text AS "differenceMg"`,
      [chargedMg, mass.value, massInMilligrams[mass.unit as keyof typeof massInMilligrams]])).rows[0] : undefined
      const types = new Set(batch.route?.batches?.map(row => row.mixType))
      const tolerances = batch.effective.requirements.mixOutputs?.filter(row => types.has(row.mixType))
        .map(({ mixType, toleranceText }) => ({ mixType, toleranceText }))
      const latestSubmission = submission && { eventId: submission.eventId, authorId: submission.authorId,
        receivedAt: submission.receivedAt, revision: submission.revision, stale: !current }
      const submissionReview = submission && { eventId: submission.eventId, currentReadings: readings,
        matchesSubmittedDraws: submission.matchesSubmittedDraws, matchesSubmittedReadings: submission.matchesSubmittedReadings }
      return { ...journal, balance, tolerances, latestSubmission, submissionReview, reviewGaps, hasMissingConsumptionFact: missingConsumptionItemIds.length > 0,
        consumptionReview: { missingConsumptionItemIds, latestDraws } }
    }))

  api.post<{ Params: { operationId: string }; Body: { versionId: string; startAuthorizationId: string; snapshot?: string } }>(
    '/operations/:operationId/mixing-submissions', {
      schema: { params, body: { type: 'object', additionalProperties: false,
        required: ['versionId', 'startAuthorizationId'], properties: { versionId: uuid, startAuthorizationId: uuid,
          snapshot: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } },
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
          await requireOpenMix(tx, org, operationId, fail)
          const { batch, journal, readings, coverage, snapshot, submission, current, verified } = await readBatch(tx, actor, operationId, fail)
          if (batch.id !== request.body.startAuthorizationId.toLowerCase() || batch.startVersion !== request.body.versionId.toLowerCase()) {
            return fail(409, 'version_stale', 'Проверьте запуск и утверждённую версию ПЗ')
          }
          const alreadySubmitted = () => fail(409, 'version_stale', 'Этот замес уже передан на проверку')
          if (current) return alreadySubmitted()
          if (!verified || (request.body.snapshot && request.body.snapshot !== snapshot)) {
            return fail(409, 'version_stale', 'Данные замеса изменились. Обновите журнал и проверьте весь замес')
          }
          const materials = batch.effective.requirements?.materials
          if (!materials?.length || materials.some(row => row.preparationRequired !== false)) {
            return fail(409, 'invalid_request', 'Передача пока доступна только для рецептуры явно без подготовки сырья')
          }
          if (journal.missingMixingIndicators.length || !journal.suspensionMassMeasurementId) {
            return fail(409, 'invalid_request', 'Запишите обязательные показатели и массу суспензии')
          }
          const latestDrawIds = await submissionDraws(tx, actor, operationId, fail, coverage)
          if (!request.body.snapshot) return fail(409, 'version_stale', 'Обновите журнал перед передачей')
          const eventId = randomUUID()
          const context = { operationId, versionId: batch.startVersion, startAuthorizationId: batch.id, eventId, authorId }
          const original = canonicalJson({ ...context, type: kind, deviceId, requestId: request.headers['idempotency-key'],
            payload: request.body, readings, latestDrawIds, snapshot, revision: (submission?.revision ?? 0) + 1 })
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
          await requireOpenMix(tx, org, operationId, fail)
          const { startAuthorizationId, versionId, measurementId, occurredAt, parameter, unit, value, sampleContext } = input
          if (input.measurementPurpose && (value.startsWith('-') || !/[1-9]/.test(value) || input.mixingIndicator || input.lotId || !Object.hasOwn(massInMilligrams, unit))) {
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
