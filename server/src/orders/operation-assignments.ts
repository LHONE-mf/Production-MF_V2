import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'

const path = '/operations/:operationId/assignment'
const uuid = { type: 'string', pattern: uuidPattern }
const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'], additionalProperties: false }
type Params = { operationId: string }
type IssuedOperation = { orderId: string; versionId: string; workshopId: string; stage: string }
type Assignment = {
  employeeId: string | null; employeeIds: string[] | null; responsibleEmployeeId: string | null;
  authorId: string; reason: string | null; assignedAt: Date; revision: number;
}
type AssignmentInput = { reason: string } & (
  { employeeId: string } | { employeeIds: string[]; responsibleEmployeeId?: string }
)
type ReplacementInput = { baseRevision: number } & ({ employeeId: string } | { employeeIds: string[] })
const assignmentFields = `employee_id AS "employeeId", crew_employee_ids AS "employeeIds",
  responsible_employee_id AS "responsibleEmployeeId", author_id AS "authorId", reason, at AS "assignedAt", revision`
const reasonSchema = { type: 'string', maxLength: 500, pattern: '^[^\\u0000\\uD800-\\uDFFF]*$' }
const crewSchema = { type: 'array', minItems: 2, uniqueItems: true, items: uuid }

function assignmentSubject({ employeeId, employeeIds, responsibleEmployeeId }: Assignment) {
  return employeeId ? { employeeId } : {
    employeeIds, ...(responsibleEmployeeId ? { responsibleEmployeeId } : {}),
  }
}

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

  async function requireEligibleOperators(tx: PoolClient, org: string, workshop: string, employeeIds: string[]) {
    const eligible = await tx.query(`
      SELECT 1 FROM employees e JOIN employee_workshops ew ON (ew.org_id,ew.employee_id)=(e.org_id,e.id)
      WHERE (e.org_id,ew.workshop_id)=($1,$2) AND e.id=ANY($3::uuid[])
        AND e.role='operator' AND e.blocked_at IS NULL`,
    [org, workshop, employeeIds])
    if (eligible.rowCount !== employeeIds.length) fail(403, 'permission_denied', 'Выберите действующих операторов этого участка')
  }

  api.post<{ Params: Params; Body: AssignmentInput }>(path, {
    schema: { params, body: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['employeeId', 'reason'],
        properties: { employeeId: uuid, reason: reasonSchema } },
      { type: 'object', additionalProperties: false, required: ['employeeIds', 'reason'],
        properties: { employeeIds: crewSchema, responsibleEmployeeId: uuid, reason: reasonSchema } },
    ] } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const body = request.body
    const crew = 'employeeIds' in body
    const employeeIds = crew ? body.employeeIds.map(id => id.toLowerCase()).sort() : [body.employeeId.toLowerCase()]
    const employeeId = crew ? null : employeeIds[0]
    const crewIds = crew ? employeeIds : null
    const responsible = crew ? body.responsibleEmployeeId?.toLowerCase() ?? null : null
    const reason = body.reason.trim()
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const operation = await issuedOperation(tx, actor, operationId)
      if (!reason) return fail(400, 'invalid_request', 'Укажите причину назначения')
      if (crew && (new Set(employeeIds).size !== employeeIds.length || (responsible && !employeeIds.includes(responsible)))) {
        return fail(400, 'invalid_request', 'Укажите разных участников и ответственного из состава бригады')
      }
      const org = actor.org_id
      const { orderId, versionId, workshopId } = operation
      const fingerprint = employeeId ? [operationId, employeeId, reason] : [operationId, employeeIds, responsible, reason]
      return command(tx, request, org, actor.employee_id, 'operation_assign', fingerprint, async () => {
        await routeRequirements(tx, org, orderId, versionId)
        await requireEligibleOperators(tx, org, workshopId, employeeIds)
        const inserted = await tx.query(`
          INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,reason,
            crew_employee_ids,responsible_employee_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (operation_id,revision) DO NOTHING`,
        [org, orderId, versionId, operationId, employeeId, actor.employee_id, reason, crewIds, responsible])
        const current = await currentAssignment(tx, org, operationId)
        if (current?.revision !== 1 || current.employeeId !== employeeId || current.reason !== reason ||
            current.responsibleEmployeeId !== responsible || current.employeeIds?.join() !== crewIds?.join()) {
          return fail(409, 'version_stale', 'Операция уже назначена')
        }
        const subject = assignmentSubject(current)
        if (inserted.rowCount) {
          await audit(tx, org, 'operation_assigned', { actor: actor.employee_id, employee: employeeId, device: actor.device_id,
            reason, detail: { operationId, orderId, versionId, workshopId, ...(crew ? subject : {}) } })
        }
        return { status: 200, body: { operationId, ...operation, status: 'planned',
          assignment: { ...subject, authorId: current.authorId, reason: current.reason, assignedAt: current.assignedAt } } }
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
    return { ...assignmentSubject(assignment), revision: assignment.revision }
  }))

  const baseRevisionSchema = { type: 'integer', minimum: 1, maximum: 2147483647 }
  api.patch<{ Params: Params; Body: ReplacementInput }>(path, {
    schema: { params, body: { oneOf: [
      { type: 'object', additionalProperties: false, required: ['employeeId', 'baseRevision'],
        properties: { employeeId: uuid, baseRevision: baseRevisionSchema } },
      { type: 'object', additionalProperties: false, required: ['employeeIds', 'baseRevision'],
        properties: { employeeIds: crewSchema, baseRevision: baseRevisionSchema } },
    ] } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const body = request.body
    const crew = 'employeeIds' in body
    const employeeIds = crew ? body.employeeIds.map(id => id.toLowerCase()).sort() : [body.employeeId.toLowerCase()]
    const employeeId = crew ? null : employeeIds[0]
    const { baseRevision } = body
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const { orderId, versionId, workshopId } = await issuedOperation(tx, actor, operationId)
      const org = actor.org_id
      return command(tx, request, org, actor.employee_id, 'operation_reassign',
        [operationId, crew ? employeeIds : employeeId, baseRevision], async () => {
          await routeRequirements(tx, org, orderId, versionId)
          if ((await tx.query(`SELECT 1 FROM start_authorizations
            WHERE (org_id,operation_id)=($1,$2) AND used_at IS NOT NULL`, [org, operationId])).rowCount) {
            return fail(409, 'version_stale', 'Операция уже начата')
          }
          const current = await currentAssignment(tx, org, operationId)
          if (current?.revision !== baseRevision || crew !== Boolean(current.employeeIds)) {
            return fail(409, 'version_stale', 'Обновите текущее назначение операции')
          }
          if (crew && current.employeeIds) {
            const formerMembers = new Set(current.employeeIds)
            if (new Set(employeeIds).size !== employeeIds.length || employeeIds.length !== formerMembers.size ||
                employeeIds.filter(id => !formerMembers.has(id)).length !== 1) {
              return fail(400, 'invalid_request', 'Замените одного участника, сохранив численность бригады')
            }
            if (current.responsibleEmployeeId && !employeeIds.includes(current.responsibleEmployeeId)) {
              return fail(400, 'invalid_request', 'Сохраните действующего ответственного в составе бригады')
            }
          } else if (current.employeeId === employeeId) {
            return fail(400, 'invalid_request', 'Выберите другого оператора')
          }
          await requireEligibleOperators(tx, org, workshopId, employeeIds)
          const revision = baseRevision + 1
          const { rows: [assignment] } = await tx.query<Assignment>(`
            INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,revision,
              crew_employee_ids,responsible_employee_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${assignmentFields}`,
          [org, orderId, versionId, operationId, employeeId, actor.employee_id, revision,
            crew ? employeeIds : null, current.responsibleEmployeeId])
          const subject = assignmentSubject(assignment)
          await audit(tx, org, crew ? 'operation_crew_reassigned' : 'operation_reassigned', {
            actor: actor.employee_id, employee: employeeId, device: actor.device_id,
            detail: { operationId, orderId, versionId, workshopId, revision,
              ...(crew ? { previousRevision: current.revision, ...subject } : { previousEmployeeId: current.employeeId }) } })
          return { status: 200, body: { operationId, versionId, ...subject, revision,
            authorId: assignment.authorId, assignedAt: assignment.assignedAt } }
        })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}

export async function assignedOperator(tx: PoolClient, actor: AuthorizedActor, operationId: string) {
  const { rows: [assigned] } = await tx.query<{ revision: number; order_id: string; order_version_id: string }>(`
    SELECT a.revision,i.order_id,i.order_version_id
    FROM operation_issues i
    JOIN operations o ON (o.org_id,o.id)=(i.org_id,i.operation_id)
    JOIN current_operation_assignments a ON (a.org_id,a.operation_id)=(i.org_id,i.operation_id)
    JOIN employee_workshops ew ON (ew.org_id,ew.workshop_id)=(o.org_id,o.workshop_id)
    WHERE (i.org_id,i.operation_id,ew.employee_id)=($1,$2,$3)
      AND (a.employee_id=$3 OR $3=ANY(a.crew_employee_ids))`, [actor.org_id, operationId, actor.employee_id])
  return assigned
}
