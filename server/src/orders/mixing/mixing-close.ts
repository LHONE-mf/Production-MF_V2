import { requireOpenMix } from './mixing-batch.js'
import { lateSubmissions } from './late-submission.js'
import { eligibleMixInputs } from '../../inventory.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../../db.js'
import { massInMilligrams } from '../../documents/order-planning.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { submissionDraws } from './mixing-consumption.js'
import { readBatch } from './mixing-measurements.js'

type Decision = {
  versionId: string; submissionEventId: string; decision: 'close'
  locationId: string; lotNumber: string; packageCode: string; packageKind: string
}
const uuid = { type: 'string', pattern: uuidPattern }
const label = { type: 'string', maxLength: 120, pattern: '^[^\\s\\u0000-\\u001f](?:[^\\u0000-\\u001f]*[^\\s\\u0000-\\u001f])?$' }
const properties = { versionId: uuid, submissionEventId: uuid, decision: { const: 'close' },
  locationId: uuid, lotNumber: label, packageCode: label, packageKind: label }

export function singleOutput(batch: Awaited<ReturnType<typeof readBatch>>['batch'], fail: RouteAccess['fail']) {
  const { effective: { requirements }, route } = batch
  const output = requirements?.mixOutputs?.[0]
  if (!requirements?.materials?.length || requirements.materials.some(row => typeof row.preparationRequired !== 'boolean')) {
    return fail(409, 'invalid_request', 'В ПЗ не определена необходимость подготовки сырья')
  }
  if (requirements.materials.some(row => row.preparationRequired)) {
    return fail(409, 'invalid_request', 'Закрытие с подготовкой сырья пока не поддерживается')
  }
  if (requirements.mixOutputs?.some(row => row.toleranceText !== undefined)) {
    return fail(409, 'invalid_request', 'Задан текстовый допуск. Закрытие по нему пока не поддерживается')
  }
  if (!output?.mixType?.trim() || requirements?.mixOutputs?.length !== 1 || typeof output.qcRequired !== 'boolean' ||
      route?.mixing !== true || route.mixingStage !== batch.stage ||
      route.batches?.length !== 1 || route.batches[0].count !== 1 || route.batches[0].mixType !== output.mixType) {
    return fail(409, 'invalid_request', 'Нужен однозначный выход одного вида замеса без заданного допуска')
  }
  return { requirements, output }
}

