import type { PoolClient } from 'pg'
import type { OrderPlan, Requirements } from '../../documents/order-planning.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { assignedOperator } from '../operation-assignments.js'

export async function currentBatch(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const org = actor.org_id
  const { rows: [batch] } = await tx.query<{ id: string; version: string; route: OrderPlan["route"]; requirements: Requirements | null }>(`
    SELECT a.id, a.order_version_id AS version, v.snapshot #> '{plan,route}' AS route, v.snapshot #> '{plan,requirements}' AS requirements
    FROM start_authorizations a
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(a.org_id,a.order_id,a.order_version_id)
    JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
    JOIN production_orders p ON (p.org_id,p.id,p.current_version_id,p.approved_version_id)=
      (a.org_id,a.order_id,a.order_version_id,a.order_version_id)
    WHERE (a.org_id,a.operation_id)=($1,$2) AND a.used_at IS NOT NULL AND p.status='approved'
      AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
        WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(o.org_id,o.workshop_id,$4)))`,
  [org, operationId, actor.role === 'chief', actor.employee_id])
  if (!batch) return fail(404, 'not_found', 'Начатый замес не найден')
  return batch
}

export async function checkJournalAccess(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const missing = () => fail(404, 'not_found', 'Начатый замес не найден')
  if (actor.role === 'operator') {
    if (!await assignedOperator(tx, actor, operationId)) return missing()
  } else if (actor.role !== 'chief' && actor.role !== 'supervisor') {
    return fail(403, 'permission_denied', 'Недостаточно полномочий для просмотра измерений')
  }
}
