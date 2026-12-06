import type { PoolClient } from 'pg'
import { audit, canonicalJson, uuidPattern } from '../db.js'
import { stageGraphIssue } from '../documents/order-planning.js'
import type { StageDependency } from '../documents/order-planning.js'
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
  order: { id: string; versionId: string; stages: string[]; stageDependencies: StageDependency[] },
  proposed: RouteOperation[], fail: RouteAccess['fail'],
) {
  const { org_id: org, employee_id: author } = actor
  const { id, versionId, stages, stageDependencies } = order
  const operations = proposed.map(operation => ({
    stage: operation.stage,
    operationId: operation.operationId.toLowerCase(),
    workshopId: operation.workshopId.toLowerCase(),
    predecessorIds: operation.predecessorIds.map(predecessor => predecessor.toLowerCase()).sort(),
  })).sort((a, b) => a.operationId.localeCompare(b.operationId))
  const byId = new Map(operations.map(operation => [operation.operationId, operation.stage]))
  const byStage = new Map(operations.map(operation => [operation.stage, operation]))
  if (byId.size !== operations.length || byStage.size !== operations.length || operations.length !== stages.length ||
      !stages.every(stage => byStage.has(stage))) {
    return fail(400, 'invalid_request', 'Маршрут должен содержать каждую утверждённую стадию ровно один раз')
  }
  const submitted = operations.flatMap(operation => operation.predecessorIds.map(predecessor => ({
    predecessor: byId.get(predecessor) ?? '', successor: operation.stage,
  })))
  const issue = stageGraphIssue(stages, submitted)
  if (issue) return fail(400, 'invalid_request', issue)
  for (const { predecessor, successor } of stageDependencies) {
    if (!byStage.get(successor)!.predecessorIds.includes(byStage.get(predecessor)!.operationId)) {
      return fail(400, 'invalid_request', 'В маршруте отсутствует обязательная зависимость стадий', { predecessor, successor })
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

export async function issueRouteOperation(tx: PoolClient, actor: AuthorizedActor, order: string, version: string,
  operation: string, fail: RouteAccess['fail'],
) {
  const org = actor.org_id
  const keys = [org, order, version, operation]
  const planned = (await tx.query<{ workshopId: string; hasPredecessors: boolean }>(`
    SELECT o.workshop_id AS "workshopId", EXISTS (
      SELECT 1 FROM operation_dependencies d
      WHERE (d.org_id,d.order_id,d.order_version_id,d.successor_id)=(o.org_id,o.order_id,o.order_version_id,o.id)
    ) AS "hasPredecessors"
    FROM operations o WHERE (o.org_id,o.order_id,o.order_version_id,o.id)=($1,$2,$3,$4)`, keys)).rows[0]
  if (!planned) return fail(409, 'version_stale', 'Операция должна входить в подтверждённый маршрут текущей версии ПЗ')
  if (planned.hasPredecessors) return fail(409, 'version_stale', 'В этом срезе доступны начальные операции маршрута')

  const inserted = await tx.query(`
    INSERT INTO operation_issues (org_id,order_id,order_version_id,operation_id,author_id) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (operation_id) DO NOTHING`, [...keys, actor.employee_id])
  if (inserted.rowCount) {
    await audit(tx, org, 'production_order_operation_issued', { actor: actor.employee_id, device: actor.device_id,
      detail: { orderId: order, versionId: version, operationId: operation, workshopId: planned.workshopId } })
  }
  const { authorId, issuedAt } = (await tx.query<{ authorId: string; issuedAt: Date }>(`
    SELECT author_id AS "authorId", at AS "issuedAt" FROM operation_issues
    WHERE (org_id,order_id,order_version_id,operation_id)=($1,$2,$3,$4)`, keys)).rows[0]
  return { orderId: order, versionId: version, operationId: operation, workshopId: planned.workshopId, authorId, issuedAt }
}

export async function workshopQueue(tx: PoolClient, actor: AuthorizedActor, workshop: string,
  filter: { orderId?: string; own?: true }, fail: RouteAccess['fail'],
) {
  const visible = await tx.query(`
    SELECT 1 FROM workshops w WHERE (w.org_id,w.id)=($1,$2)
      AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
        WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(w.org_id,w.id,$4)))`,
  [actor.org_id, workshop, actor.role === 'chief', actor.employee_id])
  if (!visible.rowCount) return fail(404, 'not_found', 'Участок не найден')

  const { rows } = await tx.query<{ operationId: string }>(`
    SELECT o.id AS "operationId", o.order_id AS "orderId", o.order_version_id AS "versionId",
      o.workshop_id AS "workshopId", o.stage, 'planned' AS status
    FROM operations o
    JOIN operation_issues i ON (i.org_id,i.order_id,i.order_version_id,i.operation_id)=(o.org_id,o.order_id,o.order_version_id,o.id)
    JOIN production_orders p ON (p.org_id,p.id,p.current_version_id,p.approved_version_id)=
      (o.org_id,o.order_id,o.order_version_id,o.order_version_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(p.org_id,p.id,p.approved_version_id)
    WHERE (o.org_id,o.workshop_id)=($1,$2) AND p.status='approved' AND ($3::uuid IS NULL OR o.order_id=$3)
      AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM operation_assignments a
        WHERE (a.org_id,a.order_id,a.order_version_id,a.operation_id,a.employee_id)=
          (o.org_id,o.order_id,o.order_version_id,o.id,$4)))
    ORDER BY CASE WHEN $4::uuid IS NULL THEN
      CASE v.snapshot #>> '{plan,priority}' WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END
    END, o.id`, [actor.org_id, workshop, filter.orderId ?? null, filter.own ? actor.employee_id : null])
  return rows
}