async function verifiedOutput(load: typeof readBatch, tx: PoolClient, actor: AuthorizedActor, operationId: string, input: Decision | null,
  fail: RouteAccess['fail']) {
  const { batch, journal, current, submission, coverage, snapshot } = await load(tx, actor, operationId, fail)
  if (!batch.closed) await requireOpenMix(tx, actor.org_id, operationId, fail)
  const { pending } = await lateSubmissions(tx, actor.org_id, operationId, batch)
  if (pending.length) {
    return fail(409, 'late_mixing_submission', pending.some(row => row.source.versionId === batch.effective.version)
      ? 'Конфликт передачи действующей версии блокирует закрытие замеса'
      : 'Конфликт передачи прежней версии блокирует закрытие замеса')
  }
  if (batch.closed && !input) return { closed: true as const }
  if (batch.closed || (input && (!current || submission.eventId !== input.submissionEventId.toLowerCase() ||
      batch.effective.version !== input.versionId.toLowerCase()))) {
    return fail(409, 'version_stale', 'Обновите журнал и проверьте последнюю передачу открытого замеса')
  }
  const { requirements, output } = singleOutput(batch, fail)
  const mass = journal.measurements.find(row => row.measurementId === journal.suspensionMassMeasurementId)
  if (!current) return fail(409, 'version_stale', submission
    ? 'Проверка устарела. Повторно передайте весь замес' : 'Нет передачи замеса на проверку')
  if (journal.missingMixingIndicators.length || !mass || typeof coverage === 'string' ||
      [...requirements.targets ?? [], ...requirements.criteria ?? []].some(row => !row.mixingIndicator)) {
    return fail(409, 'invalid_request', 'Не подтверждены обязательные записи ПЗ')
  }
  if (batch.transition && !await eligibleMixInputs(tx, actor.org_id, batch.id)) {
    return fail(409, 'quality_restricted', 'Проверьте качество сырья и обеспечение резервов')
  }
  await submissionDraws(tx, actor, operationId, fail, coverage, batch)
  const org = actor.org_id
  const { rows: destinations } = await tx.query<{ id: string; code: string; sku: string; name: string; unit: keyof typeof massInMilligrams; manufacturer: string; workshopId: string; orderId: string }>(`
    SELECT l.id, l.code, i.sku, i.name, i.unit, g.name AS manufacturer, o.workshop_id AS "workshopId", o.order_id AS "orderId"
    FROM operations o JOIN organizations g ON g.id=o.org_id
    JOIN locations l ON (l.org_id,l.workshop_id)=(o.org_id,o.workshop_id)
    JOIN items i ON i.org_id=o.org_id AND i.kind='intermediate'
    JOIN order_decisions d ON (d.org_id,d.order_id,d.version_id)=(o.org_id,o.order_id,$5)
    WHERE (o.org_id,o.id,i.id)=($1,$2,$4) AND ($3::uuid IS NULL OR l.id=$3)
      AND d.action IN ('approve','force_approve') ORDER BY l.code`,
  [org, operationId, input?.locationId, output.itemId, batch.effective.version])
  const destination = destinations[0]
  if (!destination || !Object.hasOwn(massInMilligrams, destination.unit)) {
    return fail(409, 'invalid_request', 'Проверьте утверждение ПЗ, единицу выхода и место на участке изготовления')
  }
  // Powers of ten only. Numeric division could round a long fractional observation.
  const scale = (unit: keyof typeof massInMilligrams) => String(massInMilligrams[unit]).length - 1
  const { rows: [weight] } = await tx.query(`
    SELECT trim_scale($1::numeric * $2::numeric)::text AS quantity WHERE $1::numeric > 0`,
  [mass.value, '1e' + (scale(mass.unit) - scale(destination.unit))])
  if (!weight) return fail(409, 'invalid_request', 'Нужна положительная масса суспензии')
  const { rows: inputs } = await tx.query<{ actionId: string; lotId: string; eventId: string }>(`
    SELECT a.action_id AS "actionId", p.lot_id AS "lotId", a.event_id AS "eventId"
    FROM physical_actions a JOIN stock_movements m USING (org_id,action_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    JOIN lots l ON (l.org_id,l.id)=(p.org_id,p.lot_id)
    JOIN items i ON (i.org_id,i.id)=(l.org_id,l.item_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
    WHERE a.org_id=$1 AND a.event_id=ANY($2::uuid[]) AND m.kind='consumption'
      AND lower(e.original::jsonb->>'physicalActionId')=a.action_id::text
      AND e.original::jsonb @> jsonb_build_object(
        'payload',jsonb_build_object('operationId',$4::text,'itemId',i.id,'unit',i.unit))
      AND e.original::jsonb->>'versionId'=ANY($3::text[])
      AND lower(e.original::jsonb#>>'{payload,reservationId}')=m.reservation_id::text
      AND lower(e.original::jsonb#>>'{payload,positionId}')=p.id::text
    ORDER BY a.event_id`,
  [org, coverage.drawEvents, [batch.startVersion, batch.effective.version], operationId])
  if (inputs.length !== coverage.drawEvents.length || inputs.some((row, i) => row.eventId !== coverage.drawEvents[i])) return fail(409, 'invalid_request', 'Проверьте партии расхода')
  const { unit, manufacturer, workshopId, orderId, name, sku } = destination
  if (!input) return { closed: false as const, versionId: batch.effective.version, submissionEventId: submission.eventId,
    itemId: output.itemId, mixType: output.mixType, qcRequired: output.qcRequired, name, sku, unit,
    quantity: weight.quantity, locations: destinations.map(({ id, code }) => ({ id, code })) }
  return { unit, manufacturer, workshopId, orderId, ...output, quantity: weight.quantity, inputs, snapshot, startAuthorizationId: batch.id,
    ...(batch.transition && { transition: batch.transition }),
    measurementId: mass.measurementId, chargedMg: coverage.chargedMg, confirmations: coverage.confirmations }
}

