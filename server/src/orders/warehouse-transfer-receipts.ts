import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { hashSecret } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

export type ReceiptAmounts = { quantity: string; damagedQuantity: string; damageDescription?: string }
export type TransferReceiptInput = { transferId: string; operationId: string; locationId: string } & Partial<ReceiptAmounts>

// Free-text packaging. Unknown kinds and units (including rolls) stay whole.
const divisible = `lower(hu.kind) IN ('box','пакет','коробка','канистра','мешок','package')
  AND lower(i.unit) IN ('г','g','кг','kg','л','l','мл','ml','шт','шт.')`

export function receiptFields(event: TransferReceiptEvent) {
  const { transferId, operationId, locationId, quantity, damagedQuantity, damageDescription } = event.payload
  return Buffer.from([event.type, event.eventId, event.authorId, event.deviceId, event.dependencies[0],
    transferId, operationId, locationId, quantity, damagedQuantity, damageDescription ?? ''].join('\0'))
}

export type TransferReceiptEvent = {
  type: 'warehouse_transfer_receipt'; eventId: string; authorId: string; occurredAt: string;
  dependencies: [string]; payload: TransferReceiptInput; deviceId: string; approvalEpoch: string; deviceSignature?: string
}

export function mayReceiveTransfer(role: string) {
  return role === 'operator' || role === 'supervisor'
}

export async function canReceiveAt(
  tx: PoolClient, org: string, author: string, { operationId, locationId }: TransferReceiptInput,
) {
  return Boolean((await tx.query(`
    SELECT 1 FROM material_requests r
    JOIN operations o ON (o.org_id,o.id)=(r.org_id,r.operation_id)
    JOIN locations l ON (l.org_id,l.workshop_id)=(o.org_id,o.workshop_id)
    JOIN employee_workshops ew ON (ew.org_id,ew.workshop_id)=(l.org_id,l.workshop_id)
    WHERE (r.org_id,r.operation_id,l.id,ew.employee_id)=($1,$2,$3,$4)`,
  [org, operationId, locationId, author])).rowCount)
}

