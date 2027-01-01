import { adjustAccounting, releaseDispute, reviewConflict } from './investigation.js'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { assignedOperator } from '../orders/operation-assignments.js'
import { reservedMixingInputs } from '../inventory.js'
import type { ReserveEvent, LateConsumption } from './sync-event.js'
import { remainingBases } from '../orders/mixing/mixing-consumption.js'
import { requireWorkshop } from '../orders/workshop-queue.js'

export async function reconciliationPosition(tx: PoolClient, actor: AuthorizedActor, reservation: string, fail: RouteAccess['fail']) {
  const { rows: [line] } = await tx.query<{
    position_id: string; workshop_id: string; operation_id: string; id: string; order_version_id: string
  }>(`
    SELECT r.position_id, o.workshop_id, a.operation_id, a.id, a.order_version_id FROM reservations r
    JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
    WHERE (r.org_id,r.id)=($1,$2) AND a.used_at IS NOT NULL`, [actor.org_id, reservation])
  if (!line) return fail(404, 'not_found', 'Резерв не найден')
  await requireWorkshop(tx, actor, line.workshop_id, fail)
  if (actor.role === 'operator' && !await assignedOperator(tx, actor, line.operation_id)) {
    return fail(403, 'permission_denied', 'Требуется назначение оператора на участке')
  }
  return line
}

