import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

const path = '/operations/:operationId/assignment'
const uuid = { type: 'string', pattern: uuidPattern }
const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'], additionalProperties: false }
type Params = { operationId: string }
type IssuedOperation = { orderId: string; versionId: string; workshopId: string; stage: string }
type Assignment = { employeeId: string; authorId: string; reason: string | null; assignedAt: Date; revision: number }
const assignmentFields = `employee_id AS "employeeId", author_id AS "authorId", reason, at AS "assignedAt", revision`

export function registerOperationAssignments(api: FastifyInstance, { withAccess, command, fail }: RouteAccess,
  routeRequirements: (tx: PoolClient, org: string, orderId: string, versionId: string) => Promise<unknown>,
) {
  async function issuedOperation(tx: PoolClient, actor: AuthorizedActor, operationId: string) {
    if (actor.role !== 'chief' && actor.role !== 'supervisor') {
      return fail(403, 'permission_denied', 'Назначениями управляет начальник или мастер участка')
    }
    const operation = (await tx.query<IssuedOperation>(`
      SELECT o.order_id AS "orderId", o.order_version_id AS "versionId", o.workshop_id AS "workshopId", o.stage
      FROM operations o JOIN operation_issues i ON (i.org_id,i.operation_id)=(o.org_id,o.id)
      WHERE (o.org_id,o.id)=($1,$2)
        AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
          WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(o.org_id,o.workshop_id,$4)))
        AND NOT EXISTS (SELECT 1 FROM operation_dependencies d
          WHERE (d.org_id,d.order_id,d.order_version_id,d.successor_id)=(o.org_id,o.order_id,o.order_version_id,o.id))`,
    [actor.org_id, operationId, actor.role === 'chief', actor.employee_id])).rows[0]
    return operation ?? fail(404, 'not_found', 'Выданная начальная операция не найдена')
  }

  async function currentAssignment(tx: PoolClient, org: string, operationId: string): Promise<Assignment | undefined> {
    return (await tx.query<Assignment>(`
      SELECT ${assignmentFields} FROM current_operation_assignments WHERE (org_id,operation_id)=($1,$2)`,
    [org, operationId])).rows[0]
  }

  async function requireEligibleOperator(tx: PoolClient, org: string, workshop: string, employeeId: string) {
    const eligible = await tx.query(`
      SELECT 1 FROM employees e JOIN employee_workshops ew ON (ew.org_id,ew.employee_id)=(e.org_id,e.id)
      WHERE (e.org_id,e.id,ew.workshop_id)=($1,$2,$3) AND e.role='operator' AND e.blocked_at IS NULL`,
    [org, employeeId, workshop])
    if (!eligible.rowCount) fail(403, 'permission_denied', 'Выберите действующего оператора этого участка')
  }

  api.post<{ Params: Params; Body: { employeeId: string; reason: string } }>(path, {
    schema: { params, body: { type: 'object', additionalProperties: false, required: ['employeeId', 'reason'],
      properties: { employeeId: uuid, reason: { type: 'string', maxLength: 500, pattern: '^[^\\u0000\\uD800-\\uDFFF]*$' } },
    } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const employeeId = request.body.employeeId.toLowerCase()
    const reason = request.body.reason.trim()
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const operation = await issuedOperation(tx, actor, operationId)
      if (!reason) return fail(400, 'invalid_request', 'Укажите причину назначения')
      const org = actor.org_id
      const { orderId, versionId, workshopId } = operation
      return command(tx, request, org, actor.employee_id, 'operation_assign', [operationId, employeeId, reason], async () => {
        await routeRequirements(tx, org, orderId, versionId)
        await requireEligibleOperator(tx, org, workshopId, employeeId)
        const inserted = await tx.query(`
          INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,reason)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (operation_id,revision) DO NOTHING`,
        [org, orderId, versionId, operationId, employeeId, actor.employee_id, reason])
        const current = await currentAssignment(tx, org, operationId)
        if (current?.revision !== 1 || current.employeeId !== employeeId || current.reason !== reason) {
          return fail(409, 'version_stale', 'Оператор уже назначен на эту операцию')
        }
        const { revision, ...assignment } = current
        if (inserted.rowCount) {
          await audit(tx, org, 'operation_assigned', { actor: actor.employee_id, employee: employeeId, device: actor.device_id,
            reason, detail: { operationId, orderId, versionId, workshopId } })
        }
        return { status: 200, body: { operationId, ...operation, status: 'planned', assignment } }
      })
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.get<{ Params: Params }>(path, { schema: { params } }, request => withAccess(request, 'read', 'active', async (tx, actor) => {
    const operationId = request.params.operationId.toLowerCase()
    const { orderId, versionId } = await issuedOperation(tx, actor, operationId)
    await routeRequirements(tx, actor.org_id, orderId, versionId)
    const assignment = await currentAssignment(tx, actor.org_id, operationId)
    if (!assignment) return fail(404, 'not_found', 'Текущее назначение не найдено')
    return { employeeId: assignment.employeeId, revision: assignment.revision }
  }))

  api.patch<{ Params: Params; Body: { employeeId: string; baseRevision: number } }>(path, {
    schema: { params, body: { type: 'object', additionalProperties: false, required: ['employeeId', 'baseRevision'],
      properties: { employeeId: uuid, baseRevision: { type: 'integer', minimum: 1, maximum: 2147483647 } },
    } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const employeeId = request.body.employeeId.toLowerCase()
    const { baseRevision } = request.body
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const { orderId, versionId, workshopId } = await issuedOperation(tx, actor, operationId)
      const org = actor.org_id
      return command(tx, request, org, actor.employee_id, 'operation_reassign',
        [operationId, employeeId, baseRevision], async () => {
          await routeRequirements(tx, org, orderId, versionId)
          const current = await currentAssignment(tx, org, operationId)
          if (current?.revision !== baseRevision) {
            return fail(409, 'version_stale', 'Обновите текущее назначение операции')
          }
          if (current.employeeId === employeeId) {
            return fail(400, 'invalid_request', 'Выберите другого оператора')
          }
          await requireEligibleOperator(tx, org, workshopId, employeeId)
          const revision = baseRevision + 1
          const { rows: [assignment] } = await tx.query<Assignment>(`
            INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,revision)
            VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${assignmentFields}`,
          [org, orderId, versionId, operationId, employeeId, actor.employee_id, revision])
          await audit(tx, org, 'operation_reassigned', { actor: actor.employee_id, employee: employeeId, device: actor.device_id,
            detail: { operationId, orderId, versionId, workshopId, previousEmployeeId: current.employeeId, revision } })
          return { status: 200, body: { operationId, versionId, employeeId, revision,
            authorId: assignment.authorId, assignedAt: assignment.assignedAt } }
        })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}