export async function applyTransferReceipt(tx: PoolClient, org: string, event: TransferReceiptEvent, original: string) {
  const { eventId, authorId, occurredAt, payload } = event
  const { transferId, operationId, locationId } = payload
  const [dependency] = event.dependencies
  if (!await canReceiveAt(tx, org, authorId, payload)) return 'permission_denied'

  const { rows: [dispatch] } = await tx.query<{ kind: string; status: string }>(`
    SELECT e.kind,p.status FROM server_events e JOIN event_processing p USING (event_id)
    WHERE (e.org_id,e.event_id)=($1,$2)`, [org, dependency])
  if (!dispatch || dispatch.status === 'received' || dispatch.status === 'waiting_dependency') return 'dependency_missing'
  if (dispatch.kind !== 'warehouse_dispatch' || dispatch.status !== 'applied') return 'transfer_mismatch'

  const { rows: [sent] } = await tx.query<{ source: string; lot: string; unit: string; quantity: string; received: boolean; valid: boolean }>(`
    SELECT t.source_position_id AS source,p.lot_id AS lot,p.handling_unit_id AS unit,
      COALESCE($6::numeric,t.sent_quantity)::text AS quantity,r.transfer_id IS NOT NULL AS received,
      $6::numeric IS NULL OR ($6::numeric<=t.sent_quantity AND $7::numeric<=$6::numeric
        AND ((${divisible}) OR ($6=t.sent_quantity AND $7 IN (0,$6)))
        AND (lower(i.unit) NOT IN ('шт','шт.') OR (trunc($6::numeric)=$6 AND trunc($7::numeric)=$7))) AS valid
    FROM transfers t JOIN physical_actions a ON (a.org_id,a.action_id)=(t.org_id,t.id)
    JOIN stock_positions p ON (p.org_id,p.id)=(t.org_id,t.source_position_id)
    JOIN handling_units hu ON (hu.org_id,hu.id)=(p.org_id,p.handling_unit_id)
    JOIN lots lot ON (lot.org_id,lot.id)=(p.org_id,p.lot_id)
    JOIN items i ON (i.org_id,i.id)=(lot.org_id,lot.item_id)
    JOIN locations l ON (l.org_id,l.workshop_id)=(t.org_id,t.destination_workshop_id)
    LEFT JOIN warehouse_transfer_receipts r ON (r.org_id,r.transfer_id)=(t.org_id,t.id)
    WHERE (t.org_id,t.id,t.operation_id,l.id,a.event_id)=($1,$2,$3,$4,$5)`,
  [org, transferId, operationId, locationId, dependency, payload.quantity, payload.damagedQuantity])
  if (!sent) return 'transfer_mismatch'
  if (!sent.valid) return 'receipt_quantity_mismatch'
  if (sent.received) return 'transfer_already_received'
  if ((await tx.query('SELECT 1 FROM physical_actions WHERE (org_id,action_id)=($1,$2)', [org, eventId])).rowCount) {
    return 'physical_action_mismatch'
  }

  const { rows: [position] } = await tx.query<{ id: string }>(`
    INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
    VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (org_id,handling_unit_id,location_id)
    DO UPDATE SET physical_quantity=stock_positions.physical_quantity+EXCLUDED.physical_quantity
    RETURNING id`, [org, randomUUID(), sent.lot, sent.unit, locationId, sent.quantity])
  // The same lot and package retain any quality restrictions added while in transit.
  await tx.query(`
    INSERT INTO quality_holds (org_id,position_id,incoming_case_id,reason)
    SELECT org_id,$3,incoming_case_id,reason FROM transferable_quality_holds WHERE (org_id,position_id)=($1,$2)
    ON CONFLICT DO NOTHING`, [org, sent.source, position.id])
  await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$2,$3)',
    [org, eventId, hashSecret(original)])
  await tx.query(`
    INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,arrived_at)
    VALUES ($1,$2,$3,$4,'warehouse_transfer_receipt',$5,$6)`, [org, randomUUID(), position.id, eventId, sent.quantity, occurredAt])
  await tx.query(`
    INSERT INTO warehouse_transfer_receipts (org_id,transfer_id,action_id,position_id)
    VALUES ($1,$2,$3,$4)`, [org, transferId, eventId, position.id])
}

