import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { audit } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

type QueueRow = {
  operationId: string; orderId: string; versionId: string; workshopId: string; stage: string; status: 'planned';
  priority: number | null; position: string; revision: string | null;
}

export function queueEntry({ priority, position, revision, ...entry }: QueueRow) {
  return entry
}

export function queueRevision(workshop: string, rows: QueueRow[]) {
  return createHash('sha256').update(JSON.stringify([
    workshop, rows.map(row => [row.operationId, row.versionId, row.revision]),
  ])).digest('hex')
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

  const { rows } = await tx.query<QueueRow>(`
    SELECT o.id AS "operationId", o.order_id AS "orderId", o.order_version_id AS "versionId",
      o.workshop_id AS "workshopId", o.stage, 'planned' AS status,
      CASE WHEN $4::uuid IS NULL THEN
        CASE v.snapshot #>> '{plan,priority}' WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END
      END AS priority,
      COALESCE(r.position, o.id) AS position, r.revision
    FROM operations o
    JOIN operation_issues i ON (i.org_id,i.order_id,i.order_version_id,i.operation_id)=(o.org_id,o.order_id,o.order_version_id,o.id)
    JOIN production_orders p ON (p.org_id,p.id,p.current_version_id,p.approved_version_id)=
      (o.org_id,o.order_id,o.order_version_id,o.order_version_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(p.org_id,p.id,p.approved_version_id)
    LEFT JOIN LATERAL (
      SELECT CASE WHEN r.first_operation_id=o.id THEN r.first_position ELSE r.second_position END AS position, r.revision
      FROM workshop_queue_reorders r
      WHERE (r.org_id,r.workshop_id)=(o.org_id,o.workshop_id)
        AND o.id IN (r.first_operation_id,r.second_operation_id)
      ORDER BY r.revision DESC LIMIT 1
    ) r ON $4::uuid IS NULL
    WHERE (o.org_id,o.workshop_id)=($1,$2) AND p.status='approved' AND ($3::uuid IS NULL OR o.order_id=$3)
      AND NOT EXISTS (SELECT 1 FROM closed_operations c WHERE (c.org_id,c.operation_id)=(o.org_id,o.id))
      AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM current_operation_assignments a
        WHERE (a.org_id,a.order_id,a.order_version_id,a.operation_id)=
          (o.org_id,o.order_id,o.order_version_id,o.id)
          AND (a.employee_id=$4 OR $4=ANY(a.crew_employee_ids))))
    ORDER BY priority,
      CASE WHEN $4::uuid IS NULL THEN COALESCE(r.position, o.id) ELSE o.id END`,
  [actor.org_id, workshop, filter.orderId ?? null, filter.own ? actor.employee_id : null])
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
