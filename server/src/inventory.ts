import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from './db.js'
import type { AuthorizedActor, RouteAccess } from './identity/route-access.js'
import { recordIncomingCase } from './incoming-quality.js'

const uuid = { type: 'string', pattern: uuidPattern }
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

const allowedLocation = `l.org_id=$1 AND ($2::boolean OR EXISTS (
  SELECT 1 FROM employee_workshops ew WHERE ew.org_id=l.org_id AND ew.workshop_id=l.workshop_id AND ew.employee_id=$3
))`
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
      await tx.query('INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,$4,$5)',
        [org, unit.handlingUnitId, lotId, unit.code.trim(), unit.kind.trim()])
      await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
        VALUES ($1,$2,$3,$4,$5,$6)`, [org, position, lotId, unit.handlingUnitId, input.locationId, unit.quantity])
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

export function registerInventory(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
  const roomPath = '/inventory/workshops/:workshopId/room'
  const roomParams = object({ workshopId: uuid })
  type RoomParams = { workshopId: string }
  async function workshopRoom(tx: PoolClient, org: string, workshop: string) {
    const result = await tx.query<{ workshopId: string; locationId: string | null }>(`
      SELECT w.id AS "workshopId", r.location_id AS "locationId"
      FROM workshops w LEFT JOIN workshop_rooms r ON (r.org_id,r.workshop_id)=(w.org_id,w.id)
      WHERE w.org_id=$1 AND w.id=$2`, [org, workshop])
    return result.rows[0] ?? fail(404, 'not_found', 'Участок не найден')
  }

  api.get<{ Params: RoomParams }>(roomPath, { schema: { params: roomParams } },
    request => withAccess(request, 'read', 'chief', (tx, access) =>
      workshopRoom(tx, access.org_id, request.params.workshopId)))

  api.put<{ Params: RoomParams; Body: { locationId: string } }>(roomPath, {
    schema: { params: roomParams, body: object({ locationId: uuid }) },
  }, async (request, reply) => {
    const result = await withAccess(request, 'write', 'chief', (tx, access) => {
      const workshop = request.params.workshopId.toLowerCase()
      const location = request.body.locationId.toLowerCase()
      return command(tx, request, access.org_id, access.employee_id, 'workshop_room_bind', [workshop, location], async () => {
        const current = await workshopRoom(tx, access.org_id, workshop)
        if (current.locationId === location) return { status: 200, body: current }
        if (current.locationId !== null) return fail(409, 'workshop_room_already_bound', 'Комната участка уже закреплена')
        const inserted = await tx.query(`
          INSERT INTO workshop_rooms (org_id,workshop_id,location_id)
          SELECT org_id,workshop_id,id FROM locations WHERE org_id=$1 AND workshop_id=$2 AND id=$3`,
        [access.org_id, workshop, location])
        if (!inserted.rowCount) return fail(404, 'not_found', 'Место хранения на участке не найдено')
        const body = { workshopId: workshop, locationId: location }
        await audit(tx, access.org_id, 'workshop_room_bound', { actor: access.employee_id, device: access.device_id, detail: body })
        return { status: 200, body }
      })
    })
    return reply.code(result.status).send(result.body)
  })

  function canRead(access: AuthorizedActor) {
    if (!['chief', 'warehouse', 'qa'].includes(access.role)) fail(403, 'permission_denied', 'Недостаточно полномочий')
  }
  const columns = 'l.id AS "locationId", l.code, l.workshop_id AS "workshopId"'
  async function locations(tx: PoolClient, access: AuthorizedActor) {
    return (await tx.query(`SELECT ${columns} FROM locations l WHERE ${allowedLocation} ORDER BY l.code, l.id`,
      [...locationScope(access)])).rows
  }
  async function stock(tx: PoolClient, access: AuthorizedActor, filter: { lotId?: string; locationId?: string } = {}) {
    const { rows } = await tx.query(`
      SELECT p.id AS "positionId", p.lot_id AS "lotId", p.handling_unit_id AS "handlingUnitId", p.location_id AS "locationId",
        p.physical_quantity::text AS "physicalQuantity", reserved.quantity::text AS "reservedQuantity",
        CASE WHEN q.state='eligible' THEN GREATEST(p.physical_quantity-reserved.quantity,0)::text ELSE '0' END AS "availableQuantity",
        q.state AS "qualityState", i.unit, i.sku, i.name, i.id AS "itemId", l.code AS "locationCode",
        hu.code AS "packageCode", lot.number AS "lotNumber", lot.manufacturer,
        lot.manufactured_on::text AS "manufacturedOn", lot.original_expires_at AS "originalExpiresAt",
        q.reason IS NOT NULL AND q.reason LIKE 'incoming_%' AS "inputCheckRequired", q.reason AS "qualityReason",
        statement_timestamp() AS "asOf"
      FROM stock_positions p JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
      JOIN lots lot ON (lot.org_id,lot.id)=(p.org_id,p.lot_id)
      JOIN handling_units hu ON (hu.org_id,hu.lot_id,hu.id)=(p.org_id,p.lot_id,p.handling_unit_id)
      JOIN items i ON (i.org_id,i.id)=(lot.org_id,lot.item_id)
      CROSS JOIN LATERAL (
        SELECT COALESCE(sum(remaining),0) AS quantity FROM reservations r
        WHERE (r.org_id,r.position_id)=(p.org_id,p.id) AND r.remaining>0
      ) reserved
      LEFT JOIN LATERAL (
        SELECT reason FROM active_quality_holds h WHERE (h.org_id,h.position_id)=(p.org_id,p.id)
        ORDER BY CASE reason WHEN 'incoming_negative' THEN 1 WHEN 'incoming_time_review' THEN 2
          WHEN 'incoming_legacy_review' THEN 3 WHEN 'incoming_pending' THEN 4 ELSE 0 END, reason LIMIT 1
      ) h ON true
      CROSS JOIN LATERAL (SELECT CASE
        WHEN lot.original_expires_at <= statement_timestamp() THEN 'restricted'
        WHEN h.reason IN ('incoming_pending','incoming_time_review','incoming_legacy_review') THEN 'unknown'
        WHEN h.reason IS NOT NULL THEN 'restricted' ELSE 'eligible' END AS state,
        CASE WHEN lot.original_expires_at <= statement_timestamp() THEN 'expired' ELSE h.reason END AS reason) q
      WHERE ${allowedLocation} AND ($4::uuid IS NULL OR p.lot_id=$4) AND ($5::uuid IS NULL OR p.location_id=$5)
      ORDER BY i.sku, lot.number, hu.code, p.id`, [...locationScope(access), filter.lotId ?? null, filter.locationId ?? null])
    return rows
  }
  api.get<{ Querystring: { lotId?: string; locationId?: string } }>('/inventory', {
    schema: { querystring: object({ lotId: uuid, locationId: uuid }, []) },
  }, request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    canRead(access)
    return stock(tx, access, request.query)
  }))
  api.get('/inventory/snapshot', request => withAccess(request, 'read', 'inventory', async (tx, access) => {
    canRead(access)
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
      WHERE ${allowedLocation} ORDER BY m.arrived_at DESC, m.id LIMIT 200`, [...locationScope(access)])).rows
    return { scopeRevision: Number(access.access_revision), asOf: new Date().toISOString(),
      locations: await locations(tx, access), positions: await stock(tx, access), movements }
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
