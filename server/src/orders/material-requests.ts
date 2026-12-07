import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, uuidPattern } from '../db.js'
import { workshopMaterialShortfall } from '../inventory.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

type Material = { itemId: string; quantity: string; unit: string }
type Context = { orderId: string; versionId: string; operationId: string; workshopId: string; materials: Material[] }
type Receipt = { authorId: string; at: Date; materials: Material[] }
const uuid = { type: 'string', pattern: uuidPattern }

export function registerMaterialRequests(api: FastifyInstance, { withAccess, command, fail }: RouteAccess,
  resolve: (tx: PoolClient, org: string, orderId: string, employeeId: string) => Promise<Context>,
) {
  const path = '/production-orders/:orderId/material-request'
  const params = { type: 'object', required: ['orderId'], properties: { orderId: uuid } }
  async function preparation(tx: PoolClient, actor: AuthorizedActor, orderId: string) {
    if (actor.role !== 'supervisor') return fail(403, 'permission_denied', 'Запрос отправляет мастер участка')
    return resolve(tx, actor.org_id, orderId, actor.employee_id)
  }

  function result({ orderId, versionId, operationId, workshopId }: Context, receipt: Receipt) {
    return { orderId, versionId, operationId, workshopId, ...receipt }
  }

  async function recorded(tx: PoolClient, org: string, operation: string) {
    return (await tx.query<Receipt>(`
      SELECT author_id AS "authorId", at, materials FROM material_requests WHERE (org_id,operation_id)=($1,$2)`,
    [org, operation])).rows[0]
  }

  api.get<{ Params: { orderId: string } }>(path, { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      const context = await preparation(tx, actor, request.params.orderId.toLowerCase())
      const receipt = await recorded(tx, actor.org_id, context.operationId)
      if (!receipt) return fail(404, 'not_found', 'Запрос материалов не найден')
      return result(context, receipt)
    }))

  api.post<{ Params: { orderId: string }; Body: { baseVersionId: string } }>(path, {
    schema: { params, body: { type: 'object', additionalProperties: false, required: ['baseVersionId'],
      properties: { baseVersionId: uuid } } },
  }, async (request, reply) => {
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const org = actor.org_id
      const context = await preparation(tx, actor, request.params.orderId.toLowerCase())
      const { orderId, versionId, operationId, workshopId } = context
      if (versionId !== request.body.baseVersionId.toLowerCase()) {
        return fail(409, 'version_stale', 'Нужна текущая утверждённая версия ПЗ')
      }
      return command(tx, request, org, actor.employee_id, 'material_request_create', [orderId, versionId], async () => {
        if (await recorded(tx, org, operationId)) {
          return fail(409, 'material_request_exists', 'Первый запрос для этой операции уже отправлен')
        }
        const balance = await workshopMaterialShortfall(tx, org, workshopId, context.materials)
        const materials = balance.filter(row => row.shortfallQuantity !== '0').map(row =>
          ({ itemId: row.itemId, unit: row.unit, quantity: row.shortfallQuantity }))
        if (!materials.length) return fail(409, 'no_material_shortfall', 'Доступный остаток покрывает потребность')
        const { rows: [receipt] } = await tx.query<Receipt>(`
          INSERT INTO material_requests (org_id,order_id,order_version_id,operation_id,author_id,materials)
          VALUES ($1,$2,$3,$4,$5,$6) RETURNING author_id AS "authorId", at, materials`,
        [org, orderId, versionId, operationId, actor.employee_id, JSON.stringify(materials)])
        await audit(tx, org, 'material_request_created', { actor: actor.employee_id, device: actor.device_id,
          detail: { orderId, versionId, operationId, workshopId } })
        return { status: 201, body: result(context, receipt) }
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}