// Runs under the organization write lock, in the same transaction as receipt.
// Only a separate chief confirmation can post an adjustment.
export async function reconcile(tx: PoolClient, actor: AuthorizedActor, event: ReserveEvent,
  line: Awaited<ReturnType<typeof reconciliationPosition>>, fail: RouteAccess['fail'], uncertainTime: boolean) {
  const { org_id: org } = actor
  if (event.type === 'reserve_released') return releaseDispute(tx, actor, event, fail)
  if (event.type === 'accounting_adjusted') return adjustAccounting(tx, actor, event, fail)
  if (event.type === 'conflict_reviewed') return reviewConflict(tx, actor, event, fail)
  if (event.type === 'material_consumed') return recordLateConsumption(tx, actor, event, line, fail, uncertainTime)
  const { payload, eventId, dependencies: [basis] } = event
  const { reservationId, stage, physicalQuantity, reservedRemaining, actualRemaining, unit, reason } = payload
  const stale = () => fail(409, 'version_stale', 'Проверьте основание сверки, остаток и резерв')
  if (!reason.trim() || eventId.toLowerCase() === basis.toLowerCase()) {
    return fail(400, 'invalid_request', 'Укажите основание и причину сверки')
  }
  if (line.id !== event.startAuthorizationId || line.order_version_id !== event.versionId) return stale()
  const { rows: [source] } = await tx.query(`
    SELECT e.kind,e.original,e.original_hash,e.device_id,e.author_id
    FROM server_events e JOIN event_processing ep USING(event_id)
    JOIN reservations r ON r.org_id=e.org_id AND r.id=$3
    JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
    JOIN lots l ON (l.org_id,l.id)=(p.org_id,p.lot_id)
    JOIN items i ON (i.org_id,i.id)=(l.org_id,l.item_id)
    WHERE (e.org_id,e.event_id)=($1,$2) AND ep.status='applied'
      AND r.remaining=$4::numeric AND r.remaining>0 AND p.physical_quantity=$5::numeric
      AND p.physical_quantity<>$6::numeric AND i.unit=$7
      AND $8::timestamptz BETWEEN e.received_at AND clock_timestamp()
      AND NOT EXISTS (SELECT FROM server_events s WHERE s.org_id=e.org_id
        AND s.kind='reserve_reconciled' AND s.dependency_id=e.event_id AND s.event_id<>$9)`,
  [org, basis, reservationId, reservedRemaining, physicalQuantity, actualRemaining, unit, event.occurredAt, eventId])
  if (!source) return stale()
  const prior = JSON.parse(source.original)
  const coverage = await remainingBases(tx, org, line.operation_id, event.versionId, fail)
  const draw = stage === 'measured' ? basis : prior.dependencies?.[0]
  if (!coverage.sources.some(s => s.eventId === draw?.toLowerCase())) return stale()
  if (stage === 'measured') {
    if (source.kind !== 'material_consumed' || !hashSecret(source.original).equals(source.original_hash) ||
        prior.payload.positionId.toLowerCase() !== line.position_id || prior.payload.startAuthorizationId !== line.id ||
        prior.payload.reservationId.toLowerCase() !== reservationId || prior.eventId !== basis.toLowerCase() ||
        prior.authorId !== source.author_id || prior.deviceId !== source.device_id ||
        !(await tx.query(`SELECT FROM physical_actions a JOIN stock_movements m USING(org_id,action_id)
          WHERE (a.org_id,a.event_id,m.reservation_id)=($1,$2,$3) AND m.kind='consumption'
            AND m.id=$4 AND -m.quantity=$5::numeric+$6::numeric`,
        [org, basis, reservationId, prior.payload.movementId, prior.payload.quantity, prior.payload.lossObserved])).rowCount) return stale()
    await tx.query(`INSERT INTO quality_holds (org_id,id,position_id,reason)
      VALUES ($1,$2,$3,'reserve_dispute')`, [org, eventId, line.position_id])
  } else {
    if (source.kind !== 'reserve_reconciled' || !hashSecret(canonicalJson(prior)).equals(source.original_hash) ||
        prior.eventId.toLowerCase() !== basis.toLowerCase() || prior.payload.stage !== 'measured' ||
        prior.authorId !== source.author_id || prior.deviceId !== source.device_id ||
        prior.authorId === actor.employee_id || prior.versionId !== event.versionId || prior.startAuthorizationId !== line.id ||
        prior.payload.reservationId !== reservationId || prior.payload.actualRemaining !== actualRemaining ||
        prior.payload.physicalQuantity !== physicalQuantity || prior.payload.reservedRemaining !== reservedRemaining ||
        prior.payload.unit !== unit || !(await tx.query(`SELECT FROM quality_holds
          WHERE (org_id,id,position_id,reason)=($1,$2,$3,'reserve_dispute')`, [org, basis, line.position_id])).rowCount) return stale()
  }
  await tx.query("UPDATE event_processing SET status='applied', revision=revision+1 WHERE event_id=$1", [eventId])
  await audit(tx, org, 'reserve_reconciled', { actor: actor.employee_id, device: actor.device_id, reason,
    detail: { eventId, reservationId, basis, stage } })
}

