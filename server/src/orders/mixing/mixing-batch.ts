import type { PoolClient } from 'pg'
import type { OrderPlan, Requirements } from '../../documents/order-planning.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { assignedOperator } from '../operation-assignments.js'

// A proposal or its ACK never supplies this link. currentBatch is pinned to the start.
export type BatchFacts = {
  id: string; startVersion: string; closed: boolean
  effective: { version: string; requirements: Requirements | null }
  transition?: {
    eventId: string; operationId: string; startAuthorizationId: string; baseVersionId: string; proposalId: string
    field: 'nextInstruction' | 'viscosityTarget'
    viscosity: { measurementId: string; correctionId: string | null } | null
  }
}

export function matchesRequirements(batch: BatchFacts, operationId: string) {
  const { transition, startVersion, effective } = batch
  if (startVersion === effective.version) return !transition
  return !!transition?.eventId && transition.operationId === operationId && transition.startAuthorizationId === batch.id &&
    transition.baseVersionId === startVersion && transition.proposalId === effective.version &&
    (transition.field === 'nextInstruction' || (transition.field === 'viscosityTarget' && !transition.viscosity))
}

export async function currentBatch(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const org = actor.org_id
  const { rows: [batch] } = await tx.query<{ id: string; startVersion: string; effectiveVersion: string; closed: boolean; stage: string; route: OrderPlan["route"]; requirements: Requirements | null }>(`
    SELECT a.id, o.stage, c.event_id IS NOT NULL AS closed, a.order_version_id AS "startVersion",
      p.approved_version_id AS "effectiveVersion",
      started.snapshot #> '{plan,route}' AS route, v.snapshot #> '{plan,requirements}' AS requirements
    FROM start_authorizations a
    LEFT JOIN closed_operations c ON (c.org_id,c.operation_id)=(a.org_id,a.operation_id)
    JOIN production_order_versions started ON (started.org_id,started.order_id,started.id)=(a.org_id,a.order_id,a.order_version_id)
    JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
    JOIN production_orders p ON (p.org_id,p.id)=(a.org_id,a.order_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(p.org_id,p.id,p.approved_version_id)
      AND p.current_version_id=v.id AND NOT v.proposal
      -- Until a signed transition exists, only the startup version can be effective.
      AND v.id=a.order_version_id
    WHERE (a.org_id,a.operation_id)=($1,$2) AND a.used_at IS NOT NULL AND p.status='approved'
      AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
        WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(o.org_id,o.workshop_id,$4)))`,
  [org, operationId, actor.role === 'chief', actor.employee_id])
  if (!batch) return fail(404, 'not_found', 'Начатый замес не найден')
  const { effectiveVersion, requirements, ...start } = batch
  return { ...start, effective: { version: effectiveVersion, requirements } }
}

export async function checkJournalAccess(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const missing = () => fail(404, 'not_found', 'Начатый замес не найден')
  if (actor.role === 'operator') {
    if (!await assignedOperator(tx, actor, operationId)) return missing()
  } else if (actor.role !== 'chief' && actor.role !== 'supervisor') {
    return fail(403, 'permission_denied', 'Недостаточно полномочий для просмотра измерений')
  }
}

// Called inside the idempotent command, after replay lookup, under the organization write lock.
export async function requireOpenMix(tx: PoolClient, org: string, operationId: string, fail: RouteAccess['fail']) {
  if ((await tx.query('SELECT 1 FROM closed_operations WHERE (org_id,operation_id)=($1,$2)', [org, operationId])).rowCount) {
    return fail(409, 'version_stale', 'Операция закрыта. Для исправления требуется отдельное разрешение')
  }
}
