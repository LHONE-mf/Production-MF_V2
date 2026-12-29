import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { singleWarehouse, placePackage } from './placement.js'

type Act = { actNumber: string; rows: {
  rowNumber: number; itemId: string; unit: string; locationId: string; manufacturer: string; lotNumber: string
  manufacturedOn: string; originalExpiresAt: string; quality: 'blocked' | 'unverified'
  packaging: { code: string; kind: string; quantity: string }[]
}[] }

const object = (properties: object) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) })
const uuid = { type: 'string', pattern: uuidPattern }
const label = (maxLength: number) => ({ type: 'string', maxLength, pattern: '^(?!\\s)(?!.*\\s$)[^\\u0000-\\u001f\\u007f\\uD800-\\uDFFF]+$' })
const date = { type: 'string', format: 'date' }
const actSchema = object({
  actNumber: label(120),
  rows: { type: 'array', minItems: 1, maxItems: 100, items: object({
    rowNumber: { type: 'integer', minimum: 1, maximum: 2147483647 },
    itemId: uuid, unit: label(32), locationId: uuid, manufacturer: label(160), lotNumber: label(120),
    manufacturedOn: date, originalExpiresAt: { type: 'string', format: 'date-time' }, quality: { enum: ['blocked', 'unverified'] },
    packaging: { type: 'array', minItems: 1, maxItems: 40, items: object({
      code: label(120), kind: label(80),
      quantity: { type: 'string', maxLength: 36, pattern: '^([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)$' },
    }) },
  }) },
})

const identity = (value: string) => value.trim().normalize().toLowerCase()
const lotKey = (item: string, manufacturer: string, number: string) =>
  canonicalJson([item, manufacturer, number].map(identity))

// A delayed receipt or a relabelled opening lot cannot establish new stock.
export async function overlapsOpening(tx: PoolClient, org: string, earliest: Date | string | undefined,
  item: string, manufacturer: string, number: string, packs: { code: string }[]) {
  const { rows: [opening] } = await tx.query<{ later: boolean; act: Act }>(`
    SELECT $2::timestamptz > c.received_at AS later, s.original::jsonb->'payload' AS act
    FROM server_events c JOIN server_events s ON s.org_id=c.org_id AND s.kind='opening_staged'
    WHERE c.org_id=$1 AND c.kind='opening_inventory'`, [org, earliest])
  if (!opening) return false
  if (!opening.later) return true
  const lot = lotKey(item, manufacturer, number)
  const codes = new Set(packs.map(p => identity(p.code)))
  return opening.act.rows.some(row => lotKey(row.itemId, row.manufacturer, row.lotNumber) === lot ||
    row.packaging.some(pack => codes.has(identity(pack.code))))
}