// A phone can cite the applied draw, but cannot know the later measurement ID.
async function recordLateConsumption(tx: PoolClient, actor: AuthorizedActor, event: LateConsumption,
  line: Awaited<ReturnType<typeof reconciliationPosition>>, fail: RouteAccess['fail'], uncertainTime: boolean) {
  const { org_id: org } = actor
  const { payload, eventId, versionId, physicalActionId, dependencies: [draw] } = event
  const { operationId, reservationId, positionId, lotId, handlingUnitId, unit } = payload
  const stale = () => fail(409, 'version_stale', 'Проверьте основание расхода, упаковку и остаток резерва')
  if (line.id !== event.startAuthorizationId || line.order_version_id !== versionId ||
      line.operation_id !== operationId || line.position_id !== positionId) return stale()
  const sources = await reservedMixingInputs(tx, org, operationId, versionId)
  const source = sources.find(row => row.reservationId === reservationId)
  if (!source || source.lotId !== lotId || source.handlingUnitId !== handlingUnitId || source.unit !== unit) return stale()

  const { rows: [measurement] } = await tx.query(`
    SELECT e.event_id,e.original,e.original_hash,closed.release_id FROM server_events e
    JOIN event_processing ep USING(event_id)
    JOIN quality_holds h ON (h.org_id,h.id)=(e.org_id,e.event_id)
    JOIN server_events d ON (d.org_id,d.event_id)=(e.org_id,e.dependency_id)
    LEFT JOIN LATERAL (
      SELECT x.event_id AS release_id FROM server_events x JOIN event_processing xp USING(event_id)
      JOIN server_events k ON (k.org_id,k.event_id::text)=(x.org_id,x.original::jsonb#>>'{payload,reconciliationEventId}')
      WHERE x.org_id=e.org_id AND x.kind='reserve_released' AND xp.status='applied' AND k.dependency_id=e.event_id
    ) closed ON true
    WHERE (e.org_id,e.dependency_id,h.position_id)=($1,$2,$3)
      AND h.reason='reserve_dispute' AND e.kind='reserve_reconciled' AND ep.status='applied'
      AND $4::timestamptz BETWEEN d.received_at AND (e.original::jsonb->>'occurredAt')::timestamptz
      AND $5::numeric>0 AND $5::numeric<=$6::numeric
      AND (e.original::jsonb#>>'{payload,reservedRemaining}')::numeric=$6::numeric
      AND (e.original::jsonb#>>'{payload,physicalQuantity}')::numeric=$5::numeric+$8::numeric
      -- A new signed expense may contradict the posted reconciliation. Keep it as evidence only.
      AND (closed.release_id IS NOT NULL OR ($6::numeric=$7::numeric AND $5::numeric+$8::numeric=$9::numeric) OR EXISTS (
        SELECT FROM stock_movements m JOIN physical_actions a USING(org_id,action_id)
        JOIN server_events j ON (j.org_id,j.event_id)=(a.org_id,a.event_id)
        JOIN event_processing p ON p.event_id=j.event_id
        WHERE (m.org_id,m.position_id,m.reservation_id)=($1,$3,$10)
          AND m.kind='accounting_adjusted' AND j.kind=m.kind AND p.status='applied'
          AND j.original::jsonb#>>'{payload,spec,measurementId}'=e.event_id::text
          AND (j.original::jsonb#>>'{payload,spec,reserveAfter}')::numeric=$7::numeric
          AND (j.original::jsonb#>>'{payload,spec,physicalAfter}')::numeric=$9::numeric))`,
  [org, draw, positionId, event.occurredAt, payload.quantity, payload.expectedReservedRemaining,
    source.reservedRemaining, payload.remainingObserved, source.physicalQuantity, reservationId])
  if (!measurement) return stale()
  const prior = JSON.parse(measurement.original)
  if (!hashSecret(canonicalJson(prior)).equals(measurement.original_hash) || prior.payload.stage !== 'measured' ||
      prior.payload.reservationId !== reservationId || prior.startAuthorizationId !== line.id ||
      prior.versionId !== versionId || prior.payload.unit !== unit) return stale()

  await tx.query(`UPDATE event_processing SET status='conflict', revision=revision+1,
    reason_code=$2, conflict_id=event_id WHERE event_id=$1`, [eventId, uncertainTime ? 'invalid_offline_proof' : 'version_stale'])
  await audit(tx, org, 'material_consumed_conflict', { actor: actor.employee_id, device: actor.device_id,
    detail: { eventId, physicalActionId, reservationId, measurementId: measurement.event_id, priorReleaseId: measurement.release_id } })
}

