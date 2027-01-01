import { eligibleMixInputs } from '../../inventory.js'
import { storedVersionAck } from './mixing-signatures.js'
import { canonicalJson } from '../../db.js'
import type { PoolClient } from 'pg'
import type { OrderPlan, Requirements } from '../../documents/order-planning.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { assignedOperator } from '../operation-assignments.js'

// The issued route stays on the start version. Only a separate signed application changes requirements.
export type BatchFacts = {
  id: string; startVersion: string; closed: boolean
  effective: { version: string; requirements: Requirements | null }
  transition?: {
    effectiveAt: string; nextStage: string; eventId: string; operationId: string; startAuthorizationId: string; baseVersionId: string; proposalId: string
    field: 'nextInstruction' | 'viscosityTarget'
    viscosity: { measurementId: string; correctionId: string | null } | null
  }
}

export async function matchesRequirements(tx: PoolClient, org: string, batch: BatchFacts, operationId: string) {
  const { transition, startVersion, effective } = batch
  if (startVersion === effective.version) return !transition
  if (!transition?.eventId || !transition.effectiveAt || transition.operationId !== operationId ||
      transition.startAuthorizationId !== batch.id || transition.baseVersionId !== startVersion ||
      transition.proposalId !== effective.version) return false
  const { rows: [pair] } = await tx.query(`
    SELECT b.snapshot AS base, v.snapshot AS target FROM start_authorizations a
    JOIN production_order_versions b ON (b.org_id,b.order_id,b.id)=(a.org_id,a.order_id,a.order_version_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.base_version_id)=(b.org_id,b.order_id,b.id)
      AND v.tech_card_version_id IS NOT DISTINCT FROM b.tech_card_version_id AND v.card_draft_version_id IS NULL
    JOIN order_decisions d ON (d.org_id,d.order_id,d.version_id)=(v.org_id,v.order_id,v.id)
      AND d.action IN ('approve','force_approve')
    JOIN operations o ON (o.org_id,o.id,o.order_version_id)=(a.org_id,a.operation_id,b.id)
    JOIN operation_dependencies dep ON dep.org_id=o.org_id AND dep.predecessor_id=o.id
    JOIN operations n ON (n.org_id,n.id)=(dep.org_id,dep.successor_id)
    WHERE (a.org_id,a.id,a.operation_id,b.id,v.id,n.stage)=($1,$2,$3,$4,$5,$6)
      AND a.used_at <= $7::timestamptz AND d.at <= $7 AND $7 <= clock_timestamp()`,
  [org, batch.id, operationId, startVersion, effective.version, transition.nextStage, transition.effectiveAt])
  if (!pair || canonicalJson(pair.target.plan.requirements) !== canonicalJson(effective.requirements)) return false
  const base: Requirements = pair.base.plan.requirements
  if (transition.field === 'nextInstruction') {
    const row = base.operations?.find(o => o.stage === transition.nextStage)
    const value = effective.requirements?.operations?.find(o => o.stage === transition.nextStage)?.requirements
    if (!row || !value?.trim() || row.requirements === value) return false
    row.requirements = value
  } else if (transition.field === 'viscosityTarget' && !transition.viscosity) {
    const row = base.targets?.find(t => t.mixingIndicator === 'viscosity')
    const value = effective.requirements?.targets?.find(t => t.mixingIndicator === 'viscosity')?.value
    if (!row || !value || row.value === value) return false
    row.value = value
  } else return false
  return canonicalJson(pair.base) === canonicalJson(pair.target)
}