async function record(tx: PoolClient, actor: AuthorizedActor, kind: 'opening_staged' | 'opening_inventory', payload: object) {
  const eventId = randomUUID()
  const original = canonicalJson({ type: kind, eventId, authorId: actor.employee_id, payload })
  const hash = hashSecret(original)
  await tx.query(`INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [actor.org_id, eventId, actor.employee_id, kind, original, hash, actor.access_revision])
  await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
  await audit(tx, actor.org_id, kind, { actor: actor.employee_id, detail: { eventId } })
  return { eventId, hash }
}

async function current(tx: PoolClient, org: string) {
  return (await tx.query<{ stageId: string; authorId: string; act: Act; confirmationId: string | null }>(`
    SELECT s.event_id AS "stageId",s.author_id AS "authorId",s.original::jsonb->'payload' AS act,
      c.event_id AS "confirmationId"
    FROM server_events s LEFT JOIN server_events c ON c.org_id=s.org_id AND c.kind='opening_inventory'
    WHERE s.org_id=$1 AND s.kind='opening_staged'`, [org])).rows[0]
}

export function registerOpening(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
  // withAccess holds the same organization lock as inbound acceptance and processing.
  async function check(tx: PoolClient, org: string, author: string, act: Act) {
    const started = await tx.query(`SELECT 1 FROM server_events WHERE org_id=$1 AND kind NOT IN ('draft_saved','opening_staged')
      UNION ALL SELECT 1 FROM lots WHERE org_id=$1 UNION ALL SELECT 1 FROM production_orders WHERE org_id=$1 LIMIT 1`, [org])
    if (started.rowCount) fail(409, 'opening_closed', 'Уже есть учётные факты')
    const warehouse = await singleWarehouse(tx, org)
    const rows = new Set<number>()
    const lots = new Set<string>()
    const codes = new Set<string>()
    const today = new Date().toISOString().slice(0, 10)
    for (const row of act.rows) {
      const lot = lotKey(row.itemId, row.manufacturer, row.lotNumber)
      if (rows.has(row.rowNumber) || lots.has(lot)) fail(409, 'opening_duplicate', 'Повтор строки или партии')
      rows.add(row.rowNumber)
      lots.add(lot)
      for (const pack of row.packaging) {
        const code = identity(pack.code)
        if (codes.has(code)) fail(409, 'opening_duplicate', 'Повтор упаковки')
        codes.add(code)
      }
      if (row.manufacturedOn.startsWith('0000') || row.manufacturedOn > today ||
          !(Date.parse(row.originalExpiresAt) > Date.parse(row.manufacturedOn))) {
        fail(400, 'invalid_request', 'Проверьте даты партии')
      }
      const valid = await tx.query(`SELECT 1 FROM locations l
        JOIN employee_workshops w USING (org_id,workshop_id)
        JOIN items i ON i.org_id=l.org_id
        WHERE l.org_id=$1 AND l.workshop_id=$2 AND l.id=$3 AND w.employee_id=$4
          AND i.id=$5 AND i.unit=$6 AND i.kind IN ('raw','material')`,
      [org, warehouse, row.locationId, author, row.itemId, row.unit])
      if (!valid.rowCount) fail(403, 'permission_denied', 'Недоступное место или материал')
    }
  }

  api.get('/inventory/opening/receipt', request => withAccess(request, 'read', 'inventory', async (tx, actor) => {
    if (actor.role !== 'warehouse') fail(403, 'permission_denied', 'Только кладовщик')
    const stage = await current(tx, actor.org_id)
    if (!stage) return fail(404, 'not_found', 'Акт не найден')
    if (stage.authorId !== actor.employee_id) fail(403, 'permission_denied', 'Квитанция доступна только автору')
    return { stageId: stage.stageId, confirmationId: stage.confirmationId }
  }, { bindWebSession: true }))

  api.get('/inventory/opening', request => withAccess(request, 'read', 'chief', async (tx, actor) =>
    await current(tx, actor.org_id) ?? fail(404, 'not_found', 'Акт не найден'), { bindWebSession: true }))

  api.post<{ Body: Act }>('/inventory/opening', { schema: { body: actSchema } }, async (request, reply) => {
    const result = await withAccess(request, 'write', 'inventory', async (tx, actor) => {
      if (actor.role !== 'warehouse' || actor.device_id) fail(403, 'permission_denied', 'Только кладовщик через веб')
      const org = actor.org_id
      const act = request.body
      return command(tx, request, org, actor.employee_id, 'opening_staged', [canonicalJson(act)], async () => {
        if (await current(tx, org)) fail(409, 'opening_closed', 'Акт уже внесён')
        await check(tx, org, actor.employee_id, act)
        const { eventId } = await record(tx, actor, 'opening_staged', act)
        await tx.query(`INSERT INTO opening_rows (org_id,act_number,row_number,stage_id)
          SELECT $1,$2,unnest($3::int[]),$4`, [org, act.actNumber, act.rows.map(r => r.rowNumber), eventId])
        return { status: 201, body: { stageId: eventId } }
      })
    })
    return reply.code(result.status).send(result.body)
  })

  api.post<{ Body: { stageId: string } }>('/inventory/opening/confirm', {
    schema: { body: object({ stageId: uuid }) },
  }, async (request, reply) => {
    const result = await withAccess(request, 'write', 'chief', async (tx, actor) => {
      const org = actor.org_id
      const stageId = request.body.stageId.toLowerCase()
      return command(tx, request, org, actor.employee_id, 'opening_inventory', [stageId], async () => {
        const stage = await current(tx, org)
        if (!stage || stage.stageId !== stageId || stage.confirmationId) return fail(409, 'version_stale', 'Нет такого акта к подтверждению')
        const author = await tx.query(`SELECT 1 FROM employees e JOIN server_events s ON
          (s.org_id,s.author_id,s.scope_revision)=(e.org_id,e.id,e.access_revision)
          WHERE s.org_id=$1 AND s.event_id=$2 AND e.role='warehouse' AND e.blocked_at IS NULL AND e.id<>$3
            AND s.original_hash=sha256(convert_to(s.original,'UTF8'))`,
        [org, stageId, actor.employee_id])
        if (!author.rowCount) fail(409, 'version_stale', 'Права автора изменились')
        await check(tx, org, stage.authorId, stage.act)
        const { eventId, hash } = await record(tx, actor, 'opening_inventory', { stageId })
        await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$2,$3)', [org, eventId, hash])
        for (const row of stage.act.rows) {
          const { rows: [lot] } = await tx.query(`INSERT INTO lots
            (org_id,id,item_id,manufacturer,number,manufactured_on,original_expires_at,input_check_required,created_event_id)
            SELECT org_id,lot_id,$4,$5,$6,$7,$8,true,$9 FROM opening_rows
            WHERE org_id=$1 AND stage_id=$2 AND row_number=$3 RETURNING id`,
          [org, stageId, row.rowNumber, row.itemId, row.manufacturer, row.lotNumber, row.manufacturedOn, row.originalExpiresAt, eventId])
          for (const pack of row.packaging) {
            const position = randomUUID()
            await placePackage(tx, org, lot.id, row.locationId, position, { ...pack, handlingUnitId: randomUUID() })
            await tx.query(`INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity)
              VALUES ($1,$2,$3,$4,'opening_inventory',$5)`, [org, randomUUID(), position, eventId, pack.quantity])
            await tx.query('INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,$3)',
              [org, position, 'opening_' + row.quality])
          }
        }
        return { status: 201, body: { confirmationId: eventId } }
      })
    }, { bindWebSession: true })
    return reply.code(result.status).send(result.body)
  })
}
