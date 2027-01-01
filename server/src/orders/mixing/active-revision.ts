import type { PoolClient } from 'pg'
import type { OrderPlan } from '../../documents/order-planning.js'
import { canonicalJson } from '../../db.js'
import { missingIndicators } from './batch-facts.js'
import { readBatch } from './mixing-measurements.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { confirmedRoute } from '../route-confirmation.js'

export async function activeRevision(tx: PoolClient, org: string, order: string, version: string,
  operation: string, head: string, snapshot: { plan: OrderPlan }, fail: RouteAccess['fail']) {
  const { plan } = snapshot
  const stale = () => fail(409, 'version_stale', 'Проверьте версию, последнее предложение, маршрут и назначение замеса')
  const route = await confirmedRoute(tx, org, order, version)
  const batches = plan.route?.batches
  const next = route?.operations.find(o => o.predecessorIds.length === 1 && o.predecessorIds[0] === operation)
  if (!plan.route?.mixing || batches?.length !== 1 || batches[0].count !== 1 ||
      route?.operations.length !== 2 || !next || !route.operations.some(o =>
        o.operationId === operation && o.stage === plan.route?.mixingStage && !o.predecessorIds.length)) return stale()

  const { rows: [start] } = await tx.query<{ id: string }>(`
    SELECT a.id FROM start_authorizations a
    JOIN current_operation_assignments x ON (x.org_id,x.operation_id,x.employee_id,x.revision)=
      (a.org_id,a.operation_id,a.employee_id,a.assignment_revision)
    JOIN employees e ON (e.org_id,e.id)=(a.org_id,a.employee_id)
    JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
    JOIN employee_workshops w ON (w.org_id,w.employee_id,w.workshop_id)=(a.org_id,a.employee_id,o.workshop_id)
    WHERE (a.org_id,a.order_id,a.order_version_id,a.operation_id)=($1,$2,$3,$4)
      AND a.used_at IS NOT NULL AND e.role='operator' AND e.blocked_at IS NULL
      AND NOT EXISTS (SELECT FROM operation_version_applications WHERE org_id=$1 AND operation_id=$4)
      AND NOT EXISTS (SELECT FROM closed_operations WHERE org_id=$1 AND operation_id=$4)
      AND NOT EXISTS (SELECT FROM operation_issues WHERE org_id=$1 AND operation_id=$5)
      AND (SELECT id FROM production_order_versions WHERE org_id=$1 AND order_id=$2 ORDER BY version DESC LIMIT 1)=$6`,
  [org, order, version, operation, next.operationId, head])
  if (!start) return stale()
  const requirements = plan.requirements
  const successor = requirements?.operations?.find(o => o.stage === next.stage) ?? stale()
  const targets = requirements?.targets?.filter(t => t.mixingIndicator === 'viscosity')
  if (targets?.length !== 1) return stale()
  const viscosity = targets[0]

  function edit(input: { nextInstruction?: string; viscosityTarget?: string }) {
    if (input.nextInstruction !== undefined) {
      if (!input.nextInstruction.trim() || input.nextInstruction === successor.requirements) {
        return fail(400, 'invalid_request', 'Измените инструкцию')
      }
      successor.requirements = input.nextInstruction
    } else {
      if (input.viscosityTarget === undefined || input.viscosityTarget === viscosity.value) {
        return fail(400, 'invalid_request', 'Измените цель')
      }
      viscosity.value = input.viscosityTarget
    }
  }

  function compare(proposal: { plan: OrderPlan }) {
    const proposed = proposal.plan.requirements
    const instruction = proposed?.operations?.find(o => o.stage === successor.stage)?.requirements
    const target = proposed?.targets?.find(t => t.mixingIndicator === 'viscosity')?.value
    const changed = target !== viscosity.value
    if (!instruction?.trim() || !target || changed === (instruction !== successor.requirements)) {
      return fail(409, 'version_stale', 'Проверьте изменение требований')
    }
    const before = changed ? viscosity.value : successor.requirements
    successor.requirements = instruction
    viscosity.value = target
    if (canonicalJson(snapshot) !== canonicalJson(proposal)) return fail(409, 'version_stale', 'Изменены другие требования')
    return { proposalId: head, operationId: operation, baseVersionId: version, nextStage: successor.stage,
      field: changed ? 'viscosityTarget' : 'nextInstruction', before, after: changed ? target : instruction }
  }

  async function preview(actor: AuthorizedActor, diff: ReturnType<typeof compare>) {
    const { journal, verified, batch } = await readBatch(tx, actor, operation, fail)
    if (!verified || batch.effective.version !== version) return fail(409, 'version_stale', 'Проверьте исходные измерения')
    const applicable = { ...journal.latestMeasurementIds }
    if (diff.field === 'viscosityTarget') delete applicable.viscosity
    const measurementId = applicable.viscosity
    const handedOff = await tx.query(`
      SELECT FROM server_events WHERE org_id=$1 AND kind='mixing_submitted'
        AND (original::jsonb->>'startAuthorizationId')::uuid=$2 LIMIT 1`, [org, batch.id])
    const projection = handedOff.rowCount ? undefined : {
      startAuthorizationId: batch.id, startVersionId: batch.startVersion,
      requirementsVersionId: batch.effective.version, missingIfApplied: missingIndicators(applicable),
    }
    const reading = journal.measurements.find(m => m.measurementId === measurementId)
    return { ...diff, projection, viscosity: reading ? { measurementId, correctionId: reading.corrections.at(-1)?.correctionId ?? null } : null }
  }
  return { edit, compare, preview }
}
