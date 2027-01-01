import { overlapsOpening, openingEvidence, verifiedOpeningPackage } from './documents/opening.js'
import { singleWarehouse, warehouseSites, placePackage } from './documents/placement.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from './db.js'
import type { AuthorizedActor, RouteAccess } from './identity/route-access.js'
import { recordIncomingCase } from './incoming-quality.js'
import { publishedCard } from './documents/tech-cards.js'

const uuid = { type: 'string', pattern: uuidPattern }
const warehouseDispatchCommand = 'warehouse_dispatch'
const warehouseDamage = 'warehouse_damage'
const text = (maxLength: number) => ({
  type: 'string', minLength: 1, maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$',
})
const object = (properties: object, required = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, properties, required })
const quantity = { type: 'string', maxLength: 36, pattern: '^([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)$' }
const dateTime = { type: 'string', format: 'date-time' }
const packaging = object({ handlingUnitId: uuid, code: text(120), kind: text(80), quantity })
const supplierCharacteristics = { type: 'array', maxItems: 40, items: object({
  name: text(120), unit: text(40), value: text(400),
}, ['name']) }
const inboundFields = {
  positionId: uuid, lotId: uuid, itemId: uuid, lotNumber: text(120), supplierLot: text(120),
  manufacturer: text(160), supplier: text(160), locationId: uuid, quantity,
  arrivedAt: dateTime, manufacturedOn: { type: 'string', format: 'date' },
  originalExpiresAt: dateTime, packaging: { type: 'array', items: packaging, minItems: 1, maxItems: 40 },
}
const requiredInbound = ['positionId', 'lotId', 'itemId', 'lotNumber', 'supplier', 'locationId', 'quantity', 'arrivedAt', 'packaging']
const uncertainty = { type: 'integer', minimum: 0, maximum: 30_000 }
export const inboundPayloadSchema = { oneOf: [
  object({ ...inboundFields, inputCheckRequired: { type: 'boolean' } }, [...requiredInbound, 'inputCheckRequired']),
  object({ ...inboundFields, anchorUncertaintyMillis: uncertainty, arrivalAtCapture: { type: 'boolean' }, supplierCharacteristics },
    [...requiredInbound, 'arrivalAtCapture', 'anchorUncertaintyMillis']),
] }
export const webInboundSchema = object({ ...inboundFields, supplierCharacteristics }, requiredInbound.filter(key => key !== 'arrivedAt'))

export type Inbound = {
  positionId: string; lotId: string; itemId: string; lotNumber: string; supplierLot?: string; manufacturer?: string;
  supplier: string; locationId: string; quantity: string; inputCheckRequired?: boolean; arrivedAt: string;
  arrivalAtCapture?: boolean; anchorUncertaintyMillis?: number;
  supplierCharacteristics?: { name: string; unit?: string; value?: string }[];
  manufacturedOn?: string; originalExpiresAt?: string;
  packaging: { handlingUnitId: string; code: string; kind: string; quantity: string }[];
}

export function signedInboundFields(payload: Inbound, version: number) {
  return [
    payload.positionId, payload.lotId, payload.itemId, payload.lotNumber, payload.supplierLot ?? '',
    payload.manufacturer ?? '', payload.supplier, payload.locationId, payload.quantity,
    version === 1 ? (payload.inputCheckRequired ? '1' : '0') : (payload.arrivalAtCapture ? '1' : '0'),
    payload.arrivedAt, payload.manufacturedOn ?? '', payload.originalExpiresAt ?? '', payload.packaging.length,
    ...payload.packaging.flatMap(unit => [unit.handlingUnitId, unit.code, unit.kind, unit.quantity]),
    ...(version === 2 ? [payload.anchorUncertaintyMillis!, payload.supplierCharacteristics?.length ?? 0,
      ...payload.supplierCharacteristics?.flatMap(row => [row.name, row.unit ?? '', row.value ?? '']) ?? []] : []),
  ]
}

const locationAccess = (org: string, chief: string, employee: string) => `l.org_id=${org} AND (${chief} OR EXISTS (
  SELECT 1 FROM employee_workshops ew WHERE ew.org_id=l.org_id AND ew.workshop_id=l.workshop_id AND ew.employee_id=${employee}
))`
const allowedLocation = locationAccess('$1', '$2::boolean', '$3')
const locationScope = (access: AuthorizedActor) => [access.org_id, access.role === 'chief', access.employee_id] as const

