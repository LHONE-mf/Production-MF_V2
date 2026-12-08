import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { audit, hashSecret } from '../db.js'
import { publishedCard } from '../documents/tech-cards.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

type Target = { orderId: string; versionId: string; operationId: string; workshopId: string; workshopCode: string }
type Package = { positionId: string; lotId: string; handlingUnitId: string; packageCode: string; quantity: string; unit: string }

export async function warehouseDispatchTarget(tx: PoolClient, org: string, operationId: string, fail: RouteAccess['fail']) {
  const { rows: [target] } = await tx.query<Target & { current: boolean; cardVersionId: string | null }>(`
    SELECT r.order_id AS "orderId", r.order_version_id AS "versionId", r.operation_id AS "operationId",
      o.workshop_id AS "workshopId", w.code AS "workshopCode", v.tech_card_version_id AS "cardVersionId",
      (p.status='approved' AND p.current_version_id=r.order_version_id AND p.approved_version_id=r.order_version_id) AS current
    FROM material_requests r
    JOIN operations o ON (o.org_id,o.order_id,o.order_version_id,o.id)=(r.org_id,r.order_id,r.order_version_id,r.operation_id)
    JOIN production_orders p ON (p.org_id,p.id)=(r.org_id,r.order_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(r.org_id,r.order_id,r.order_version_id)
    JOIN workshops w ON (w.org_id,w.id)=(o.org_id,o.workshop_id)
    WHERE (r.org_id,r.operation_id)=($1,$2)`, [org, operationId])
  if (!target) return fail(404, 'not_found', 'Запрос материалов не найден')
  if (!target.current) return fail(409, 'version_stale', 'Запрос относится к прежней версии ПЗ')
  if (target.cardVersionId && !await publishedCard(tx, org, undefined, target.cardVersionId)) {
    const continuation = await tx.query(`
      SELECT 1 FROM tech_card_version_decisions c
      JOIN order_decisions d ON d.org_id=c.org_id
      WHERE (c.org_id,c.version_id,c.status,c.severity)=($1,$2,'withdrawn','noncritical')
        AND (d.order_id,d.version_id,d.action)=($3,$4,'continue_after_withdrawal')`,
    [org, target.cardVersionId, target.orderId, target.versionId])
    if (!continuation.rowCount) return fail(409, 'version_stale', 'Версия техкарты не утверждена или отозвана')
  }
  return target
}

export async function dispatchWarehousePackages(
  tx: PoolClient, actor: AuthorizedActor, target: Target, selected: Package[], at: Date, fail: RouteAccess['fail'],
) {
  const org = actor.org_id
  const transfers = []
  for (const packageRow of selected) {
    const { positionId, lotId, handlingUnitId, packageCode, quantity, unit } = packageRow
    const remaining = await tx.query(`
      UPDATE stock_positions SET physical_quantity=0 WHERE (org_id,id,physical_quantity)=($1,$2,$3)`,
    [org, positionId, quantity])
    if (!remaining.rowCount) return fail(409, 'insufficient_quantity', 'Выбранные упаковки больше недоступны')
    const transferId = randomUUID()
    const eventId = randomUUID()
    const original = JSON.stringify({
      type: 'warehouse_dispatch', eventId, physicalActionId: transferId, at: at.toISOString(),
      authorId: actor.employee_id, payload: {
        transferId, operationId: target.operationId, orderId: target.orderId, versionId: target.versionId,
        sourcePositionId: positionId, destinationWorkshopId: target.workshopId, lotId, handlingUnitId, quantity, unit,
      },
    })
    const hash = hashSecret(original)
    await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
      VALUES ($1,$2,$3,'warehouse_dispatch',$4,$5,$6)`, [org, eventId, actor.employee_id, original, hash, actor.access_revision])
    await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
    await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
      [org, transferId, eventId, hash])
    await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,dispatched_at)
      VALUES ($1,$2,$3,$4,'warehouse_dispatch',-$5::numeric,$6)`, [org, randomUUID(), positionId, transferId, quantity, at])
    await tx.query(`INSERT INTO transfers (org_id,id,operation_id,source_position_id,destination_workshop_id,sent_quantity,dispatched_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [org, transferId, target.operationId, positionId, target.workshopId, quantity, at])
    transfers.push({ transferId, handlingUnitId, packageCode, lotId, quantity, unit })
  }
  await audit(tx, org, 'warehouse_dispatch', { actor: actor.employee_id,
    detail: { operationId: target.operationId, transferIds: transfers.map(row => row.transferId) } })
  return { operationId: target.operationId, destinationWorkshopId: target.workshopId,
    destinationWorkshopCode: target.workshopCode, dispatchedAt: at.toISOString(), transfers }
}
