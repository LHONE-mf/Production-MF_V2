import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { audit } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

type QueueRow = {
  operationId: string; orderId: string; versionId: string; workshopId: string; stage: string; status: 'planned';
  versionError?: { severity: string; permitted: boolean; started: boolean }
  priority: number | null; position: string; revision: string | null;
}

export function queueEntry({ priority, position, revision, versionError, ...entry }: QueueRow) {
  return versionError ? { ...entry, versionError } : entry
}

export function queueRevision(workshop: string, rows: QueueRow[]) {
  return createHash('sha256').update(JSON.stringify([
    workshop, rows.map(row => [row.operationId, row.versionId, row.revision]),
  ])).digest('hex')
}

const issuedOperations = `FROM operations o
    JOIN operation_issues i ON (i.org_id,i.order_id,i.order_version_id,i.operation_id)=(o.org_id,o.order_id,o.order_version_id,o.id)
    JOIN production_orders p ON (p.org_id,p.id,p.current_version_id,p.approved_version_id)=
      (o.org_id,o.order_id,o.order_version_id,o.order_version_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(p.org_id,p.id,p.approved_version_id)
      AND p.status='approved' AND NOT EXISTS (SELECT 1 FROM closed_operations c WHERE (c.org_id,c.operation_id)=(o.org_id,o.id))`

// Same membership projection for the personal endpoint, critical pull and one batch of connected sessions.
export async function workshopScope(tx: PoolClient, actors: AuthorizedActor[], workshop?: string) {
  const viewers = actors.filter(a => a.role === 'operator' || a.role === 'supervisor')
  type Warning = { operationId: string; orderId: string; severity: string; permitted: boolean }
  const result = new Map(viewers.map(a => [a.id, {
    assignmentIds: a.role === 'operator' ? [] as string[] : undefined, mixErrors: [] as Warning[],
  }]))
  if (!viewers.length) return result
  const { rows } = await tx.query<{ session: string; operation: string; warning: Warning | null }>(`
    SELECT viewer.session, o.id AS operation,
      CASE WHEN e.id IS NOT NULL THEN jsonb_build_object('operationId',o.id,'orderId',o.order_id,
        'severity',e.severity,'permitted',e.permitted) END AS warning
    ${issuedOperations}
    LEFT JOIN current_mix_errors e ON (e.org_id,e.order_id,e.operation_id)=(o.org_id,o.order_id,o.id)
      AND e.start_id IS NOT NULL
    LEFT JOIN current_operation_assignments a ON (a.org_id,a.order_id,a.order_version_id,a.operation_id)=
      (o.org_id,o.order_id,o.order_version_id,o.id)
    JOIN employee_workshops ew ON (ew.org_id,ew.workshop_id)=(o.org_id,o.workshop_id)
    JOIN unnest($1::uuid[], $2::uuid[], $3::uuid[], $5::boolean[]) viewer(session,org,employee,master)
      ON (viewer.org,viewer.employee)=(ew.org_id,ew.employee_id)
    WHERE ($4::uuid IS NULL OR o.workshop_id=$4)
      AND CASE WHEN viewer.master THEN e.id IS NOT NULL
        ELSE a.employee_id=viewer.employee OR viewer.employee=ANY(a.crew_employee_ids) END
    ORDER BY o.id`, [viewers.map(a => a.id), viewers.map(a => a.org_id), viewers.map(a => a.employee_id),
    workshop, viewers.map(a => a.role === 'supervisor')])
  for (const row of rows) {
    const scope = result.get(row.session)!
    scope.assignmentIds?.push(row.operation)
    if (row.warning) scope.mixErrors.push(row.warning)
  }
  return result
}

export async function requireWorkshop(tx: PoolClient, actor: AuthorizedActor, workshop: string,
  fail: RouteAccess['fail'],
) {
  const visible = await tx.query(`
    SELECT 1 FROM workshops w WHERE (w.org_id,w.id)=($1,$2)
      AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
        WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(w.org_id,w.id,$4)))`,
  [actor.org_id, workshop, actor.role === 'chief', actor.employee_id])
  if (!visible.rowCount) return fail(404, 'not_found', 'Участок не найден')
}

export async function workshopQueue(tx: PoolClient, actor: AuthorizedActor, workshop: string,
  filter: { orderId?: string }, fail: RouteAccess['fail'],
) {
  await requireWorkshop(tx, actor, workshop, fail)
  const { rows } = await tx.query<QueueRow>(`
    SELECT o.id AS "operationId", o.order_id AS "orderId", o.order_version_id AS "versionId",
      o.workshop_id AS "workshopId", o.stage, 'planned' AS status,
      CASE v.snapshot #>> '{plan,priority}' WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END AS priority,
      (SELECT jsonb_build_object('severity',e.severity,'permitted',e.permitted AND e.operation_id=o.id,
          'started',e.start_id IS NOT NULL AND e.operation_id=o.id)
        FROM current_mix_errors e WHERE (e.org_id,e.order_id)=(o.org_id,o.order_id)) AS "versionError",
      COALESCE(r.position, o.id) AS position, r.revision
    ${issuedOperations}
    LEFT JOIN LATERAL (
      SELECT CASE WHEN r.first_operation_id=o.id THEN r.first_position ELSE r.second_position END AS position, r.revision
      FROM workshop_queue_reorders r
      WHERE (r.org_id,r.workshop_id)=(o.org_id,o.workshop_id)
        AND o.id IN (r.first_operation_id,r.second_operation_id)
      ORDER BY r.revision DESC LIMIT 1
    ) r ON true
    WHERE (o.org_id,o.workshop_id)=($1,$2) AND ($3::uuid IS NULL OR o.order_id=$3)
    ORDER BY priority, COALESCE(r.position, o.id)`,
  [actor.org_id, workshop, filter.orderId ?? null])
  return rows
}

export async function swapQueuePositions(tx: PoolClient, actor: AuthorizedActor, workshop: string,
  first: QueueRow, second: QueueRow, reason: string,
) {
  // The organization write lock serializes allocating revisions and exchanging position keys.
  await tx.query(`
    INSERT INTO workshop_queue_reorders
      (org_id,workshop_id,revision,first_operation_id,second_operation_id,first_position,second_position)
    SELECT $1,$2,COALESCE(MAX(revision),0)+1,$3,$4,$5,$6 FROM workshop_queue_reorders
    WHERE (org_id,workshop_id)=($1,$2)`,
  [actor.org_id, workshop, first.operationId, second.operationId, second.position, first.position])
  await audit(tx, actor.org_id, 'workshop_queue_reordered', {
    actor: actor.employee_id, device: actor.device_id, reason,
    detail: { workshopId: workshop, operationIds: [first.operationId, second.operationId],
      versionIds: [first.versionId, second.versionId] },
  })
}