export function registerWarehouseTransferReceipts(
  api: FastifyInstance, { withAccess, fail }: RouteAccess, warningSeconds?: string,
) {
  if (warningSeconds !== undefined && (!/^[1-9]\d*$/.test(warningSeconds) || !Number.isSafeInteger(Number(warningSeconds)))) {
    throw new Error('RECEIPT_WARNING_SECONDS must be a positive whole number of seconds')
  }
  api.get('/inventory/warehouse-transfers', request => withAccess(request, 'read', 'active', async (tx, actor: AuthorizedActor) => {
    if (!actor.device_id || !mayReceiveTransfer(actor.role)) return fail(403, 'permission_denied', 'Недостаточно полномочий')
    const scope = [actor.org_id, actor.employee_id]
    const { rows: transfers } = await tx.query(`
      SELECT t.id AS "transferId", a.event_id AS "dispatchEventId", t.operation_id AS "operationId",
        t.destination_workshop_id AS "workshopId", w.code AS "workshopCode", po.number::text AS "orderNumber",
        i.name AS "itemName", i.unit, hu.code AS "packageCode", lot.number AS "lotNumber",
        t.sent_quantity::text AS quantity, t.dispatched_at AS "dispatchedAt", m.arrived_at AS "receivedAt",
        e.author_id AS "receivedBy", l.code AS "receivedLocation", (${divisible}) AS divisible,
        m.quantity::text AS "receivedQuantity", (t.sent_quantity-m.quantity)::text AS "unresolvedQuantity",
        CASE WHEN r.action_id IS NOT NULL THEN COALESCE(e.original::jsonb#>>'{payload,damagedQuantity}','0') END AS "damagedQuantity",
        e.original::jsonb#>>'{payload,damageDescription}' AS "damageDescription", r.action_id AS "receiptId"
      FROM transfers t
      JOIN employee_workshops ew ON (ew.org_id,ew.workshop_id)=(t.org_id,t.destination_workshop_id)
      JOIN workshops w ON (w.org_id,w.id)=(t.org_id,t.destination_workshop_id)
      JOIN material_requests mr ON (mr.org_id,mr.operation_id)=(t.org_id,t.operation_id)
      JOIN production_orders po ON (po.org_id,po.id)=(mr.org_id,mr.order_id)
      JOIN physical_actions a ON (a.org_id,a.action_id)=(t.org_id,t.id)
      JOIN stock_positions p ON (p.org_id,p.id)=(t.org_id,t.source_position_id)
      JOIN handling_units hu ON (hu.org_id,hu.id)=(p.org_id,p.handling_unit_id)
      JOIN lots lot ON (lot.org_id,lot.id)=(p.org_id,p.lot_id)
      JOIN items i ON (i.org_id,i.id)=(lot.org_id,lot.item_id)
      LEFT JOIN warehouse_transfer_receipts r ON (r.org_id,r.transfer_id)=(t.org_id,t.id)
      LEFT JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(r.org_id,r.action_id,r.position_id)
      LEFT JOIN server_events e ON (e.org_id,e.event_id)=(r.org_id,r.action_id)
      LEFT JOIN stock_positions placed ON (placed.org_id,placed.id)=(r.org_id,r.position_id)
      LEFT JOIN locations l ON (l.org_id,l.id)=(placed.org_id,placed.location_id)
      WHERE (t.org_id,ew.employee_id)=($1,$2)
      ORDER BY (r.transfer_id IS NOT NULL),t.dispatched_at DESC,t.id`, scope)
    const { rows: locations } = await tx.query(`
      SELECT l.id AS "locationId",l.workshop_id AS "workshopId",l.code
      FROM locations l JOIN employee_workshops ew USING (org_id,workshop_id)
      WHERE (l.org_id,ew.employee_id)=($1,$2) ORDER BY l.code,l.id`, scope)
    if (!warningSeconds || actor.role !== 'supervisor') return { receiverId: actor.employee_id, transfers, locations }

    // Before dispatch there is no transfer row. Resolve the receiving workshop from the
    // operation and location, as for canReceiveAt. Never expose another user's outbox.
    const { rows: overdueReceipts } = await tx.query(`
      SELECT w.code AS "workshopCode", count(*)::int AS "count"
      FROM event_processing p JOIN server_events e USING (event_id)
      JOIN operations o ON o.org_id=e.org_id AND o.id::text=e.original::jsonb#>>'{payload,operationId}'
      JOIN locations l ON (l.org_id,l.workshop_id)=(o.org_id,o.workshop_id)
        AND l.id::text=e.original::jsonb#>>'{payload,locationId}'
      JOIN workshops w ON (w.org_id,w.id)=(o.org_id,o.workshop_id)
      JOIN employee_workshops ew ON (ew.org_id,ew.workshop_id)=(w.org_id,w.id)
      WHERE (e.org_id,ew.employee_id)=($1,$2) AND e.kind='warehouse_transfer_receipt'
        AND p.status='waiting_dependency' AND p.reason_code='dependency_missing'
        AND extract(epoch FROM transaction_timestamp()-e.received_at) >= $3::numeric
      GROUP BY w.id,w.code ORDER BY w.code,w.id`, [...scope, warningSeconds])
    return { receiverId: actor.employee_id, transfers, locations, overdueReceipts }
  }))
}