export function registerMixingClose(api: FastifyInstance, { withAccess, fail, command }: RouteAccess, load = readBatch) {
  api.get<{ Params: { operationId: string } }>('/operations/:operationId/close-review', {
    schema: { params: { type: 'object', required: ['operationId'], properties: { operationId: uuid } } },
  }, request => withAccess(request, 'read', 'active', async (tx, actor) => {
    if (actor.role !== 'chief' && actor.role !== 'supervisor') {
      return fail(403, 'permission_denied', 'Замес закрывает мастер участка или начальник')
    }
    const operationId = request.params.operationId.toLowerCase()
    const review = await verifiedOutput(load, tx, actor, operationId, null, fail)
    return { operationId, authorId: actor.employee_id, ...review }
  }))

  api.post<{ Params: { operationId: string }; Body: Decision }>('/operations/:operationId/close', {
    schema: { params: { type: 'object', required: ['operationId'], properties: { operationId: uuid } },
      body: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const input = request.body
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
      if (actor.role !== 'chief' && actor.role !== 'supervisor') {
        return fail(403, 'permission_denied', 'Замес закрывает мастер участка или начальник')
      }
      // Recheck workshop authority even for a lost-response retry.
      if (!(await tx.query(`SELECT 1 FROM operations o WHERE (org_id,id)=($1,$2) AND ($3 OR EXISTS (
        SELECT 1 FROM employee_workshops w WHERE (w.org_id,w.workshop_id,w.employee_id)=(o.org_id,o.workshop_id,$4)))`,
      [org, operationId, actor.role === 'chief', authorId])).rowCount) return fail(404, 'not_found', 'Операция не найдена')
      return command(tx, request, org, authorId + ':' + deviceId, 'operation_closed',
        [operationId, canonicalJson(input)], async () => {
          const output = await verifiedOutput(load, tx, actor, operationId, input, fail)
          if (output.closed !== undefined) throw new Error('Expected verified output')
          const { quantity, unit, manufacturer, itemId, qcRequired, inputs, startAuthorizationId } = output
          const [eventId, resultEventId, outputLotId, handlingUnitId, positionId, physicalActionId, movementId] =
            Array.from({ length: 7 }, randomUUID)
          const context = { authorId, deviceId, versionId: input.versionId.toLowerCase(), startAuthorizationId,
            submissionEventId: input.submissionEventId.toLowerCase(), requestId: request.headers['idempotency-key'] }
          const result = canonicalJson({ ...context, type: 'operation_result', eventId: resultEventId, physicalActionId,
            payload: { operationId, quantity, unit, outputLotId, consumptionActionIds: inputs.map(row => row.actionId),
              parameters: { ...output, receipt: input, handlingUnitId, positionId, movementId } } })
          const close = canonicalJson({ ...context, type: 'operation_closed', eventId, resultEventId,
            decision: input.decision, payload: { operationId } })
          for (const [id, kind, original] of [[resultEventId, 'operation_result', result], [eventId, 'operation_closed', close]]) {
            await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [org, id, authorId, deviceId, kind, original, hashSecret(original), actor.access_revision])
            await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [id])
            await audit(tx, org, kind, { actor: authorId, device: deviceId, detail: { operationId, eventId: id, outputLotId } })
          }
          const lot = await tx.query(`INSERT INTO lots (org_id,id,item_id,number,manufacturer,input_check_required,created_event_id)
            VALUES ($1,$2,$3,$4,$5,false,$6) ON CONFLICT DO NOTHING`, [org, outputLotId, itemId, input.lotNumber, manufacturer, resultEventId])
          const pack = lot.rowCount && await tx.query(`INSERT INTO handling_units (org_id,id,lot_id,code,kind)
            VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [org, handlingUnitId, outputLotId, input.packageCode, input.packageKind])
          if (!pack || !pack.rowCount) return fail(409, 'invalid_request', 'Номер партии или код упаковки уже используется')
          await tx.query(`INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)`,
            [org, physicalActionId, resultEventId, hashSecret(result)])
          await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
            VALUES ($1,$2,$3,$4,$5,$6)`, [org, positionId, outputLotId, handlingUnitId, input.locationId, quantity])
          if (qcRequired) await tx.query(`INSERT INTO quality_holds (org_id,position_id,reason)
            VALUES ($1,$2,'production_pending')`, [org, positionId])
          await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,arrived_at)
            VALUES ($1,$2,$3,$4,'output',$5,clock_timestamp())`, [org, movementId, positionId, physicalActionId, quantity])
          return { status: 201, body: { ...context, operationId, eventId, resultEventId, outputLotId, positionId,
            handlingUnitId, physicalActionId, movementId, itemId, quantity, unit, qcRequired } }
        })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}
