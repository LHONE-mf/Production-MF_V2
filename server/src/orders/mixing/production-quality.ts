import { closedDensity } from './batch-facts.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { singleOutput } from './mixing-close.js'
import { mixingIndicator } from '../../documents/order-planning.js'
import { assignedOperator } from '../operation-assignments.js'
import { readBatch } from './mixing-measurements.js'

type Source = {
  versionId: string; resultEventId: string; closeEventId: string; outputLotId: string; handlingUnitId: string
}
type Decision = Source & {
  densityApprovalId?: string
  conclusion: 'positive' | 'negative'; reason: string
}
const uuid = { type: 'string', pattern: uuidPattern }
const sourceFields = { versionId: uuid, resultEventId: uuid, closeEventId: uuid, outputLotId: uuid, handlingUnitId: uuid }
const properties = { ...sourceFields,
  conclusion: { enum: ['positive', 'negative'] },
  reason: { type: 'string', maxLength: 800, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' } }

async function meets(tx: PoolClient, criterion: { comparison: string; value: string }, value: string) {
  const { rows: [{ passed }] } = await tx.query(`SELECT CASE $1::text
    WHEN 'min' THEN $2::numeric >= $3::numeric WHEN 'max' THEN $2::numeric <= $3::numeric
    WHEN 'equal' THEN $2::numeric = $3::numeric END AS passed`, [criterion.comparison, value, criterion.value])
  return passed === true
}

async function inspectOutput(load: typeof readBatch, tx: PoolClient, actor: AuthorizedActor, operationId: string, input: Omit<Decision, 'reason' | 'conclusion'> & Partial<Pick<Decision, 'conclusion'>>,
  fail: RouteAccess['fail'], repeat = false, editing = false) {
  const { batch, journal, current, submission, snapshot, coverage } = await load(tx, actor, operationId, fail)
  const { requirements: { criteria }, output } = singleOutput(batch, fail)
  if (!current || !batch.closed || batch.effective.version !== input.versionId.toLowerCase() ||
      output.qcRequired !== true ||
      !criteria?.length || journal.missingMixingIndicators.length) {
    return fail(409, 'version_stale', 'Проверьте версию, закрытие замеса и требования ОТК')
  }
  const stale = () => fail(409, 'version_stale', 'Проверьте исходную плотность, исправление и партию')
  const density = await closedDensity(tx, actor.org_id, input.resultEventId, stale)
  const { proposal, approval } = density ?? {}
  const strict = editing || !!proposal
  if (strict && (batch.transition || criteria.length !== 1 || criteria[0].mixingIndicator !== 'density' ||
      typeof coverage === 'string' || !coverage.balanced || coverage.adjusted || !coverage.drawEvents.length)) return stale()
  const { rows: [stock] } = await tx.query(`
    SELECT i.sku,i.name,l.number AS "lotNumber",u.code AS "packageCode",u.kind AS "packageKind",
      ARRAY(SELECT reason FROM active_quality_holds WHERE org_id=p.org_id AND position_id=p.id ORDER BY reason) AS holds,
      h.id AS "holdId",p.id AS "positionId",m.id AS "movementId",m.quantity::text AS quantity,i.unit,
      encode(r.original_hash,'hex') AS "resultHash",encode(c.original_hash,'hex') AS "closeHash"
    FROM server_events r JOIN event_processing rp ON rp.event_id=r.event_id AND rp.status='applied'
    JOIN server_events c ON c.org_id=r.org_id AND c.kind='operation_closed' AND c.event_id=$4
    JOIN event_processing cp ON cp.event_id=c.event_id AND cp.status='applied'
    JOIN lots l ON (l.org_id,l.created_event_id)=(r.org_id,r.event_id)
    JOIN items i ON (i.org_id,i.id)=(l.org_id,l.item_id) AND i.kind='intermediate'
    JOIN stock_positions p ON (p.org_id,p.lot_id)=(l.org_id,l.id)
    JOIN handling_units u ON (u.org_id,u.lot_id,u.id)=(l.org_id,l.id,p.handling_unit_id)
    JOIN physical_actions a ON (a.org_id,a.event_id,a.input_hash)=(r.org_id,r.event_id,r.original_hash)
    JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(a.org_id,a.action_id,p.id) AND m.kind='output'
    JOIN quality_holds h ON (h.org_id,h.position_id)=(p.org_id,p.id)
      AND h.reason='production_pending' AND h.incoming_case_id IS NULL
    WHERE (r.org_id,r.event_id,l.id,p.handling_unit_id,i.id)=($1,$3,$5,$6,$7) AND r.kind='operation_result'
      AND p.physical_quantity=m.quantity
      AND lower(r.original::jsonb#>>'{payload,parameters,itemId}')=i.id::text
      AND c.original_hash=sha256(convert_to(c.original,'UTF8')) AND r.original_hash=sha256(convert_to(r.original,'UTF8'))
      AND c.original::jsonb @> jsonb_build_object('type',c.kind,'eventId',c.event_id,'resultEventId',r.event_id,
        'versionId',$8::uuid,'submissionEventId',$9::uuid,'startAuthorizationId',$10::uuid,
        'decision','close','payload',jsonb_build_object('operationId',$2::uuid))
      AND r.original::jsonb @> jsonb_build_object('type',r.kind,'eventId',r.event_id,'physicalActionId',a.action_id,
        'versionId',$8::uuid,'submissionEventId',$9::uuid,'startAuthorizationId',$10::uuid,
        'payload',jsonb_build_object('operationId',$2::uuid,'outputLotId',l.id,'quantity',m.quantity::text,'unit',i.unit,
          'parameters',jsonb_build_object('qcRequired',true,'snapshot',$11::text,
            'handlingUnitId',p.handling_unit_id,'positionId',p.id,'movementId',m.id)))
      AND ${repeat || strict ? `NOT EXISTS (SELECT FROM stock_movements other WHERE (other.org_id,other.position_id)=(p.org_id,p.id) AND other.id<>m.id)
        AND NOT EXISTS (SELECT FROM stock_positions other WHERE (other.org_id,other.lot_id)=(p.org_id,l.id) AND other.id<>p.id)
        AND NOT EXISTS (SELECT FROM handling_units other WHERE (other.org_id,other.lot_id)=(p.org_id,l.id) AND other.id<>u.id)
        AND (l.original_expires_at IS NULL OR l.original_expires_at>clock_timestamp())
        AND NOT EXISTS (SELECT FROM received_damage d WHERE (d.org_id,d.position_id)=(p.org_id,p.id))
        AND lower(r.original::jsonb#>>'{payload,parameters,receipt,locationId}')=p.location_id::text`
        : 'true'}
      AND ${repeat ? 'true' : `NOT EXISTS (SELECT FROM server_events d WHERE d.org_id=r.org_id AND d.kind='production_quality_decided'
        AND (d.original::jsonb->>'resultEventId')::uuid=r.event_id)`}
    ${!repeat && input.conclusion ? 'FOR UPDATE OF p' : ''}`, [actor.org_id, operationId, input.resultEventId, input.closeEventId, input.outputLotId,
    input.handlingUnitId, output.itemId, batch.effective.version, submission.eventId, batch.id, snapshot])
  if (!stock) return fail(409, 'version_stale', 'Нет ожидающего решения полного выхода замеса')

  if (strict) {
    if (!repeat && (stock.holds.length !== 1 || stock.holds[0] !== 'production_pending')) return stale()
    const { rowCount } = await tx.query(`
      SELECT FROM server_events r WHERE r.org_id=$1 AND r.event_id=$2
        AND NOT EXISTS (SELECT FROM reservations b WHERE b.org_id=r.org_id AND b.position_id=$5)
        AND NOT EXISTS (SELECT FROM lots l WHERE l.org_id=r.org_id AND l.created_event_id=r.event_id AND l.id<>$3)
        AND r.original::jsonb#>'{payload,parameters,inputs}'=(
          SELECT jsonb_agg(jsonb_build_object('eventId',a.event_id,'actionId',a.action_id,'lotId',p.lot_id) ORDER BY a.event_id)
          FROM physical_actions a JOIN stock_movements m USING(org_id,action_id)
          JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
          JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
          WHERE a.org_id=$1 AND a.event_id=ANY($4::uuid[]) AND m.kind='consumption'
            AND e.kind='material_consumed' AND lower(e.original::jsonb->>'physicalActionId')=a.action_id::text
            AND lower(e.original::jsonb#>>'{payload,positionId}')=p.id::text
            AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
          HAVING count(*)=cardinality($4::uuid[]))`, [actor.org_id, input.resultEventId, input.outputLotId,
        typeof coverage === 'string' ? [] : coverage.drawEvents, stock.positionId])
    if (!rowCount) return stale()
  }
  const checks = []
  for (const criterion of criteria) {
    const code = criterion.mixingIndicator
    const reading = code && journal.measurements.find(row => row.measurementId === journal.latestMeasurementIds[code])
    if (!code || !mixingIndicator.enum.includes(code) || !reading || reading.lotId || reading.unit !== criterion.unit || !criterion.method?.trim() ||
        reading.sampleContext.method !== criterion.method || !criterion.field?.trim() ||
        !['min', 'max', 'equal'].includes(criterion.comparison) || !/^-?\d+(\.\d+)?$/.test(criterion.value)) {
      return fail(409, 'invalid_request', 'Нужен явный показатель с совпадающими единицей и методом')
    }
    if (proposal && (proposal.body.authorId !== reading.authorId || proposal.body.measurementId !== reading.measurementId ||
        proposal.body.oldValue !== reading.value || proposal.body.snapshot !== snapshot ||
        proposal.body.resultHash !== stock.resultHash || proposal.body.closeHash !== stock.closeHash ||
        proposal.body.previousCorrectionId !== (reading.corrections.at(-1)?.correctionId ?? null) ||
        canonicalJson(proposal.body.criterion) !== canonicalJson(criterion))) return stale()
    if (input.conclusion && ((!approval && proposal) || input.densityApprovalId !== approval?.body.eventId)) return stale()
    const value = approval ? proposal.body.newValue : reading.value
    const passed = await meets(tx, criterion, value)
    if (input.conclusion === 'positive' && passed !== true) return fail(409, 'invalid_request', 'Критерий ОТК не выполнен')
    checks.push({ criterion, ...(batch.transition && { versionId: reading.versionId }), measurementId: reading.measurementId, correctionId: reading.corrections.at(-1)?.correctionId ?? null,
      authorId: reading.authorId, value, passed })
  }
  return { ...stock, checks, snapshot, ...(density && { density }), submissionEventId: submission.eventId, startAuthorizationId: batch.id }
}

export function registerProductionQuality(api: FastifyInstance, { withAccess, fail, command }: RouteAccess, load = readBatch) {
  registerRechecks(api, { withAccess, fail, command }, load)
  registerDensity(api, { withAccess, fail, command }, load)
  for (const corrections of [false, true]) api.get(corrections ? '/production-quality/density' : '/production-quality', (request, reply) => withAccess(request, 'read', 'inventory', async (tx, actor) => {
    if (actor.role !== 'qa' && !(corrections && (actor.role === 'chief' || actor.role === 'operator' && actor.device_id))) return fail(403, 'permission_denied', 'Требуется сотрудник ОТК')
    reply.header('Cache-Control', 'no-store')
    const { rows } = await tx.query(`
      SELECT o.id AS "operationId", c.event_id AS "closeEventId", r.response->>'versionId' AS "versionId",
        r.response->>'resultEventId' AS "resultEventId", r.response->>'outputLotId' AS "outputLotId",
        r.response->>'handlingUnitId' AS "handlingUnitId"
      FROM operations o
      JOIN closed_operations c ON (c.org_id,c.operation_id)=(o.org_id,o.id)
      JOIN command_idempotency r ON r.org_id=o.org_id AND r.operation='operation_closed'
        AND r.status_code=201 AND r.response->>'eventId'=c.event_id::text
      JOIN active_quality_holds h ON h.org_id=o.org_id AND h.position_id::text=r.response->>'positionId'
        AND h.reason='production_pending'
      WHERE o.org_id=$1 AND ($3 OR EXISTS (SELECT FROM employee_workshops w
        WHERE (w.org_id,w.workshop_id,w.employee_id)=(o.org_id,o.workshop_id,$2))) ORDER BY o.id`,
      [actor.org_id, actor.employee_id, actor.role === 'chief'])
    const outputs = []
    const unavailable = new Error()
    for (const { operationId, ...source } of rows) {
      try {
        if (actor.role === 'operator' && !await assignedOperator(tx, actor, operationId)) continue
        const { sku, name, lotNumber, packageCode, packageKind, holds, quantity, unit, positionId, checks, density } =
          await inspectOutput(load, tx, actor, operationId, source, () => { throw unavailable }, false, corrections)
        if (actor.role === 'operator') {
          if (!density && checks[0].authorId === actor.employee_id) outputs.push({ operationId, source, checks, lotNumber, packageCode })
          continue
        }
        if (corrections !== Boolean(density && !density.approval)) continue
        if (density?.approval) source.densityApprovalId = density.approval.body.eventId
        outputs.push({ operationId, source, ...(density && { density }), sku, name, lotNumber, packageCode, packageKind, holds,
          quantity, unit, positionId, checks })
      } catch (error) {
        if (error !== unavailable) throw error
      }
    }
    return { authorId: actor.employee_id, deviceId: actor.device_id, outputs }
  }, { bindWebSession: !request.headers.authorization }))

  api.post<{ Params: { operationId: string }; Body: Decision }>('/operations/:operationId/production-quality', {
    schema: { params: { type: 'object', required: ['operationId'], properties: { operationId: uuid } },
      body: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties: { ...properties, densityApprovalId: uuid } } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const input = request.body
    const outcome = await withAccess(request, 'write', 'inventory', async (tx, actor) => {
      const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
      if (actor.role !== 'qa') return fail(403, 'permission_denied', 'Требуется сотрудник ОТК')
      if (!(await tx.query(`SELECT FROM operations o JOIN employee_workshops w USING(org_id,workshop_id)
        WHERE (o.org_id,o.id,w.employee_id)=($1,$2,$3)`, [org, operationId, authorId])).rowCount) {
        return fail(404, 'not_found', 'Операция не найдена')
      }
      const type = 'production_quality_decided'
      return command(tx, request, org, authorId + ':' + deviceId, type, [operationId, canonicalJson(input)], async () => {
        const evidence = await inspectOutput(load, tx, actor, operationId, input, fail)
        const eventId = randomUUID()
        const receipt = { requestId: request.headers['idempotency-key'], eventId, operationId, ...input, authorId, deviceId, positionId: evidence.positionId,
          quantity: evidence.quantity, unit: evidence.unit }
        const original = canonicalJson({ type, ...receipt, ...evidence, requestId: request.headers['idempotency-key'] })
        await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [org, eventId, authorId, deviceId, type, original, hashSecret(original), actor.access_revision])
        await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
        await audit(tx, org, type, { actor: authorId, device: deviceId, detail: { eventId, operationId, resultEventId: input.resultEventId } })
        return { status: 201, body: receipt }
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}

type Recheck = {
  decisionId: string; previousId: string; scope: 'full'; action: 'prepare' | 'approve' | 'measure' | 'decide'
  reason: string; occurredAt?: string; value?: string; conclusion?: Decision['conclusion']
}

function registerRechecks(api: FastifyInstance, { withAccess, fail, command }: RouteAccess, load: typeof readBatch) {
  const path = '/production-quality/rechecks'
  const type = 'production_recheck'
  const roles = ['chief', 'qa', 'technologist']
  async function review(tx: PoolClient, actor: AuthorizedActor, id?: string) {
    const { rows } = await tx.query(`
      SELECT h.root_id AS "decisionId",h.source,
        jsonb_agg(jsonb_build_object('eventId',h.event_id,'hash',encode(h.original_hash,'hex'),
          'at',h.received_at,'body',h.body) ORDER BY h.step) AS history
      FROM production_quality_history h JOIN operations o ON (o.org_id,o.id)=(h.org_id,(h.source->>'operationId')::uuid)
      WHERE h.org_id=$1 AND ($2::uuid IS NULL OR h.root_id=$2) AND h.source->>'conclusion'='negative'
        AND ($3 OR EXISTS (SELECT FROM employee_workshops w
          WHERE (w.org_id,w.workshop_id,w.employee_id)=(o.org_id,o.workshop_id,$4)))
      GROUP BY h.root_id,h.source ORDER BY h.root_id`, [actor.org_id, id, actor.role === 'chief', actor.employee_id])
    const available = []
    const unavailable = new Error()
    for (const { decisionId, source, history } of rows) {
      try {
        const output = await inspectOutput(load, tx, actor, source.operationId, source, () => { throw unavailable }, true)
        if (output.checks.length !== 1 || !Object.entries(output).every(([key, value]) =>
          key === 'holds' || canonicalJson(value) === canonicalJson(source[key]))) continue
        const { operationId, versionId, resultEventId, closeEventId, outputLotId, handlingUnitId } = source
        available.push({ ...output, operationId, source: { versionId, resultEventId, closeEventId, outputLotId, handlingUnitId },
          decisionId, history })
      } catch (error) {
        if (error !== unavailable) throw error
      }
    }
    return available
  }

  api.get(path, (request, reply) => withAccess(request, 'read', 'catalog', async (tx, actor) => {
    if (!roles.includes(actor.role)) return fail(403, 'permission_denied', 'Нет доступа к повторному контролю')
    reply.header('Cache-Control', 'no-store')
    return { authorId: actor.employee_id, deviceId: actor.device_id, outputs: await review(tx, actor) }
  }, { bindWebSession: !request.headers.authorization }))

  api.post<{ Body: Recheck }>(path, { schema: { body: {
    type: 'object', additionalProperties: false, required: ['decisionId', 'previousId', 'scope', 'action', 'reason'],
    properties: { decisionId: uuid, previousId: uuid, scope: { const: 'full' }, occurredAt: { type: 'string', format: 'date-time' }, reason: properties.reason,
      action: { enum: ['prepare', 'approve', 'measure', 'decide'] }, conclusion: properties.conclusion,
      value: { type: 'string', maxLength: 36, pattern: '^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$' } },
  } } }, async (request, reply) => {
    // The history compares JSON strings against PostgreSQL's canonical UUIDs.
    const input = { ...request.body, decisionId: request.body.decisionId.toLowerCase(), previousId: request.body.previousId.toLowerCase() }
    const { action, decisionId, previousId, value, conclusion } = input
    const outcome = await withAccess(request, 'write', 'catalog', async (tx, actor) => {
      const { org_id: org, employee_id: authorId, device_id: deviceId, role } = actor
      if (!roles.includes(role) || (role === 'technologist' && action !== 'prepare') || (action === 'measure' && role !== 'qa')) {
        return fail(403, 'permission_denied', 'Нет полномочий для этого действия')
      }
      if ((action === 'measure') !== (input.occurredAt !== undefined) || (action === 'measure') !== (value !== undefined) || (action === 'decide') !== (conclusion !== undefined)) {
        return fail(400, 'invalid_request', 'Проверьте поля повторного контроля')
      }
      const { rows: [scope] } = await tx.query(`
        SELECT FROM server_events e JOIN operations o ON (o.org_id,o.id)=(e.org_id,(e.original::jsonb->>'operationId')::uuid)
        WHERE (e.org_id,e.event_id,e.kind)=($1,$2,'production_quality_decided') AND ($3 OR EXISTS (
          SELECT FROM employee_workshops w WHERE (w.org_id,w.workshop_id,w.employee_id)=(o.org_id,o.workshop_id,$4)))`,
      [org, decisionId, role === 'chief', authorId])
      if (!scope) return fail(404, 'not_found', 'Акт не найден')
      return command(tx, request, org, authorId + ':' + deviceId, type, [canonicalJson(input)], async () => {
        const [record] = await review(tx, actor, decisionId)
        const previous = record?.history.at(-1)
        const last = previous?.body
        const allowed = {
          prepare: last?.conclusion === 'negative' || last?.action === 'prepare',
          approve: last?.action === 'prepare',
          measure: last?.action === 'approve',
          decide: last?.action === 'measure',
        }
        if (!allowed[action] || previous.eventId !== previousId || !record.holds.includes('production_negative')) {
          return fail(409, 'version_stale', 'Проверьте акт, программу и этап повторного контроля')
        }
        if (input.occurredAt && !(await tx.query(`SELECT FROM server_events WHERE event_id=$1
          AND $2::timestamptz BETWEEN received_at AND clock_timestamp()`, [previousId, input.occurredAt])).rowCount) {
          return fail(409, 'invalid_request', 'Нужен новый замер после утверждения программы')
        }
        if (conclusion === 'positive' && (last.passed !== true || record.holds.length !== 1)) {
          return fail(409, 'quality_restricted', 'Нет подтверждения соответствия всей партии')
        }
        const source = record.history[0].body
        const eventId = randomUUID()
        const receipt = { ...input, eventId, authorId, deviceId, requestId: request.headers['idempotency-key'],
          operationId: source.operationId, positionId: source.positionId, quantity: source.quantity, unit: source.unit }
        const original = canonicalJson({ ...receipt, type, previousHash: previous.hash, role,
          ...(value !== undefined && { passed: await meets(tx, source.checks[0].criterion, value) }) })
        await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision,dependency_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [org, eventId, authorId, deviceId, type, original, hashSecret(original), actor.access_revision, previousId])
        await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
        await audit(tx, org, type, { actor: authorId, device: deviceId, detail: { eventId, decisionId, previousId, action } })
        return { status: 201, body: receipt }
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}

type Proposal = Source & { measurementId: string; oldValue: string; newValue: string; reason: string }
type Approval = Source & { proposalId: string; proposalHash: string }

function registerDensity(api: FastifyInstance, { withAccess, fail, command }: RouteAccess, load: typeof readBatch) {
  const decimal = { type: 'string', maxLength: 36, pattern: '^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$' }
  const propose = { ...sourceFields, measurementId: uuid, oldValue: decimal, newValue: decimal, reason: properties.reason }
  const approve = { ...sourceFields, proposalId: uuid, proposalHash: { type: 'string', pattern: '^[a-f0-9]{64}$' } }
  api.post<{ Params: { operationId: string }; Body: Proposal | Approval }>('/operations/:operationId/density', {
    schema: { params: { type: 'object', required: ['operationId'], properties: { operationId: uuid } },
      body: { oneOf: [propose, approve].map(fields => ({
        type: 'object', additionalProperties: false, required: Object.keys(fields), properties: fields,
      })) } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const input = request.body
    const approving = 'proposalId' in input
    const outcome = await withAccess(request, 'write', approving ? 'inventory' : 'active', async (tx, actor) => {
      const { org_id: org, employee_id: authorId, device_id: deviceId, role } = actor
      if (approving ? !['chief', 'qa'].includes(role) : role !== 'operator' || !deviceId || !await assignedOperator(tx, actor, operationId)) {
        return fail(403, 'permission_denied', 'Нет права на исправление плотности')
      }
      if (role === 'qa' && !(await tx.query(`SELECT FROM operations o JOIN employee_workshops w USING(org_id,workshop_id)
        WHERE (o.org_id,o.id,w.employee_id)=($1,$2,$3)`, [org, operationId, authorId])).rowCount) {
        return fail(404, 'not_found', 'Операция не найдена')
      }
      const type = approving ? 'density_approved' : 'density_proposed'
      return command(tx, request, org, authorId + ':' + deviceId, type, [operationId, canonicalJson(input)], async () => {
        const output = await inspectOutput(load, tx, actor, operationId, input, fail, false, true)
        const { density, positionId, quantity, unit, snapshot, resultHash, closeHash } = output
        const check = output.checks[0]
        if (approving) {
          if (!density || density.approval || density.proposal.body.eventId !== input.proposalId ||
              density.proposal.hash !== input.proposalHash || authorId === check.authorId) {
            return fail(409, 'version_stale', 'Проверьте предложение автора')
          }
        } else {
          if (check.authorId !== authorId) return fail(403, 'permission_denied', 'Только автор замера')
          if (density || check.measurementId !== input.measurementId || check.value !== input.oldValue ||
              !(await tx.query('SELECT WHERE $1::numeric<>$2::numeric', [input.newValue, input.oldValue])).rowCount) {
            return fail(409, 'version_stale', 'Проверьте замер и новое значение')
          }
        }
        const eventId = randomUUID()
        const receipt = { ...input, eventId, authorId, deviceId, operationId, positionId, quantity, unit, requestId: request.headers['idempotency-key'] }
        const original = canonicalJson({ ...receipt, type, role, snapshot, resultHash, closeHash, criterion: check.criterion,
          previousCorrectionId: check.correctionId, passed: await meets(tx, check.criterion, approving ? density.proposal.body.newValue : input.newValue) })
        await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision,dependency_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [org, eventId, authorId, deviceId, type, original, hashSecret(original), actor.access_revision, input.resultEventId])
        await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
        await audit(tx, org, type, { actor: authorId, device: deviceId, detail: { eventId, operationId, resultEventId: input.resultEventId } })
        return { status: 201, body: receipt }
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}
