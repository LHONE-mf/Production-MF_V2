import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import type { RouteAccess } from './identity/route-access.js'
import { audit, uuidPattern } from './db.js'

const kinds = ['raw', 'material', 'intermediate', 'finished'] as const
const warehouseKinds = ['raw', 'material'] as const
const text = (maxLength: number) => ({
  type: 'string', minLength: 1, maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$',
})
const itemFields = {
  itemId: { type: 'string', pattern: uuidPattern },
  sku: text(80),
  name: text(160),
  kind: { type: 'string', enum: kinds },
  unit: text(32),
}
const itemSchema = { type: 'object', properties: itemFields, required: Object.keys(itemFields), additionalProperties: false }
export const proposedItemsSchema = { type: 'array', items: itemSchema, maxItems: 16 }

export type CatalogItem = { itemId: string; sku: string; name: string; kind: typeof kinds[number]; unit: string }

export function normalizeItem(item: CatalogItem): CatalogItem {
  return {
    itemId: item.itemId.toLowerCase(), sku: item.sku.trim(), name: item.name.trim(), kind: item.kind, unit: item.unit.trim(),
  }
}

const columns = 'id AS "itemId", sku, name, kind, unit'
const catalogRoles = ['chief', 'technologist', 'warehouse', 'qa']

export function registerCatalog(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
  const denied = () => fail(403, 'permission_denied', 'Недостаточно полномочий')
  api.get('/items', request => withAccess(request, 'read', 'catalog', async (tx, access) => {
    if (!catalogRoles.includes(access.role)) return denied()
    const limited = access.role === 'warehouse' || access.role === 'qa'
    const items = await tx.query<CatalogItem>(`
      SELECT ${columns} FROM items
      WHERE org_id=$1 AND (NOT $2::boolean OR kind IN ('raw','material'))
      ORDER BY lower(sku), id`, [access.org_id, limited])
    return { scopeRevision: Number(access.access_revision), asOf: new Date().toISOString(), items: items.rows }
  }))

  api.post<{ Body: CatalogItem }>('/items', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    schema: { body: { ...itemSchema, properties: { ...itemFields, kind: { type: 'string', enum: warehouseKinds } } } },
  }, async (request, reply) => {
    const outcome = await withAccess(request, 'write', 'active', async (tx, access) => {
      if (access.role !== 'warehouse') return denied()
      const assigned = await tx.query(
        'SELECT 1 FROM employee_workshops WHERE org_id=$1 AND employee_id=$2 LIMIT 1', [access.org_id, access.employee_id],
      )
      if (!assigned.rowCount) return denied()
      const item = normalizeItem(request.body)
      const identity = [item.itemId, item.sku, item.name, item.kind, item.unit]
      return command(tx, request, access.org_id, access.employee_id, 'warehouse_item_create', identity, async () => {
        const inserted = await tx.query<CatalogItem>(`
          INSERT INTO items (org_id, id, sku, name, kind, unit, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING ${columns}`,
        [access.org_id, ...identity, access.employee_id])
        if (inserted.rows[0]) {
          await audit(tx, access.org_id, 'warehouse_item_created', {
            actor: access.employee_id, device: access.device_id, detail: { itemId: item.itemId },
          })
          return { status: 201, body: inserted.rows[0] }
        }
        const row = (await tx.query<CatalogItem & { created_by: string }>(
          `SELECT ${columns}, created_by FROM items WHERE org_id=$1 AND id=$2`, [access.org_id, item.itemId],
        )).rows[0]
        if (row?.created_by === access.employee_id && row.sku === item.sku && row.name === item.name &&
            row.kind === item.kind && row.unit === item.unit) {
          return { status: 201, body: item }
        }
        return fail(409, 'item_conflict', 'Этот артикул или идентификатор уже используется')
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}

export async function publishOrderItems(
  tx: PoolClient, org: string, actor: string, items: CatalogItem[], fail: RouteAccess['fail'],
) {
  for (const item of items) {
    const inserted = await tx.query(`
      INSERT INTO items (org_id,id,sku,name,kind,unit,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT DO NOTHING RETURNING id`, [org, item.itemId, item.sku, item.name, item.kind, item.unit, actor])
    if (!inserted.rowCount) {
      return fail(409, 'item_conflict', 'Артикул или идентификатор проектной позиции уже используется', {
        itemId: item.itemId, sku: item.sku,
      })
    }
  }
}
