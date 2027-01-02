import { conflictSubmission, lateSubmissions, verifySubmission, type Submission } from './late-submission.js'
import { eligibleMixInputs } from '../../inventory.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import { massInMilligrams, mixingIndicator, type MixingIndicator } from '../../documents/order-planning.js'
import type { PoolClient } from 'pg'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { batchFacts, closedDensity, indicatorUnits, observations } from './batch-facts.js'
import { missingComponentFacts, submissionDraws } from './mixing-consumption.js'
import { type BatchFacts, matchesRequirements, checkJournalAccess, currentBatch, requireOpenMix, versionError } from './mixing-batch.js'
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

export async function readBatch(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const org = actor.org_id
  const batch = await currentBatch(tx, actor, operationId, fail)
  return { batch, ...await batchFacts(tx, org, operationId, batch) }
}

async function resolutionReview(tx: PoolClient, org: string, facts: Awaited<ReturnType<typeof readBatch>>,
  pending: Awaited<ReturnType<typeof lateSubmissions>>['pending']) {
  const { batch, coverage, snapshot, submission, current, journal } = facts
  if (!pending.some(row => row.binding) || batch.closed || !facts.verified || typeof coverage === 'string' ||
      coverage.adjusted || coverage.missingConfirmationHandlingUnitIds.length || !coverage.chargedMg || !await eligibleMixInputs(tx, org, batch.id)) return
  const { rows: materials } = await tx.query(`
    SELECT event_id AS "eventId", original::jsonb->'payload' AS observation FROM server_events
    WHERE org_id=$1 AND event_id=ANY($2::uuid[]) ORDER BY event_id`, [org, [...coverage.drawEvents, ...coverage.confirmations]])
  return ({ source, binding }: typeof pending[number]) => {
    if (!binding) return
    const evidence = { binding, snapshot, submissionEventId: submission?.eventId ?? null,
      current: !!current, materials, readings: facts.readings }
    const reviewHash = hashSecret(canonicalJson({ ...evidence, journal, source })).toString('hex')
    return { evidence, reviewHash }
  }
}