export async function currentBatch(tx: PoolClient, actor: AuthorizedActor, operationId: string,
  fail: RouteAccess['fail']): Promise<BatchFacts & { stage: string; route: OrderPlan['route'] }> {
  const org = actor.org_id
  const { rows: [batch] } = await tx.query<{ id: string; startVersion: string; application: string | null; effectiveVersion: string; closed: boolean; stage: string; route: OrderPlan["route"]; requirements: Requirements | null }>(`
    SELECT a.id, o.stage, c.event_id IS NOT NULL AS closed, a.order_version_id AS "startVersion",
      x.event_id AS application, coalesce(x.version_id,a.order_version_id) AS "effectiveVersion",
      started.snapshot #> '{plan,route}' AS route, coalesce(target.snapshot,v.snapshot) #> '{plan,requirements}' AS requirements
    FROM start_authorizations a
    LEFT JOIN closed_operations c ON (c.org_id,c.operation_id)=(a.org_id,a.operation_id)
    JOIN production_order_versions started ON (started.org_id,started.order_id,started.id)=(a.org_id,a.order_id,a.order_version_id)
    JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
    JOIN production_orders p ON (p.org_id,p.id)=(a.org_id,a.order_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(p.org_id,p.id,p.approved_version_id)
      AND p.current_version_id=v.id AND NOT v.proposal
      AND v.id=a.order_version_id
    LEFT JOIN operation_version_applications x ON (x.org_id,x.operation_id)=(a.org_id,a.operation_id)
    LEFT JOIN production_order_versions target ON (target.org_id,target.order_id,target.id)=(a.org_id,a.order_id,x.version_id)
    WHERE (a.org_id,a.operation_id)=($1,$2) AND a.used_at IS NOT NULL AND p.status='approved'
      AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
        WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(o.org_id,o.workshop_id,$4)))`,
  [org, operationId, actor.role === 'chief', actor.employee_id])
  if (!batch) return fail(404, 'not_found', 'Начатый замес не найден')
  const { application, effectiveVersion, requirements, ...start } = batch
  const effective = { version: effectiveVersion, requirements }
  if (!application) return { ...start, effective }
  const proof = await storedVersionAck(tx, org, start.id, operationId, start.startVersion, effectiveVersion, undefined, true)
  const stale = () => fail(409, 'version_stale', 'Не удалось сверить подписанное применение версии')
  if (proof?.eventId !== application) return stale()
  const { field, nextStage, viscosity } = proof.diff
  const transition = { field, nextStage, viscosity, eventId: application, effectiveAt: proof.receivedAt,
    operationId, startAuthorizationId: start.id, baseVersionId: start.startVersion, proposalId: effectiveVersion }
  const result = { ...start, effective, transition }
  if (!await matchesRequirements(tx, org, result, operationId)) return stale()
  return result
}

export async function checkJournalAccess(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const missing = () => fail(404, 'not_found', 'Начатый замес не найден')
  if (actor.role === 'operator') {
    if (!await assignedOperator(tx, actor, operationId)) return missing()
  } else if (actor.role !== 'chief' && actor.role !== 'supervisor') {
    return fail(403, 'permission_denied', 'Недостаточно полномочий для просмотра измерений')
  }
}

export async function versionError(tx: PoolClient, org: string, operation: string) {
  const { rows: [error] } = await tx.query(`
    SELECT id, severity, reason, author_id AS "authorId", at, start_id AS "startId", permitted
    FROM current_mix_errors WHERE (org_id,operation_id)=($1,$2)`, [org, operation])
  return error
}

async function requireContinuation(tx: PoolClient, org: string, operation: string, fail: RouteAccess['fail']) {
  const error = await versionError(tx, org, operation)
  if (error?.permitted && !await eligibleMixInputs(tx, org, error.startId)) {
    return fail(409, 'quality_restricted', 'Проверьте качество сырья и обеспечение резервов замеса')
  }
  if (error && !error.permitted) return fail(409, 'quality_restricted', error.severity === 'critical'
    ? 'Критическая ошибка версии. Требуются безопасная остановка и изоляция замеса. Выпуск запрещён.'
    : 'Ошибка версии. Нужно решение о продолжении текущего цикла.')
}

// Called inside the idempotent command, after replay lookup, under the organization write lock.
export async function requireOpenMix(tx: PoolClient, org: string, operationId: string, fail: RouteAccess['fail']) {
  await requireContinuation(tx, org, operationId, fail)
  if ((await tx.query('SELECT 1 FROM closed_operations WHERE (org_id,operation_id)=($1,$2)', [org, operationId])).rowCount) {
    return fail(409, 'version_stale', 'Операция закрыта. Для исправления требуется отдельное разрешение')
  }
}
