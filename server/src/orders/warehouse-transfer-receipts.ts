import { damageTarget, receivedStock } from '../inventory.js'
import { randomUUID, verify } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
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
  api: FastifyInstance, { withAccess, command, fail }: RouteAccess, warningSeconds?: string,
) {
  if (warningSeconds !== undefined && (!/^[1-9]\d*$/.test(warningSeconds) || !Number.isSafeInteger(Number(warningSeconds)))) {
    throw new Error('RECEIPT_WARNING_SECONDS must be a positive whole number of seconds')
  }
  registerDamage(api, { withAccess, command, fail })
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
        e.original::jsonb#>>'{payload,damageDescription}' AS "damageDescription", r.action_id AS "receiptId", r.position_id AS "positionId", placed.location_id AS "locationId",
        placed.physical_quantity::text AS "physicalQuantity", COALESCE(placed.revision,'0') AS "damageRevision",
        COALESCE(placed.isolated,0)::text AS "isolatedQuantity", placed.reserved::text AS "reservedQuantity",
        placed.available::text AS "availableQuantity"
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
      LEFT JOIN (${receivedStock}) placed ON (placed.org_id,placed.id,placed.workshop_id,placed.lot_id,placed.handling_unit_id)
        =(r.org_id,r.position_id,t.destination_workshop_id,p.lot_id,p.handling_unit_id)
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

type Damage = { positionId: string; locationId: string; sourceId: string; quantity: string; reason: string }
type Observation = Damage & { lotId: string; handlingUnitId: string; unit: string; packageCode: string; damageRevision: string; deviceSignature: string }

function registerDamage(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
  const uuid = { type: 'string', pattern: uuidPattern }
  const fields = { positionId: uuid, locationId: uuid, sourceId: uuid,
    quantity: { type: 'string', maxLength: 36, pattern: '^([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)$' },
    reason: { type: 'string', maxLength: 400, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$' } }
  const scope = `p.org_id=$1 AND ($2 OR EXISTS (SELECT FROM employee_workshops ew
    WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(p.org_id,l.workshop_id,$3)))`
  const denied = () => fail(403, 'permission_denied', 'Недостаточно полномочий')
  const decision = (a: AuthorizedActor) => !a.device_id && ['qa', 'chief'].includes(a.role)
  api.get('/inventory/received-damage', request => withAccess(request, 'read', 'inventory', async (tx, actor) => {
    if (!decision(actor)) return denied()
    return (await tx.query(`SELECT d.hold_id AS "sourceId",p.id AS "positionId",l.id AS "locationId",
      l.code AS location,hu.code AS package,i.unit,d.quantity::text,d.reason,d.writeoff_id AS "writeoffId",
      e.author_id AS author,e.original::jsonb->>'occurredAt' AS "occurredAt",
      w.author_id AS approver,w.original::jsonb#>>'{payload,reason}' AS "writeoffReason",
      w.original::jsonb->>'occurredAt' AS "writtenAt"
      FROM received_damage d JOIN stock_positions p ON (p.org_id,p.id)=(d.org_id,d.position_id)
      JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
      JOIN handling_units hu ON (hu.org_id,hu.id)=(p.org_id,p.handling_unit_id)
      JOIN lots lot ON (lot.org_id,lot.id)=(p.org_id,p.lot_id)
      JOIN items i ON (i.org_id,i.id)=(lot.org_id,lot.item_id)
      JOIN server_events e ON (e.org_id,e.event_id)=(d.org_id,d.hold_id)
      LEFT JOIN server_events w ON (w.org_id,w.event_id)=(d.org_id,d.writeoff_id)
      WHERE ${scope} ORDER BY d.writeoff_id IS NOT NULL,e.event_id`,
    [actor.org_id, actor.role === 'chief', actor.employee_id])).rows
  }))

  api.get<{ Querystring: { packageCode: string } }>('/inventory/output-damage', {
    schema: { querystring: { type: 'object', additionalProperties: false, required: ['packageCode'],
      properties: { packageCode: { type: 'string', minLength: 1, maxLength: 120 } } } },
  }, request => withAccess(request, 'read', 'inventory', async (tx, actor) => {
    if (!actor.device_id || !actor.approval_epoch || !mayReceiveTransfer(actor.role)) return denied()
    return await damageTarget(tx, actor, request.query.packageCode) ?? fail(404, 'not_found', 'Нет свободного выпуска на участке')
  }))

  for (const path of ['received-damage', 'received-damage/writeoff', 'output-damage']) {
    const writeoff = path === 'received-damage/writeoff'
    const output = path === 'output-damage'
    const kind = writeoff ? 'quality_decided' : 'quality_hold_recorded'
    const label = { type: 'string', minLength: 1, maxLength: 120, pattern: '^[^\\u0000]+$' }
    const properties = writeoff ? fields : { ...fields,
      ...(output ? { lotId: uuid, handlingUnitId: uuid, packageCode: label, unit: label }
        : { damageRevision: { type: 'string', pattern: '^[0-9]{1,18}$' } }),
      deviceSignature: { type: 'string', maxLength: 256 } }
    api.post<{ Body: Observation }>('/inventory/' + path, {
      schema: { body: { type: 'object', additionalProperties: false, properties, required: Object.keys(properties) } },
    }, async (request, reply) => {
      const result = await withAccess(request, 'write', 'inventory', async (tx, actor) => {
        const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
        if (writeoff ? !decision(actor) : !deviceId || !actor.approval_epoch || !mayReceiveTransfer(actor.role)) return denied()
        const { positionId, locationId, sourceId, quantity, reason, damageRevision, deviceSignature } = request.body
        const eventId = String(request.headers['idempotency-key']).toLowerCase()
        if (!new RegExp(uuidPattern).test(eventId)) return fail(400, 'invalid_request', 'Требуется Idempotency-Key (UUID)')
        const { lotId, handlingUnitId, packageCode, unit } = request.body
        const input = [positionId, locationId, sourceId, quantity, reason]
        if (!writeoff) {
          if (output) input.push(lotId, handlingUnitId, packageCode, unit)
          else input.push(damageRevision)
          const { rows: [device] } = await tx.query('SELECT public_key FROM devices WHERE org_id=$1 AND id=$2', [org, deviceId])
          const signed = Buffer.from([kind, eventId, authorId, deviceId, ...input].join('\0'))
          const proof = Buffer.from(deviceSignature, 'base64')
          if (proof.toString('base64') !== deviceSignature ||
            !verify('sha256', signed, { key: device.public_key, type: 'spki', format: 'der' }, proof)) return denied()
        }
        const { rows: [stock] } = await tx.query(`SELECT p.lot_id, p.physical_quantity=$6::numeric AS whole,
          (${divisible}) AS divisible,
          (lower(i.unit) NOT IN ('шт','шт.') OR trunc($6::numeric)=$6) AND p.physical_quantity >= COALESCE((SELECT sum(remaining) FROM reservations WHERE (org_id,position_id)=(p.org_id,p.id)),0)
            + d.isolated + CASE WHEN $7 THEN 0 ELSE $6::numeric END AS enough,d.revision
          FROM stock_positions p JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
          JOIN handling_units hu ON (hu.org_id,hu.id)=(p.org_id,p.handling_unit_id)
          JOIN lots lot ON (lot.org_id,lot.id)=(p.org_id,p.lot_id)
          JOIN items i ON (i.org_id,i.id)=(lot.org_id,lot.item_id)
          CROSS JOIN LATERAL (SELECT count(*)::text AS revision,COALESCE(sum(quantity) FILTER (WHERE writeoff_id IS NULL),0) AS isolated
            FROM received_damage WHERE (org_id,position_id)=(p.org_id,p.id)) d
          WHERE ${scope} AND (p.id,l.id)=($4,$5) FOR UPDATE OF p`,
        [org, actor.role === 'chief', authorId, positionId, locationId, quantity, writeoff])
        if (!stock) return fail(404, 'not_found', 'Позиция не найдена')
        return command(tx, request, org, authorId, kind, [deviceId, ...input], async () => {
          if (output) {
            const target = await damageTarget(tx, actor, packageCode)
            if (!target || target.positionId !== positionId || target.locationId !== locationId || target.sourceId !== sourceId ||
                target.lotId !== lotId || target.handlingUnitId !== handlingUnitId || target.quantity !== quantity || target.unit !== unit) {
              return fail(409, 'stock_conflict', 'Сверьте выпуск, место и свободное количество')
            }
          } else {
            const source = writeoff
              ? await tx.query(`SELECT FROM received_damage WHERE (org_id,position_id,hold_id,quantity)=($1,$2,$3,$4)
                  AND writeoff_id IS NULL`, [org, positionId, sourceId, quantity])
              : await tx.query('SELECT FROM warehouse_transfer_receipts WHERE (org_id,position_id,action_id)=($1,$2,$3)',
                [org, positionId, sourceId])
            if (!source.rowCount || !stock.enough || (!stock.divisible && !stock.whole) ||
              (!writeoff && stock.revision !== damageRevision)) return fail(409, 'stock_conflict', 'Сверьте остаток и изоляцию')
          }
          const original = canonicalJson({ type: kind, eventId, authorId, occurredAt: new Date().toISOString(),
            dependencies: [sourceId], ...(writeoff ? { physicalActionId: eventId }
              : { deviceId, deviceSignature, approvalEpoch: actor.approval_epoch }),
            payload: { positionId, locationId, quantity, reason, lotId: stock.lot_id,
              ...(writeoff ? { kind: 'writeoff', holdId: sourceId } : output ? { handlingUnitId, packageCode, unit } : { damageRevision }) } })
          const hash = hashSecret(original)
          const inserted = await tx.query(`INSERT INTO server_events
            (org_id,event_id,author_id,device_id,dependency_id,original,original_hash,scope_revision,kind)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
          [org, eventId, authorId, deviceId, sourceId, original, hash, actor.access_revision, kind])
          if (!inserted.rowCount) return fail(409, 'idempotency_mismatch', 'Ключ уже использован')
          await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
          if (output) {
            await tx.query(`INSERT INTO quality_holds (org_id,id,position_id,reason) VALUES ($1,$2,$3,'output_damage')`,
              [org, eventId, positionId])
          }
          if (writeoff) {
            await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$2,$3)', [org, eventId, hash])
            await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity)
              VALUES ($1,$2,$3,$4,'writeoff',-$5::numeric)`, [org, randomUUID(), positionId, eventId, quantity])
            await tx.query('UPDATE stock_positions SET physical_quantity=physical_quantity-$3 WHERE (org_id,id)=($1,$2)',
              [org, positionId, quantity])
          }
          await audit(tx, org, kind, { actor: authorId, device: deviceId, detail: { eventId, sourceId, positionId } })
          return { status: 200, body: { eventId, processingStatus: 'applied' } }
        })
      })
      return reply.code(result.status).send(result.body)
    })
  }
}