// Discover existing documents without sharing the device's permit or exposing another operator's queue.
export async function reconciliationInbox(tx: PoolClient, actor: AuthorizedActor, fail: RouteAccess['fail']) {
  const { org_id: org, role, device_id: device } = actor
  if (role === 'chief' && !device) {
    const { rows } = await tx.query(`
      SELECT m.original, m.original_hash, k.event_id AS ack, o.stage, a.operation_id AS operation,
        po.number::text AS "orderNumber", hu.code AS "packageCode", lot.number AS "lotNumber",
        d.event_id AS draw, d.original AS debit, d.original_hash AS digest
      FROM server_events m JOIN event_processing p USING(event_id)
      JOIN start_authorizations a ON a.org_id=m.org_id AND a.id::text=m.original::jsonb->>'startAuthorizationId'
      JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
      JOIN production_orders po ON (po.org_id,po.id)=(a.org_id,a.order_id)
      JOIN server_events d ON (d.org_id,d.event_id)=(m.org_id,m.dependency_id) AND d.kind='material_consumed'
      JOIN stock_positions pos ON pos.org_id=d.org_id AND pos.id::text=lower(d.original::jsonb#>>'{payload,positionId}')
      JOIN handling_units hu ON (hu.org_id,hu.lot_id,hu.id)=(pos.org_id,pos.lot_id,pos.handling_unit_id)
      JOIN lots lot ON (lot.org_id,lot.id)=(hu.org_id,hu.lot_id)
      LEFT JOIN server_events k ON k.org_id=m.org_id AND k.kind=m.kind AND k.dependency_id=m.event_id
      WHERE m.org_id=$1 AND m.kind='reserve_reconciled' AND p.status='applied'
        AND m.original::jsonb#>>'{payload,stage}'='measured' ORDER BY m.received_at DESC`, [org])
    return { authorId: actor.employee_id, records: rows.map(row => {
      const original = JSON.parse(row.original)
      const { eventId, versionId, startAuthorizationId, authorId, occurredAt, payload } = original
      if (!hashSecret(canonicalJson(original)).equals(row.original_hash) || !hashSecret(row.debit).equals(row.digest)) {
        return fail(409, 'version_stale', 'Проверьте оригинал сверки')
      }
      return { eventId, versionId, startAuthorizationId, authorId, occurredAt, payload,
        ack: row.ack, stage: row.stage, operation: row.operation, orderNumber: row.orderNumber,
        packageCode: row.packageCode, lotNumber: row.lotNumber, draw: row.draw, quantity: JSON.parse(row.debit).payload.quantity }
    }) }
  }
  if (!device || (role !== 'operator' && role !== 'supervisor')) {
    return fail(403, 'permission_denied', 'Требуется личный доступ к сверке')
  }
  const { rows } = await tx.query(`
    SELECT DISTINCT o.id, o.stage, a.order_version_id AS version
    FROM operations o JOIN employee_workshops w USING(org_id,workshop_id)
    JOIN start_authorizations a ON (a.org_id,a.operation_id)=(o.org_id,o.id)
    JOIN reservations r ON (r.org_id,r.authorization_id)=(a.org_id,a.id)
    JOIN stock_movements s ON (s.org_id,s.reservation_id)=(r.org_id,r.id)
    WHERE o.org_id=$1 AND w.employee_id=$2 AND a.used_at IS NOT NULL AND r.remaining>0 AND s.kind='consumption'
      AND NOT EXISTS (SELECT FROM closed_operations c WHERE (c.org_id,c.operation_id)=(o.org_id,o.id))
      AND NOT EXISTS (SELECT FROM server_events e WHERE e.org_id=o.org_id AND e.kind='mixing_submitted'
        AND e.original::jsonb->>'startAuthorizationId'=a.id::text)`, [org, actor.employee_id])
  const records = []
  for (const { id, stage, version } of rows) {
    if (role === 'operator' && !await assignedOperator(tx, actor, id)) continue
    const coverage = await remainingBases(tx, org, id, version, fail)
    for (const source of await reservedMixingInputs(tx, org, id, version)) {
      const draw = coverage.sources.find(s => s.handlingUnitId === source.handlingUnitId)
      if (!draw || !source.eligible || coverage.adjusted) continue
      records.push({ ...source, stage, operationId: id, versionId: version,
        startAuthorizationId: coverage.startAuthorizationId, draw: draw.eventId })
    }
  }
  return { authorId: actor.employee_id, records }
}