export async function applyInbound(
  tx: PoolClient, input: Inbound, org: string, author: string, eventId: string, actionId: string,
  arrivedAt?: Date | string, latestArrival?: Date | string,
): Promise<string | undefined> {
  const location = await tx.query(
    `SELECT 1 FROM locations l WHERE ${allowedLocation} AND l.id=$4`, [org, false, author, input.locationId],
  )
  if (!location.rowCount) return 'permission_denied'
  const item = await tx.query("SELECT 1 FROM items WHERE org_id=$1 AND id=$2 AND kind IN ('raw','material')", [org, input.itemId])
  if (!item.rowCount) return 'not_found'
  const fingerprint = hashSecret(canonicalJson(input))
  const prior = (await tx.query<{ input_hash: Buffer }>(
    'SELECT input_hash FROM physical_actions WHERE (org_id,action_id)=($1,$2)', [org, actionId],
  )).rows[0]
  if (prior) return prior.input_hash.equals(fingerprint) ? undefined : 'physical_action_mismatch'
  const packaged = input.packaging
  const totals = (await tx.query<{ valid: boolean }>(`
    SELECT SUM(value::numeric)=$2::numeric AS valid FROM unnest($1::text[]) x(value)`,
  [packaged.map(unit => unit.quantity), input.quantity])).rows[0]
  if (!totals.valid || (input.manufacturedOn && input.manufacturedOn > input.arrivedAt.slice(0, 10))) return 'invalid_quantity_or_date'

  const manufacturer = (input.manufacturer ?? input.supplier).trim()
  const number = (input.supplierLot ?? input.lotNumber).trim()
  if (await overlapsOpening(tx, org, arrivedAt, input.itemId, manufacturer, number, packaged)) return 'opening_overlap'
  const existing = (await tx.query<{ id: string; matches: boolean }>(`
    SELECT id, manufactured_on IS NOT DISTINCT FROM $5::date AND
               original_expires_at IS NOT DISTINCT FROM $6::timestamptz AS matches
    FROM lots WHERE (org_id,item_id,manufacturer,number)=($1,$2,$3,$4)`,
  [org, input.itemId, manufacturer, number, input.manufacturedOn ?? null, input.originalExpiresAt ?? null])).rows[0]
  if (existing && !existing.matches) return 'lot_conflict'
  const lotId = existing?.id ?? input.lotId

  await tx.query('SAVEPOINT inbound_projection')
  try {
    if (!existing) {
      await tx.query(`INSERT INTO lots
        (org_id,id,item_id,manufacturer,number,manufactured_on,original_expires_at,input_check_required,created_event_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [org, lotId, input.itemId, manufacturer, number, input.manufacturedOn ?? null, input.originalExpiresAt ?? null,
        false, eventId])
    }
    await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
      [org, actionId, eventId, fingerprint])
    for (const [index, unit] of packaged.entries()) {
      const position = index === 0 ? input.positionId : randomUUID()
      await placePackage(tx, org, lotId, input.locationId, position, unit)
      await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,supplier,arrived_at)
        VALUES ($1,$2,$3,$4,'inventory_inbound',$5,$6,$7)`,
      [org, randomUUID(), position, actionId, unit.quantity, input.supplier.trim(), input.arrivedAt])
    }
    await recordIncomingCase(tx, { org, itemId: input.itemId, lotId, actionId, author, arrivedAt, latestArrival })
    await tx.query('RELEASE SAVEPOINT inbound_projection')
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code !== '23505' && code !== '23503') throw error
    await tx.query('ROLLBACK TO SAVEPOINT inbound_projection')
    await tx.query('RELEASE SAVEPOINT inbound_projection')
    return 'inventory_conflict'
  }
}

type WarehouseOption = {
  positionId: string; lotId: string; itemId: string; handlingUnitId: string; packageCode: string;
  lotNumber: string; locationCode: string; quantity: string; unit: string;
}

const availableQuantity = `CASE WHEN q.state='eligible' THEN GREATEST(p.physical_quantity-isolated.quantity-reserved.quantity,0) ELSE 0 END`
const stockProjection = `
  FROM stock_positions p JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
  JOIN lots lot ON (lot.org_id,lot.id)=(p.org_id,p.lot_id)
  JOIN handling_units hu ON (hu.org_id,hu.lot_id,hu.id)=(p.org_id,p.lot_id,p.handling_unit_id)
  JOIN items i ON (i.org_id,i.id)=(lot.org_id,lot.item_id)
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(remaining),0) AS quantity FROM reservations r
    WHERE (r.org_id,r.position_id)=(p.org_id,p.id) AND r.remaining>0
  ) reserved
  CROSS JOIN LATERAL (
    SELECT count(*)::text AS revision, COALESCE(sum(quantity) FILTER (WHERE writeoff_id IS NULL),0) AS quantity FROM received_damage d
    WHERE (d.org_id,d.position_id)=(p.org_id,p.id)
  ) isolated
  LEFT JOIN LATERAL (
    SELECT reason FROM active_quality_holds h WHERE (h.org_id,h.position_id)=(p.org_id,p.id)
    ORDER BY CASE reason WHEN 'incoming_negative' THEN 1 WHEN 'incoming_time_review' THEN 2
      WHEN 'incoming_legacy_review' THEN 3 WHEN 'incoming_pending' THEN 4 ELSE 0 END, reason LIMIT 1
  ) h ON true
  CROSS JOIN LATERAL (SELECT CASE
    WHEN lot.original_expires_at <= statement_timestamp() THEN 'restricted'
    WHEN h.reason IN ('opening_unverified','production_pending','incoming_pending','incoming_time_review','incoming_legacy_review') THEN 'unknown'
    WHEN h.reason IS NOT NULL THEN 'restricted' ELSE 'eligible' END AS state,
    CASE WHEN lot.original_expires_at <= statement_timestamp() THEN 'expired' ELSE h.reason END AS reason) q`

