import type { PoolClient } from 'pg'
import { audit, canonicalJson, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

type RouteOperation = { operationId: string; workshopId: string; stage: string; predecessorIds: string[] }
type Confirmation = { versionId: string; operations: RouteOperation[]; authorId: string; at: string }

const uuid = { type: 'string', pattern: uuidPattern }
export const routeConfirmationSchema = {
  type: 'object', additionalProperties: false, required: ['baseVersionId', 'operations', 'selectedInputs'],
  properties: {
    baseVersionId: uuid,
    operations: {
      type: 'array', minItems: 1, maxItems: 20,
      items: {
        type: 'object', additionalProperties: false, required: ['operationId', 'workshopId', 'stage', 'predecessorIds'],
        properties: {
          operationId: uuid,
          workshopId: uuid,
          stage: { type: 'string', minLength: 1, maxLength: 80 },
          predecessorIds: { type: 'array', items: uuid, maxItems: 19 },
        },
      },
    },
    selectedInputs: { type: 'array', maxItems: 0 },
  },
}

export type RouteConfirmationInput = { baseVersionId: string; operations: RouteOperation[]; selectedInputs: [] }

export async function confirmedRoute(tx: PoolClient, org: string, order: string, version: string) {
  return (await tx.query<Confirmation>(`
    SELECT r.version_id AS "versionId", r.author_id AS "authorId", r.at,
      (SELECT jsonb_agg(jsonb_build_object(
        'operationId', o.id, 'workshopId', o.workshop_id, 'stage', o.stage,
        'predecessorIds', COALESCE((SELECT jsonb_agg(d.predecessor_id ORDER BY d.predecessor_id)
          FROM operation_dependencies d
          WHERE (d.org_id,d.order_id,d.order_version_id,d.successor_id)=(o.org_id,o.order_id,o.order_version_id,o.id)
        ), '[]')
      ) ORDER BY o.id) FROM operations o WHERE (o.org_id,o.order_id,o.order_version_id)=(r.org_id,r.order_id,r.version_id)
      ) AS operations
    FROM route_confirmations r WHERE (r.org_id,r.order_id,r.version_id)=($1,$2,$3)`, [org, order, version])).rows[0]
}

export async function confirmRoute(tx: PoolClient, actor: AuthorizedActor,
  order: { id: string; versionId: string; cardVersionId: string | null; stages: string[] },
  proposed: RouteOperation[], fail: RouteAccess['fail'],
) {
  const { org_id: org, employee_id: author } = actor
  const { id, versionId, stages } = order
  const operations = proposed.map(operation => ({
    stage: operation.stage,
    operationId: operation.operationId.toLowerCase(),
    workshopId: operation.workshopId.toLowerCase(),
    predecessorIds: operation.predecessorIds.map(predecessor => predecessor.toLowerCase()).sort(),
  })).sort((a, b) => a.operationId.localeCompare(b.operationId))
  const rank = new Map(stages.map((stage, index) => [stage, index]))
  const byId = new Map(operations.map(operation => [operation.operationId, rank.get(operation.stage)]))
  const usedStages = new Set(operations.map(operation => operation.stage))
  if (byId.size !== operations.length || usedStages.size !== stages.length || !stages.every(stage => usedStages.has(stage)) ||
      usedStages.size !== operations.length) {
    return fail(400, 'invalid_request', 'Маршрут должен содержать каждую утверждённую стадию ровно один раз')
  }
  // The approved stage sequence is a topological order, so only forward edges are valid.
  for (const operation of operations) {
    const predecessors = operation.predecessorIds
    const index = rank.get(operation.stage)!
    if (new Set(predecessors).size !== predecessors.length ||
        predecessors.some(predecessor => (byId.get(predecessor) ?? Infinity) >= index)) {
      return fail(400, 'invalid_request', 'Зависимости должны связывать стадии этого маршрута в утверждённом порядке')
    }
  }
  // Phase I defines this edge only for its synthetic card. Other approved snapshots contain stage names, not required edges.
  if (order.cardVersionId) {
    const synthetic = await tx.query(`
      SELECT 1 FROM tech_card_versions v JOIN tech_cards c ON (c.org_id,c.id)=(v.org_id,v.card_id)
      WHERE (v.org_id,v.id,lower(c.code))=($1,$2,'synthetic-raw-route')`, [org, order.cardVersionId])
    if (synthetic.rowCount) {
      const mix = operations.find(operation => operation.stage === 'Учебный замес')
      const control = operations.find(operation => operation.stage === 'Контроль результата')
      if (!mix || !control?.predecessorIds.includes(mix.operationId)) {
        return fail(400, 'invalid_request', 'Учебный маршрут требует зависимости «Учебный замес → Контроль результата»')
      }
    }
  }
  const current = await confirmedRoute(tx, org, id, versionId)
  if (current) {
    if (canonicalJson(current.operations) !== canonicalJson(operations)) {
      return fail(409, 'version_stale', 'Маршрут этой версии ПЗ уже подтверждён')
    }
    return
  }

  const workshops = [...new Set(operations.map(operation => operation.workshopId))]
  const allowed = await tx.query('SELECT 1 FROM workshops WHERE org_id=$1 AND id=ANY($2::uuid[])', [org, workshops])
  if (allowed.rowCount !== workshops.length) return fail(403, 'permission_denied', 'Участок недоступен в организации ПЗ')

  await tx.query('INSERT INTO route_confirmations (org_id,order_id,version_id,author_id) VALUES ($1,$2,$3,$4)',
    [org, id, versionId, author])
  const rows = JSON.stringify(operations)
  const saved = await tx.query(`
    INSERT INTO operations (org_id,order_id,order_version_id,id,workshop_id,stage)
    SELECT $1,$2,$3,"operationId","workshopId",stage FROM jsonb_to_recordset($4)
      AS o("operationId" uuid,"workshopId" uuid,stage text)
    ORDER BY "operationId"
    ON CONFLICT (id) DO NOTHING`, [org, id, versionId, rows])
  if (saved.rowCount !== operations.length) return fail(409, 'version_stale', 'Идентификатор операции уже использован')
  await tx.query(`
    INSERT INTO operation_dependencies (org_id,order_id,order_version_id,predecessor_id,successor_id)
    SELECT $1,$2,$3,predecessor,o."operationId" FROM jsonb_to_recordset($4)
      AS o("operationId" uuid,"predecessorIds" uuid[])
    CROSS JOIN LATERAL unnest(o."predecessorIds") AS predecessor`, [org, id, versionId, rows])
  await audit(tx, org, 'production_order_route_confirmed', { actor: author, device: actor.device_id,
    detail: { orderId: id, versionId } })
}