export function registerMixingMeasurements(api: FastifyInstance, { withAccess, fail, command }: RouteAccess, load = readBatch) {
  api.get<{ Params: { orderId: string; versionId: string } }>('/production-orders/:orderId/versions/:versionId/closed-mixes', {
    schema: { params: { type: 'object', required: ['orderId', 'versionId'], properties: { orderId: uuid, versionId: uuid } } },
  }, request => withAccess(request, 'read', 'chief', async (tx, actor) => {
    const { orderId, versionId } = request.params
    // Follow the immutable start and close, independent of today's order, route and stock.
    const { rows } = await tx.query(`
      SELECT a.operation_id AS "operationId", a.order_version_id AS "versionId", c.original::jsonb->>'versionId' AS "requirementsVersion", a.id AS "startAuthorizationId",
        r.original::jsonb#>'{payload,parameters,transition}' AS transition,
        v.snapshot#>'{plan,requirements}' AS requirements, s.original::jsonb->'readings' AS submitted,
        a.used_at AS "startedAt", s.event_id AS "submissionEventId", s.author_id AS "submittedBy",
        c.event_id AS "closeEventId", c.author_id AS "closedBy", c.received_at AS "closedAt",
        r.event_id AS "resultEventId", r.original::jsonb#>>'{payload,outputLotId}' AS "outputLotId",
        r.original::jsonb#>>'{payload,quantity}' AS quantity, r.original::jsonb#>>'{payload,unit}' AS unit,
        r.original::jsonb#>'{payload,consumptionActionIds}' AS "consumptionActionIds"
      FROM start_authorizations a
      JOIN closed_operations x USING (org_id,operation_id)
      JOIN server_events c ON (c.org_id,c.event_id)=(x.org_id,x.event_id)
      JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(a.org_id,a.order_id,(c.original::jsonb->>'versionId')::uuid)
      JOIN server_events r ON r.org_id=a.org_id AND r.event_id=(c.original::jsonb->>'resultEventId')::uuid
      JOIN server_events s ON s.org_id=a.org_id AND s.event_id=(c.original::jsonb->>'submissionEventId')::uuid
      JOIN event_processing cp ON cp.event_id=c.event_id AND cp.status='applied'
      JOIN event_processing rp ON rp.event_id=r.event_id AND rp.status='applied'
      JOIN event_processing sp ON sp.event_id=s.event_id AND sp.status='applied'
      WHERE (a.org_id,a.order_id,a.order_version_id)=($1,$2,$3) AND a.used_at IS NOT NULL
        AND (v.id=a.order_version_id OR EXISTS (
          SELECT FROM lots l JOIN stock_positions p ON (p.org_id,p.lot_id)=(l.org_id,l.id)
          JOIN stock_movements m ON (m.org_id,m.position_id)=(p.org_id,p.id) AND m.kind='output'
          JOIN physical_actions f ON (f.org_id,f.action_id)=(m.org_id,m.action_id)
          WHERE (l.org_id,l.created_event_id,f.event_id,f.input_hash)=(a.org_id,r.event_id,r.event_id,r.original_hash)
            AND r.original::jsonb->'payload' @> jsonb_build_object('outputLotId',l.id,'quantity',m.quantity::text,
              'parameters',jsonb_build_object('itemId',l.item_id,'positionId',p.id,'movementId',m.id,'handlingUnitId',p.handling_unit_id))))
        AND r.author_id=c.author_id AND r.kind='operation_result' AND s.kind='mixing_submitted'
        AND (r.original::jsonb#>>'{payload,parameters,snapshot}') IS NOT DISTINCT FROM (s.original::jsonb->>'snapshot')
        AND c.original_hash=sha256(convert_to(c.original,'UTF8'))
        AND r.original_hash=sha256(convert_to(r.original,'UTF8'))
        AND s.original_hash=sha256(convert_to(s.original,'UTF8'))
        AND c.original::jsonb @> jsonb_build_object('type',c.kind,'eventId',c.event_id,'authorId',c.author_id,
          'versionId',v.id,'startAuthorizationId',a.id,'decision','close')
        AND r.original::jsonb @> jsonb_build_object('type',r.kind,'eventId',r.event_id,'authorId',c.author_id,
          'versionId',v.id,'startAuthorizationId',a.id,'submissionEventId',s.event_id,
          'payload',jsonb_build_object('operationId',a.operation_id))
        AND s.original::jsonb @> jsonb_build_object('type',s.kind,'eventId',s.event_id,'authorId',s.author_id,
          'versionId',v.id,'startAuthorizationId',a.id,'operationId',a.operation_id)
      ORDER BY c.received_at,c.event_id`, [actor.org_id, orderId, versionId])
    if (!rows.length) return fail(404, 'not_found', 'Нет закрытых замесов этой версии ПЗ')
    const history = []
    for (const { requirements, requirementsVersion, transition, submitted, ...mix } of rows) {
      const batch = {
        transition: transition ?? undefined,
        id: mix.startAuthorizationId, startVersion: mix.versionId, effective: { version: requirementsVersion, requirements }, closed: true,
      }
      const closed = transition ? await batchFacts(tx, actor.org_id, mix.operationId, batch) : undefined
      const facts = closed ?? await observations(tx, actor.org_id, mix.operationId, batch)
      const { journal, readings, verified } = facts
      if ((closed && (!closed.current || closed.submission.eventId !== mix.submissionEventId)) ||
          !verified || !readings.length || canonicalJson(readings) !== canonicalJson(submitted)) {
        return fail(409, 'version_stale', 'Не удалось сверить измерения замеса')
      }
      const historyRows = transition && await lateSubmissions(tx, actor.org_id, mix.operationId, batch)
      if (historyRows?.pending.length) return fail(409, 'version_stale', 'Не удалось сверить решения по передаче')
      const density = await closedDensity(tx, actor.org_id, mix.resultEventId,
        () => fail(409, 'version_stale', 'Не удалось сверить исправление плотности'))
      history.push({ ...mix, ...(density && { density }), ...(historyRows?.resolved.length && { submissionResolutions: historyRows.resolved }), ...(transition && { requirementsVersionId: requirementsVersion, transition }), measurements: journal.measurements })
    }
    return history
  }, { bindWebSession: true }))

  const path = '/operations/:operationId/measurements'
  const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'] }

  api.post<{ Params: { operationId: string }; Body: { conflictId: string; reviewHash: string; reason: string; decision: 'resolve' } }>(
    '/operations/:operationId/submission-resolutions', {
      schema: { params, body: { type: 'object', additionalProperties: false,
        required: ['conflictId', 'reviewHash', 'reason', 'decision'], properties: {
          conflictId: uuid, reviewHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          reason: text(1000), decision: { const: 'resolve' } } } },
    }, async (request, reply) => {
      const operation = request.params.operationId.toLowerCase()
      const { conflictId, reviewHash, reason } = request.body
      const kind = 'mixing_submission_resolved'
      const outcome = await withAccess(request, 'write', 'chief', async (tx, actor) => {
        const { org_id: org, employee_id: chief } = actor
        return command(tx, request, org, chief, kind, [operation, canonicalJson(request.body)], async () => {
          const facts = await load(tx, actor, operation, fail)
          const { batch, coverage } = facts
          const { pending } = await lateSubmissions(tx, org, operation, batch)
          const conflict = pending.find(row => row.source.conflictId === conflictId)
          const stale = () => fail(409, 'version_stale', 'Обновите журнал и повторите сверку конфликта')
          if (!conflict || !facts.verified || batch.closed || !batch.transition) return stale()
          const review = (await resolutionReview(tx, org, facts, [conflict]))?.(conflict)
          if (!review || review.reviewHash !== reviewHash) return stale()
          await submissionDraws(tx, actor, operation, fail, coverage, batch)
          const { eventId } = conflict.source
          const { rows: [saved] } = await tx.query(`
            INSERT INTO submission_resolutions(org_id,event_id,conflict_id,author_id,reason,evidence)
            VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING decided_at`,
          [org, eventId, conflictId, chief, reason, review.evidence])
          if (!saved) return stale()
          const body = { ...request.body, operationId: operation, eventId, chief, decidedAt: saved.decided_at.toISOString() }
          await audit(tx, org, kind, { actor: chief, reason, detail: body })
          return { status: 201, body }
        })
      }, { bindWebSession: true })
      return reply.code(outcome.status).send(outcome.body)
    })

  api.get<{ Params: { operationId: string } }>(path, { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      const operationId = request.params.operationId.toLowerCase()
      await checkJournalAccess(tx, actor, operationId, fail)
      const facts = await load(tx, actor, operationId, fail)
      const { journal, batch, readings, units, coverage, snapshot, submission, current, verified } = facts
      const { pending, resolved } = actor.role === 'operator' ? { pending: [], resolved: [] }
        : await lateSubmissions(tx, actor.org_id, operationId, batch)
      if (!verified) {
        if (!batch.transition) return fail(409, 'version_stale', 'Не удалось сверить измерения замеса')
        if (pending.length) return fail(409, 'late_mixing_submission',
          'Конфликт передачи ' + pending[0].source.eventId + ' блокирует закрытие. Не удалось сверить факты перехода')
        return fail(409, 'version_stale', 'Не удалось сверить факты перехода')
      }
      const { missingMixingIndicators, suspensionMassMeasurementId } = journal
      const { rows: [close] } = batch.closed ? await tx.query(`
        SELECT e.original::jsonb->>'resultEventId' AS result FROM closed_operations c JOIN server_events e USING(org_id,event_id)
        WHERE (c.org_id,c.operation_id)=($1,$2) AND e.original_hash=sha256(convert_to(e.original,'UTF8'))`,
      [actor.org_id, operationId]) : { rows: [] }
      const density = close && await closedDensity(tx, actor.org_id, close.result,
        () => fail(409, 'version_stale', 'Не удалось сверить исправление плотности'))
      const change = batch.transition && { transition: batch.transition,
        viscosityTarget: batch.effective.requirements?.targets?.find(t => t.mixingIndicator === 'viscosity') }
      if (actor.role === 'operator') return { ...journal, ...change, ...(density && { density }),
        submissionBlocked: (await versionError(tx, actor.org_id, operationId))?.permitted === false || undefined,
        startAuthorizationId: batch.id, indicatorUnits: units,
        snapshot, submittedEventId: current ? submission.eventId : undefined, resubmissionRequired: !!submission && !current }

      const describe = actor.role === 'chief' ? await resolutionReview(tx, actor.org_id, facts, pending) : undefined
      const conflicts = pending.map(row => {
        const decision = describe?.(row)
        return decision ? { ...row.source, original: row.original, reviewHash: decision.reviewHash,
          materials: decision.evidence.materials, ...row.binding } : row.source
      })
      const history = actor.role === 'chief' ? resolved : resolved.map(({ original, hash, ...summary }) => summary)
      const review = { ...journal, ...change, ...(density && { density }), ...(conflicts.length && { submissionConflicts: conflicts }),
        ...(history.length && { submissionResolutions: history }) }
      const reviewGaps = []
      if (missingMixingIndicators.length) reviewGaps.push('mixing_indicators')
      if (!suspensionMassMeasurementId) reviewGaps.push('suspension_mass')
      if (typeof coverage === 'string') reviewGaps.push(coverage)
      else if (coverage.missingConfirmationHandlingUnitIds.length) reviewGaps.push('remaining_confirmations')
      if (!batch.effective.requirements?.materials?.length) return { ...review, reviewGaps }
      const { missingConsumptionItemIds } = await missingComponentFacts(tx, actor, operationId, fail, batch)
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
      return { ...review, balance, tolerances, latestSubmission, submissionReview, reviewGaps, hasMissingConsumptionFact: missingConsumptionItemIds.length > 0,
        consumptionReview: { missingConsumptionItemIds, latestDraws } }
    }))

  api.post<{ Params: { operationId: string }; Body: Submission }>(
    '/operations/:operationId/mixing-submissions', {
      schema: { params, body: { type: 'object', additionalProperties: false,
        required: ['versionId', 'startAuthorizationId'], properties: { versionId: uuid, startAuthorizationId: uuid,
          signedOriginal: { type: 'string', maxLength: 2048 }, snapshot: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } },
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
          const { batch, journal, readings, coverage, snapshot, submission, current, verified } = await load(tx, actor, operationId, fail)
          const signed = await verifySubmission(tx, actor, operationId, request.headers['idempotency-key'] as string, request.body, fail)
          const error = signed && !batch.closed && await versionError(tx, org, operationId)
          if (signed && !batch.closed && (batch.effective.version !== signed.event.versionId || (error && !error.permitted))) {
            return conflictSubmission(tx, actor, batch, signed, fail, error?.id)
          }
          await requireOpenMix(tx, org, operationId, fail)
          if (batch.id !== request.body.startAuthorizationId.toLowerCase() || batch.effective.version !== request.body.versionId.toLowerCase()) {
            return fail(409, 'version_stale', 'Проверьте запуск и утверждённую версию ПЗ')
          }
          const alreadySubmitted = () => fail(409, 'version_stale', 'Этот замес уже передан на проверку')
          if (current || (batch.transition && (await tx.query(`
            SELECT FROM server_events WHERE org_id=$1 AND kind='mixing_submitted'
              AND (original::jsonb->>'startAuthorizationId')::uuid=$2
              AND original::jsonb->>'versionId' IS DISTINCT FROM $3`, [org, batch.id, batch.effective.version])).rowCount)) {
            return alreadySubmitted()
          }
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
          const latestDrawIds = await submissionDraws(tx, actor, operationId, fail, coverage, batch)
          if (!request.body.snapshot) return fail(409, 'version_stale', 'Обновите журнал перед передачей')
          const eventId = signed?.event.eventId ?? randomUUID()
          const context = { operationId, versionId: batch.effective.version, startAuthorizationId: batch.id, eventId, authorId }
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
          const batch = await currentBatch(tx, actor, operationId, () =>
            fail(409, 'version_stale', 'Нет подтверждённого старта этого замеса по указанной версии'))
          return recordReading(tx, actor, operationId, batch, input, fail)
        })
    })
    return reply.code(outcome.status).send({ ...outcome.body as object, replayed: outcome.replayed === true })
  })
}

