import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { readBatch } from './mixing-measurements.js'

type Decision = {
  versionId: string; resultEventId: string; closeEventId: string; outputLotId: string; handlingUnitId: string
  conclusion: 'positive' | 'negative'; reason: string
}
const uuid = { type: 'string', pattern: uuidPattern }
const properties = { versionId: uuid, resultEventId: uuid, closeEventId: uuid, outputLotId: uuid, handlingUnitId: uuid,
  conclusion: { enum: ['positive', 'negative'] },
  reason: { type: 'string', maxLength: 800, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' } }

async function inspectOutput(tx: PoolClient, actor: AuthorizedActor, operationId: string, input: Decision,
  fail: RouteAccess['fail']) {
  const { batch, journal, current, submission, snapshot } = await readBatch(tx, actor, operationId, fail)
  const { criteria, mixOutputs } = batch.requirements ?? {}
  const output = mixOutputs?.[0]
  if (!current || !batch.closed || batch.version !== input.versionId.toLowerCase() ||
      mixOutputs?.length !== 1 || output?.qcRequired !== true || output.toleranceText !== undefined ||
      !criteria?.length || journal.missingMixingIndicators.length) {
    return fail(409, 'version_stale', 'Проверьте версию, закрытие замеса и требования ОТК')
  }
  const { rows: [stock] } = await tx.query(`
    SELECT h.id AS "holdId",p.id AS "positionId",m.id AS "movementId",m.quantity::text AS quantity,i.unit,
      encode(r.original_hash,'hex') AS "resultHash",encode(c.original_hash,'hex') AS "closeHash"
    FROM server_events r JOIN event_processing rp ON rp.event_id=r.event_id AND rp.status='applied'
    JOIN server_events c ON c.org_id=r.org_id AND c.kind='operation_closed' AND c.event_id=$4
    JOIN event_processing cp ON cp.event_id=c.event_id AND cp.status='applied'
    JOIN lots l ON (l.org_id,l.created_event_id)=(r.org_id,r.event_id)
    JOIN items i ON (i.org_id,i.id)=(l.org_id,l.item_id) AND i.kind='intermediate'
    JOIN stock_positions p ON (p.org_id,p.lot_id)=(l.org_id,l.id)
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
      AND NOT EXISTS (SELECT FROM server_events d WHERE d.org_id=r.org_id AND d.kind='production_quality_decided'
        AND (d.original::jsonb->>'resultEventId')::uuid=r.event_id)
    FOR UPDATE OF p`, [actor.org_id, operationId, input.resultEventId, input.closeEventId, input.outputLotId,
    input.handlingUnitId, output.itemId, batch.version, submission.eventId, batch.id, snapshot])
  if (!stock) return fail(409, 'version_stale', 'Нет ожидающего решения полного выхода замеса')

  const checks = []
  for (const criterion of criteria) {
    const code = criterion.mixingIndicator
    const reading = code && journal.measurements.find(row => row.measurementId === journal.latestMeasurementIds[code])
    if (!reading || reading.lotId || reading.unit !== criterion.unit || !criterion.method?.trim() ||
        reading.sampleContext.method !== criterion.method || !criterion.field?.trim() ||
        !['min', 'max', 'equal'].includes(criterion.comparison) || !/^-?\d+(\.\d+)?$/.test(criterion.value)) {
      return fail(409, 'invalid_request', 'Нужен явный показатель с совпадающими единицей и методом')
    }
    const { rows: [{ passed }] } = await tx.query(`SELECT CASE $1::text
      WHEN 'min' THEN $2::numeric >= $3::numeric WHEN 'max' THEN $2::numeric <= $3::numeric
      WHEN 'equal' THEN $2::numeric = $3::numeric END AS passed`, [criterion.comparison, reading.value, criterion.value])
    if (input.conclusion === 'positive' && passed !== true) return fail(409, 'invalid_request', 'Критерий ОТК не выполнен')
    checks.push({ criterion, measurementId: reading.measurementId, correctionId: reading.corrections.at(-1)?.correctionId ?? null,
      value: reading.value, passed })
  }
  return { ...stock, checks, snapshot, submissionEventId: submission.eventId, startAuthorizationId: batch.id }
}

export function registerProductionQuality(api: FastifyInstance, { withAccess, fail, command }: RouteAccess) {
  api.post<{ Params: { operationId: string }; Body: Decision }>('/operations/:operationId/production-quality', {
    schema: { params: { type: 'object', required: ['operationId'], properties: { operationId: uuid } },
      body: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } },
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
        const evidence = await inspectOutput(tx, actor, operationId, input, fail)
        const eventId = randomUUID()
        const receipt = { eventId, operationId, ...input, authorId, deviceId, positionId: evidence.positionId,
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
