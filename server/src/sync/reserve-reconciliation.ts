import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import type { Reconciliation } from './sync-event.js'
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
  return line
}

// Runs under the organization write lock, in the same transaction as receipt.
// This slice documents a discrepancy. Neither step posts or releases stock.
export async function reconcile(tx: PoolClient, actor: AuthorizedActor, event: Reconciliation,
  line: Awaited<ReturnType<typeof reconciliationPosition>>, fail: RouteAccess['fail']) {
  const { org_id: org } = actor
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