// Called after assignment and replay checks under the organization lock.
export async function recordReading(tx: PoolClient, actor: AuthorizedActor, operationId: string,
  batch: BatchFacts, input: Reading, fail: RouteAccess['fail']) {
  const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
  if (!deviceId || batch.closed || !await matchesRequirements(tx, org, batch, operationId)) {
    return fail(409, 'version_stale', 'Проверьте запуск и применимые требования')
  }
  const { startAuthorizationId, versionId, measurementId, occurredAt, parameter, unit, value, sampleContext } = input
  if (input.measurementPurpose && (value.startsWith('-') || !/[1-9]/.test(value) || input.mixingIndicator || input.lotId || !Object.hasOwn(massInMilligrams, unit))) {
    return fail(400, 'invalid_request', 'Укажите массу суспензии в единице массы без показателя контроля и партии сырья')
  }
  if (batch.id !== startAuthorizationId.toLowerCase() || batch.effective.version !== versionId.toLowerCase()) {
    return fail(409, 'version_stale', 'Проверьте запуск и применимые требования')
  }
  const { rows: [start] } = await tx.query<{ in_range: boolean }>(`
    SELECT $5::timestamptz BETWEEN coalesce($6::timestamptz,used_at) AND clock_timestamp() AS in_range
    FROM start_authorizations a
    WHERE (a.org_id,a.operation_id,a.id,a.order_version_id)=($1,$2,$3,$4) AND a.used_at IS NOT NULL`, [org, operationId, batch.id, batch.startVersion, occurredAt, batch.transition?.effectiveAt])
  if (!start) return fail(409, 'version_stale', 'Нет подтверждённого старта этого замеса по указанной версии')
  if (!start.in_range) {
    return fail(400, 'invalid_request', 'Проверьте время измерения относительно старта и времени сервера')
  }
  if (input.mixingIndicator) {
    if (indicatorUnits(batch.effective.requirements)[input.mixingIndicator] !== unit) {
      return fail(400, 'invalid_request', 'Проверьте показатель и единицу по применимой версии ПЗ')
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
}