// Only expose stock for the matched receipt in the receiving workshop.
export const receivedStock = `SELECT p.org_id,p.id,p.location_id,l.workshop_id,p.lot_id,p.handling_unit_id,
  p.physical_quantity, isolated.revision, isolated.quantity AS isolated, reserved.quantity AS reserved,
  ${availableQuantity} AS available ${stockProjection}`

// A catalog item or even a free inbound lot is not evidence of a closed production run.
const produced = (excludeOrder = 'NULL', whole = false) => `EXISTS (
  SELECT FROM server_events r
  JOIN event_processing rp ON rp.event_id=r.event_id AND rp.status='applied'
  JOIN physical_actions a ON (a.org_id,a.event_id,a.input_hash)=(r.org_id,r.event_id,r.original_hash)
  JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(a.org_id,a.action_id,p.id) AND m.kind='output'
  JOIN operations o ON o.org_id=r.org_id AND o.id::text=r.original::jsonb#>>'{payload,operationId}'
  JOIN closed_operations c ON (c.org_id,c.operation_id)=(o.org_id,o.id)
  LEFT JOIN operation_version_applications x ON (x.org_id,x.operation_id)=(o.org_id,o.id)
  JOIN server_events e ON e.org_id=c.org_id AND e.event_id=c.event_id
  JOIN event_processing ep ON ep.event_id=e.event_id AND ep.status='applied'
  WHERE (r.org_id,r.event_id)=(lot.org_id,lot.created_event_id) AND r.kind='operation_result'
    AND o.workshop_id=l.workshop_id AND i.kind='intermediate' AND o.order_id IS DISTINCT FROM ${excludeOrder}::uuid
    AND r.original_hash=sha256(convert_to(r.original,'UTF8')) AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
    AND e.original::jsonb @> jsonb_build_object('resultEventId',r.event_id,'decision','close','versionId',coalesce(x.version_id,o.order_version_id))
    AND (x.event_id IS NULL OR r.original::jsonb#>>'{payload,parameters,transition,eventId}'=x.event_id::text)
    AND lower(r.original::jsonb#>>'{payload,parameters,itemId}')=i.id::text
    AND r.original::jsonb @> jsonb_build_object('versionId',coalesce(x.version_id,o.order_version_id),'physicalActionId',a.action_id,
      'payload',jsonb_build_object('outputLotId',lot.id,'unit',i.unit,'quantity',m.quantity::text,
        'parameters',jsonb_build_object('positionId',p.id,'handlingUnitId',hu.id,'movementId',m.id)))
    ${whole ? `AND m.quantity=p.physical_quantity
      AND r.original::jsonb#>'{payload,parameters,qcRequired}'='true'::jsonb
      AND lower(r.original::jsonb#>>'{payload,parameters,receipt,locationId}')=l.id::text
      AND NOT EXISTS (SELECT FROM stock_movements other WHERE (other.org_id,other.position_id)=(p.org_id,p.id) AND other.id<>m.id)` : ''}
    AND (r.original::jsonb#>'{payload,parameters,qcRequired}'='false'::jsonb OR
      (r.original::jsonb#>'{payload,parameters,qcRequired}'='true'::jsonb AND EXISTS (
        SELECT FROM server_events d JOIN event_processing dp ON dp.event_id=d.event_id AND dp.status='applied'
        JOIN quality_holds hold ON (hold.org_id,hold.position_id)=(p.org_id,p.id) AND hold.reason='production_pending'
        WHERE d.org_id=r.org_id AND d.kind='production_quality_decided'
          AND d.original_hash=sha256(convert_to(d.original,'UTF8'))
          AND (d.original::jsonb->>'resultEventId')::uuid=r.event_id
          AND (d.original::jsonb->>'closeEventId')::uuid=e.event_id
          AND d.original::jsonb @> jsonb_build_object('positionId',p.id,'holdId',hold.id,'conclusion','positive'))))
)`

// Scan an exact package in the employee's workshop. Recheck the same facts under the organization lock.
export async function damageTarget(tx: PoolClient, actor: AuthorizedActor, code: string) {
  const { rows } = await tx.query(`
    SELECT p.id AS "positionId",l.id AS "locationId",l.code AS location,lot.created_event_id AS "sourceId",
      lot.id AS "lotId",lot.number AS "lotNumber",hu.id AS "handlingUnitId",hu.code AS "packageCode",
      p.physical_quantity::text AS quantity,i.unit,w.id AS "workshopId",w.code AS workshop
    ${stockProjection}
    JOIN workshops w ON (w.org_id,w.id)=(l.org_id,l.workshop_id)
    JOIN employee_workshops ew ON (ew.org_id,ew.workshop_id)=(w.org_id,w.id)
    WHERE p.org_id=$1 AND ew.employee_id=$2 AND hu.code=$3
      AND p.physical_quantity>0 AND (${availableQuantity})=p.physical_quantity AND ${produced('NULL', true)}`,
  [actor.org_id, actor.employee_id, code])
  return rows.length === 1 ? rows[0] : undefined
}

export async function suspensionChoices(tx: PoolClient, org: string, item: string, quantity: string, orderId?: string) {
  const { rows } = await tx.query<{
    positionId: string; lotNumber: string; packageCode: string; locationCode: string; workshopCode: string;
    name: string; quantity: string; unit: string; availableQuantity: string;
  }>(`SELECT p.id AS "positionId",lot.number AS "lotNumber",hu.code AS "packageCode",l.code AS "locationCode",
      w.code AS "workshopCode",i.name,$3::numeric::text AS quantity,i.unit,(${availableQuantity})::text AS "availableQuantity"
    ${stockProjection}
    JOIN workshops w ON (w.org_id,w.id)=(l.org_id,l.workshop_id)
    WHERE i.org_id=$1 AND i.id=$2 AND (${availableQuantity}) >= $3 AND ${produced('$4')}
    ORDER BY lot.number,hu.code,p.id`, [org, item, quantity, orderId ?? null])
  return rows
}

const matchesSource = `CASE WHEN i.kind='intermediate' THEN p.id=d."positionId" AND ${produced()}
  ELSE d."positionId" IS NULL END`

export async function criticalMaterialReservation(
  tx: PoolClient, org: string, workshop: string, materials: { itemId: string; quantity: string; unit: string }[],
  authorizationId?: string,
) {
  const { rows: [result] } = await tx.query<{
    complete: boolean; lines: { positionId: string; reservationId: string | null; quantity: string }[];
  }>(`
    WITH demand AS (
      SELECT "itemId" AS item_id,unit,"positionId",sum(quantity) AS quantity
      FROM jsonb_to_recordset($3) AS d("itemId" uuid,unit text,quantity numeric,"positionId" uuid)
      GROUP BY "itemId",unit,"positionId"
    ), positions AS (
      SELECT p.id AS position_id,i.id AS item_id,mine.id AS reservation_id,d.quantity AS needed,
        CASE WHEN $4::uuid IS NULL THEN ${availableQuantity} ELSE mine.remaining END AS capacity
      ${stockProjection}
      JOIN demand d ON (d.item_id,d.unit)=(i.id,i.unit)
      LEFT JOIN reservations mine ON (mine.org_id,mine.position_id,mine.authorization_id)=(p.org_id,p.id,$4)
      WHERE (l.org_id,l.workshop_id)=($1,$2) AND q.state='eligible' AND ${matchesSource}
        AND ($4 IS NULL OR (mine.remaining=mine.quantity AND p.physical_quantity-isolated.quantity>=reserved.quantity))
    ), distribution AS (
      SELECT *,CASE WHEN $4::uuid IS NOT NULL THEN capacity ELSE least(capacity,greatest(needed-COALESCE(
        sum(capacity) OVER (PARTITION BY item_id ORDER BY position_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0),0)) END AS allocated
      FROM positions
    ), picked AS (
      SELECT * FROM distribution WHERE allocated>0
    )
    SELECT NOT EXISTS (SELECT 1 FROM demand d WHERE d.quantity IS DISTINCT FROM (
      SELECT sum(p.allocated) FROM picked p WHERE p.item_id=d.item_id
    )) AND ($4::uuid IS NULL OR (SELECT count(*) FROM reservations WHERE (org_id,authorization_id)=($1,$4))
      =(SELECT count(*) FROM picked)) AS complete,
      COALESCE(jsonb_agg(jsonb_build_object('positionId',position_id,'quantity',trim_scale(allocated)::text,
        'reservationId',reservation_id) ORDER BY position_id),'[]'::jsonb) AS lines FROM picked`,
  [org, workshop, JSON.stringify(materials), authorizationId ?? null])
  return result.complete && result.lines.length ? result.lines : null
}

// A used authorization pins each input to a particular position, even for two packages of one lot.
// A fully consumed input still belongs to the started mix. Include exhausted reservations here.
export async function eligibleMixInputs(tx: PoolClient, org: string, start: string) {
  const { rows: [result] } = await tx.query<{ eligible: boolean | null }>(`
    SELECT bool_and(q.state='eligible' AND p.physical_quantity-isolated.quantity>=reserved.quantity
      AND r.remaining=r.quantity+coalesce((SELECT sum(m.quantity) FROM stock_movements m
        WHERE (m.org_id,m.reservation_id,m.position_id)=(r.org_id,r.id,r.position_id) AND m.kind='consumption'),0))
      AS eligible
    ${stockProjection}
    JOIN reservations r ON (r.org_id,r.position_id)=(p.org_id,p.id)
    WHERE r.org_id=$1 AND r.authorization_id=$2`, [org, start])
  return result.eligible === true
}

export async function reservedMixingInputs(tx: PoolClient, org: string, operation: string, version: string) {
  const { rows } = await tx.query<{
    reservationId: string; positionId: string; itemId: string; lotId: string; lotNumber: string;
    handlingUnitId: string; packageCode: string; unit: string; physicalQuantity: string; reservedRemaining: string;
    eligible: boolean; isolatedQuantity: string;
  }>(`
    SELECT r.id AS "reservationId",p.id AS "positionId",i.id AS "itemId",lot.id AS "lotId",lot.number AS "lotNumber",
      hu.id AS "handlingUnitId",hu.code AS "packageCode",i.unit,p.physical_quantity::text AS "physicalQuantity",
      isolated.quantity::text AS "isolatedQuantity", r.remaining::text AS "reservedRemaining",
      q.state='eligible' AND p.physical_quantity-isolated.quantity>=reserved.quantity AS eligible
    ${stockProjection}
    JOIN reservations r ON (r.org_id,r.position_id)=(p.org_id,p.id)
    JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN operations o ON (o.org_id,o.id,o.workshop_id)=(a.org_id,a.operation_id,l.workshop_id)
    WHERE (a.org_id,a.operation_id,a.order_version_id)=($1,$2,$3) AND a.used_at IS NOT NULL AND r.remaining>0
    ORDER BY r.id`, [org, operation, version])
  return rows
}

export async function workshopMaterialShortfall(tx: PoolClient, org: string, workshop: string,
  materials: { itemId: string; quantity: string; unit: string }[],
) {
  const { rows } = await tx.query<{ itemId: string; unit: string; quantity: string; creditedQuantity: string; shortfallQuantity: string }>(`
    WITH demand AS (
      SELECT * FROM ROWS FROM (jsonb_to_recordset($3) AS ("itemId" uuid, quantity numeric, unit text, "positionId" uuid)) WITH ORDINALITY
    ), available AS (
      SELECT i.id AS item_id, SUM(${availableQuantity}) AS quantity
      ${stockProjection}
      JOIN demand d ON d."itemId"=i.id
      WHERE l.org_id=$1 AND l.workshop_id=$2 AND ${matchesSource}
      GROUP BY i.id
    )
    SELECT d."itemId", d.unit, d.quantity::text AS quantity,
      trim_scale(LEAST(d.quantity, COALESCE(a.quantity,0)))::text AS "creditedQuantity",
      trim_scale(GREATEST(d.quantity-COALESCE(a.quantity,0),0))::text AS "shortfallQuantity"
    FROM demand d
    LEFT JOIN available a ON a.item_id=d."itemId" ORDER BY d.ordinality`,
  [org, workshop, JSON.stringify(materials)])
  return rows
}

type Target = { orderId: string; versionId: string; operationId: string; workshopId: string; workshopCode: string }
type Package = { positionId: string; lotId: string; handlingUnitId: string; packageCode: string; quantity: string; unit: string }

async function warehouseDispatchTarget(tx: PoolClient, org: string, operationId: string, fail: RouteAccess['fail']) {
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

async function dispatchWarehousePackages(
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

const columns = 'l.id AS "locationId", l.code, l.workshop_id AS "workshopId"'
async function locations(tx: PoolClient, access: AuthorizedActor) {
  return (await tx.query(`SELECT ${columns} FROM locations l WHERE ${allowedLocation} ORDER BY l.code, l.id`,
    [...locationScope(access)])).rows
}
async function stock(tx: PoolClient, access: AuthorizedActor, filter: { lotId?: string; locationId?: string; warehouseId?: string | null } = {}) {
  const { rows } = await tx.query(`
    SELECT p.id AS "positionId", p.lot_id AS "lotId", p.handling_unit_id AS "handlingUnitId", p.location_id AS "locationId",
      p.physical_quantity::text AS "physicalQuantity", reserved.quantity::text AS "reservedQuantity", (CASE WHEN h.reason='output_damage' THEN p.physical_quantity ELSE isolated.quantity END)::text AS "isolatedQuantity",
      (${availableQuantity})::text AS "availableQuantity",
      q.state AS "qualityState", i.unit, i.sku, i.name, i.id AS "itemId", l.code AS "locationCode",
      hu.code AS "packageCode", lot.number AS "lotNumber", lot.manufacturer,
      lot.manufactured_on::text AS "manufacturedOn", lot.original_expires_at AS "originalExpiresAt",
      q.reason IS NOT NULL AND q.reason LIKE 'incoming_%' AS "inputCheckRequired", q.reason AS "qualityReason",
      statement_timestamp() AS "asOf",
      (COALESCE(l.workshop_id=$6::uuid,false) AND p.physical_quantity>0 AND NOT damage.marked) AS "canMarkWarehouseDamage",
      damage.marked AS "warehouseDamaged",
      ARRAY(SELECT json_build_object('transferId',r.transfer_id,'receiptId',r.action_id,'receivedQuantity',m.quantity::text)
        FROM warehouse_transfer_receipts r JOIN stock_movements m
          ON (m.org_id,m.position_id,m.action_id)=(r.org_id,r.position_id,r.action_id)
        WHERE (r.org_id,r.position_id)=(p.org_id,p.id) ORDER BY r.transfer_id) AS "roomReceipts"
    ${stockProjection}
    CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM quality_holds d
      WHERE (d.org_id,d.position_id,d.reason)=(p.org_id,p.id,'${warehouseDamage}')) AS marked) damage
    WHERE (${allowedLocation} OR (l.org_id=$1 AND l.workshop_id=$6))
      AND ($4::uuid IS NULL OR p.lot_id=$4) AND ($5::uuid IS NULL OR p.location_id=$5)
    ORDER BY i.sku, lot.number, hu.code, p.id`, [...locationScope(access), filter.lotId ?? null, filter.locationId ?? null, filter.warehouseId ?? null])
  return rows
}
export function canReadInventory(access: AuthorizedActor) {
  return ['chief', 'warehouse', 'qa'].includes(access.role)
}

export async function inventorySnapshot(tx: PoolClient, access: AuthorizedActor) {
  const movements = (await tx.query(`
    SELECT m.id AS "movementId", m.kind, m.quantity::text, m.supplier, m.arrived_at AS "arrivedAt",
      e.author_id AS "authorId", e.event_id AS "eventId", m.action_id AS "physicalActionId",
      l.code AS "locationCode", hu.code AS "packageCode", c.id AS "incomingCaseId",
      e.original::jsonb #> '{payload,supplierCharacteristics}' AS "supplierCharacteristics"
    FROM stock_movements m JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
    JOIN handling_units hu ON (hu.org_id,hu.lot_id,hu.id)=(p.org_id,p.lot_id,p.handling_unit_id)
    JOIN physical_actions a ON (a.org_id,a.action_id)=(m.org_id,m.action_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
    LEFT JOIN incoming_quality_cases c ON (c.org_id,c.action_id)=(a.org_id,a.action_id)
    WHERE m.kind='inventory_inbound' AND ${allowedLocation} ORDER BY m.arrived_at DESC, m.id LIMIT 200`, [...locationScope(access)])).rows
  return { scopeRevision: Number(access.access_revision), asOf: new Date().toISOString(),
    locations: await locations(tx, access), positions: await stock(tx, access, {
      warehouseId: access.role === 'warehouse' && !access.device_id ? await singleWarehouse(tx, access.org_id) : null,
    }), movements }
}

// Same effective holds and expiry as stock(). Only the server compares these fingerprints.
export async function qualityRevisions(tx: PoolClient, devices: AuthorizedActor[]) {
  const readers = devices.filter(canReadInventory).map(({ id, org_id, employee_id, role }) =>
    ({ id, org_id, employee_id, chief: role === 'chief' }))
  if (!readers.length) return new Map<string, string>()
  const { rows } = await tx.query<{ id: string; revision: string }>(`
    SELECT reader.id, encode(sha256(convert_to(string_agg(p.id::text || ':' || COALESCE(q.reason,'') || ':' || isolated.quantity::text, ',' ORDER BY p.id),'UTF8')),'hex') AS revision
    ${stockProjection}
    JOIN jsonb_to_recordset($1::jsonb) AS reader(id uuid, org_id uuid, employee_id uuid, chief boolean)
      ON ${locationAccess('reader.org_id', 'reader.chief', 'reader.employee_id')}
    WHERE q.state <> 'eligible' OR isolated.quantity>0 GROUP BY reader.id`, [JSON.stringify(readers)])
  return new Map(rows.map(row => [row.id, row.revision]))
}

export function registerInventory(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
  function canRead(access: AuthorizedActor) {
    if (!canReadInventory(access)) fail(403, 'permission_denied', 'Недостаточно полномочий')
  }
  function requireWarehouseWeb(access: AuthorizedActor) {
    if (access.role !== 'warehouse' || access.device_id !== null) {
      fail(403, 'permission_denied', 'Запросы материалов доступны кладовщику в веб-приложении')
    }
  }
  api.get<{ Querystring: { lotId?: string; locationId?: string } }>('/inventory', {
    schema: { querystring: object({ lotId: uuid, locationId: uuid }, []) },
  }, request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    canRead(access)
    return stock(tx, access, request.query)
  }))
  api.get('/inventory/opening/quality', request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    if (access.role !== 'qa') fail(403, 'permission_denied', 'Только сотрудник ОТК')
    // A partial view cannot attest the entire lot. Include every effective hold, even behind expiry.
    return (await tx.query(`
      SELECT r.stage_id AS "stageId",r.act_number AS "actNumber",r.row_number AS "rowNumber",
        lot.id AS "lotId",lot.number AS "lotNumber",lot.manufacturer,i.sku,i.name,i.unit,
        lot.manufactured_on::text AS "manufacturedOn",lot.original_expires_at AS "expiresAt",
        statement_timestamp() AS "asOf", d.event_id AS "decisionId",
        json_agg(json_build_object('code',hu.code,'location',l.code,'quantity',p.physical_quantity::text,
          'available',(${availableQuantity})::text,'reason',q.reason,
          'holds',ARRAY(SELECT reason FROM active_quality_holds a
            WHERE (a.org_id,a.position_id)=(p.org_id,p.id) ORDER BY reason)) ORDER BY hu.code,p.id) AS packages
      ${stockProjection}
      JOIN opening_rows r ON (r.org_id,r.lot_id)=(lot.org_id,lot.id)
      LEFT JOIN server_events d ON d.org_id=r.org_id AND d.kind='opening_quality_decided'
        AND d.original::jsonb#>>'{payload,lotId}'=r.lot_id::text
      WHERE lot.org_id=$1 AND NOT EXISTS (
        SELECT FROM stock_positions other JOIN locations l ON (l.org_id,l.id)=(other.org_id,other.location_id)
        WHERE (other.org_id,other.lot_id)=(lot.org_id,lot.id) AND NOT (${allowedLocation}))
      GROUP BY r.stage_id,r.act_number,r.row_number,lot.org_id,lot.id,i.sku,i.name,i.unit,d.event_id
      ORDER BY r.row_number`, [...locationScope(access)])).rows
  }, { bindWebSession: true }))
  api.get('/inventory/material-requests', request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    requireWarehouseWeb(access)
    const { rows } = await tx.query(`
      SELECT r.operation_id AS "operationId", p.number::text AS "orderNumber", w.code AS "workshopCode",
        r.at, r.materials
      FROM material_requests r
      JOIN operations o ON (o.org_id,o.order_id,o.order_version_id,o.id)=
        (r.org_id,r.order_id,r.order_version_id,r.operation_id)
      JOIN production_orders p ON (p.org_id,p.id)=(r.org_id,r.order_id)
      JOIN workshops w ON (w.org_id,w.id)=(o.org_id,o.workshop_id)
      WHERE r.org_id=$1
      ORDER BY r.at DESC, r.operation_id`, [access.org_id])
    return rows
  }))
  async function packageOptions(tx: PoolClient, actor: AuthorizedActor, operationId: string, selected: string[] | null = null) {
    const { rows: [result] } = await tx.query<{ warehouseCount: number; warehouseId: string | null; asOf: Date; packages: WarehouseOption[] }>(`
      WITH saved AS (
        SELECT materials FROM material_requests WHERE (org_id,operation_id)=($1,$2)
      ), warehouse AS (
        ${warehouseSites}
      ), ${openingEvidence}, candidates AS (
        SELECT p.id AS "positionId", lot.id AS "lotId", i.id AS "itemId", hu.id AS "handlingUnitId", hu.code AS "packageCode",
          lot.number AS "lotNumber", l.code AS "locationCode", trim_scale(p.physical_quantity)::text AS quantity, i.unit
        ${stockProjection}
        JOIN warehouse w ON w.id=l.workshop_id
        WHERE l.org_id=$1 AND (SELECT count(*) FROM warehouse)=1
          AND ($3::uuid[] IS NULL OR hu.id=ANY($3))
          AND q.state='eligible' AND reserved.quantity=0 AND isolated.quantity=0
          AND EXISTS (
            SELECT 1 FROM saved, jsonb_to_recordset(saved.materials) AS d("itemId" uuid, unit text)
            WHERE (d."itemId",d.unit)=(i.id,i.unit)
          )
          AND CASE WHEN EXISTS (SELECT FROM opening_rows r WHERE (r.org_id,r.lot_id)=(lot.org_id,lot.id))
            THEN ${verifiedOpeningPackage}
            ELSE p.physical_quantity=(
              SELECT min(m.quantity) FROM stock_movements m
              WHERE (m.org_id,m.position_id)=(p.org_id,p.id) AND m.kind='inventory_inbound'
              HAVING count(*)=1
            ) END
          AND NOT EXISTS (
            SELECT 1 FROM stock_positions other
            WHERE (other.org_id,other.handling_unit_id)=(p.org_id,p.handling_unit_id)
              AND other.id<>p.id AND other.physical_quantity>0
          )
      )
      SELECT (SELECT count(*)::int FROM warehouse) AS "warehouseCount",
        (SELECT id FROM warehouse LIMIT 1) AS "warehouseId", statement_timestamp() AS "asOf",
        COALESCE((SELECT jsonb_agg(c ORDER BY c."itemId",c."packageCode") FROM candidates c),'[]'::jsonb) AS packages
      FROM saved`, [actor.org_id, operationId, selected, actor.employee_id])
    if (!result) return fail(404, 'not_found', 'Запрос материалов не найден')
    if (!result.warehouseCount) return fail(409, 'warehouse_not_configured', 'В организации не найден участок «Склад»')
    if (result.warehouseCount > 1) return fail(409, 'warehouse_ambiguous', 'В организации найдено несколько участков с названием «Склад»')
    return result
  }
  api.get<{ Params: { operationId: string } }>('/inventory/material-requests/:operationId/package-options', {
    schema: { params: object({ operationId: uuid }) },
  }, request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    requireWarehouseWeb(access)
    const { packages } = await packageOptions(tx, access, request.params.operationId)
    return { packages: packages.map(({ positionId: _position, lotId: _lot, ...option }) => option) }
  }))
  api.get<{ Params: { operationId: string } }>('/inventory/material-requests/:operationId/dispatches', {
    schema: { params: object({ operationId: uuid }) },
  }, request => withAccess(request, 'read', 'inventory', async (tx, actor) => {
    requireWarehouseWeb(actor)
    const { rows: [result] } = await tx.query<{ receipts: unknown[] }>(`
      SELECT COALESCE((
        SELECT jsonb_agg(c.response ORDER BY c.response->>'dispatchedAt',c.request_id)
        FROM command_idempotency c
        WHERE (c.org_id,c.actor_scope,c.operation)=(r.org_id,$3,$4)
          AND c.response->>'operationId'=r.operation_id::text AND c.status_code=201
      ),'[]'::jsonb) AS receipts
      FROM material_requests r WHERE (r.org_id,r.operation_id)=($1,$2)`,
    [actor.org_id, request.params.operationId, actor.employee_id, warehouseDispatchCommand])
    if (!result) return fail(404, 'not_found', 'Запрос материалов не найден')
    return result
  }, { bindWebSession: true }))
  api.post<{ Params: { operationId: string }; Body: { handlingUnitIds: string[] } }>(
    '/inventory/material-requests/:operationId/dispatches', { schema: {
      params: object({ operationId: uuid }),
      body: object({ handlingUnitIds: { type: 'array', items: uuid, minItems: 1, uniqueItems: true } }),
    } }, async (request, reply) => {
      const outcome = await withAccess(request, 'write', 'inventory', async (tx, actor) => {
        requireWarehouseWeb(actor)
        const operationId = request.params.operationId.toLowerCase()
        const selected = request.body.handlingUnitIds.map(id => id.toLowerCase()).sort()
        if (new Set(selected).size !== selected.length) return fail(400, 'invalid_request', 'Упаковки должны быть уникальны')
        return command(tx, request, actor.org_id, actor.employee_id, warehouseDispatchCommand, [operationId, selected], async () => {
          const target = await warehouseDispatchTarget(tx, actor.org_id, operationId, fail)
          const { warehouseId, asOf, packages } = await packageOptions(tx, actor, operationId, selected)
          if (target.workshopId === warehouseId) return fail(409, 'invalid_request', 'Участок замеса совпадает со складом')
          if (packages.length !== selected.length) return fail(409, 'insufficient_quantity', 'Выбранные упаковки больше недоступны')
          return { status: 201, body: await dispatchWarehousePackages(tx, actor, target, packages, asOf, fail) }
        })
      })
      return reply.code(outcome.status).send(outcome.body)
    })
  api.post<{ Params: { positionId: string }; Body: { description: string } }>('/inventory/positions/:positionId/damage', {
    schema: { params: object({ positionId: uuid }), body: object({ description: text(800) }) },
  }, async (request, reply) => {
    const outcome = await withAccess(request, 'write', 'inventory', async (tx, actor) => {
      requireWarehouseWeb(actor)
      const positionId = request.params.positionId.toLowerCase()
      const description = request.body.description.trim()
      return command(tx, request, actor.org_id, actor.employee_id, warehouseDamage, [positionId, description], async () => {
        const warehouseId = await singleWarehouse(tx, actor.org_id)
        const { rows: [position] } = await tx.query<{
          locationId: string; handlingUnitId: string; quantity: string; marked: boolean;
        }>(`
          SELECT p.location_id AS "locationId",p.handling_unit_id AS "handlingUnitId",p.physical_quantity::text AS quantity,
            EXISTS (SELECT 1 FROM quality_holds h WHERE (h.org_id,h.position_id,h.reason)=(p.org_id,p.id,$4)) AS marked
          FROM stock_positions p JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
          WHERE (p.org_id,p.id,l.workshop_id)=($1,$2,$3) AND p.physical_quantity>0`,
        [actor.org_id, positionId, warehouseId, warehouseDamage])
        if (!position) return fail(404, 'not_found', 'Упаковка на складе не найдена')
        if (!position.marked) {
          await tx.query('INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,$3)',
            [actor.org_id, positionId, warehouseDamage])
          const { marked: _marked, ...detail } = position
          await audit(tx, actor.org_id, warehouseDamage, { actor: actor.employee_id, reason: description,
            detail: { positionId, ...detail } })
        }
        return { status: 204 }
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
  api.get('/inventory/snapshot', request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    canRead(access)
    return inventorySnapshot(tx, access)
  }))
  api.post<{ Body: { workshopId: string; code: string } }>('/inventory/locations', {
    schema: { body: object({ workshopId: uuid, code: text(120) }) },
  }, async (request, reply) => {
    const result = await withAccess(request, 'write', 'chief', async (tx, access) => {
      const workshop = request.body.workshopId.toLowerCase()
      const code = request.body.code.trim()
      return command(tx, request, access.org_id, access.employee_id, 'warehouse_location_create', [workshop, code], async () => {
        const found = await tx.query('SELECT 1 FROM workshops WHERE org_id=$1 AND id=$2', [access.org_id, workshop])
        if (!found.rowCount) return fail(404, 'not_found', 'Участок не найден')
        const id = randomUUID()
        await tx.query('INSERT INTO locations (org_id,id,workshop_id,code) VALUES ($1,$2,$3,$4)',
          [access.org_id, id, workshop, code])
        await audit(tx, access.org_id, 'warehouse_location_created', { actor: access.employee_id,
          device: access.device_id, detail: { locationId: id } })
        return { status: 201, body: { locationId: id, code, workshopId: workshop } }
      })
    })
    return reply.code(result.status).send(result.body)
  })
}
