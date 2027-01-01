import { registerProductionQuality } from './mixing/production-quality.js'
import { currentBatch, versionError } from './mixing/mixing-batch.js'
import { registerMixingClose } from './mixing/mixing-close.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { normalizeItem, proposedItemsSchema, publishOrderItems } from '../catalog.js'
import type { CatalogItem } from '../catalog.js'
import { audit, canonicalJson, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import {
  incompletePlanRows, massInMilligrams, mixOutputIssue, orderPlanSchema, preparationChangesSchema, protectPreparation, stageGraphIssue,
} from '../documents/order-planning.js'
import type { OrderPlan, PreparationChange } from '../documents/order-planning.js'
import { draftCardFromOrder, publishedCard } from '../documents/tech-cards.js'
import { confirmRoute, confirmedRoute, issueRouteOperation, routeConfirmationSchema } from './route-confirmation.js'
import type { RouteConfirmationInput } from './route-confirmation.js'
import {
  confirmRemaining, consumeMixingInput, missingComponentFacts, remainingBases, type Consumption, type RemainingConfirmation,
} from './mixing/mixing-consumption.js'
import { registerMeasurementCorrections } from './measurement-corrections.js'
import { activeRevision } from './mixing/active-revision.js'
import { registerMixingMeasurements, type readBatch } from './mixing/mixing-measurements.js'
import { registerCriticalStart } from './critical-start.js'
import { registerMixingPreparations } from './mixing/mixing-preparations.js'
import { assignedOperator, registerOperationAssignments } from './operation-assignments.js'
import { reservedMixingInputs, suspensionChoices, workshopMaterialShortfall } from '../inventory.js'
import { issuedMixingOperations, registerMaterialRequests } from './material-requests.js'
import { sameQuantity, rawMaterialDemand } from './raw-material-demand.js'
import { workshopScope, requireWorkshop, queueEntry, queueRevision, swapQueuePositions, workshopQueue } from './workshop-queue.js'

const root = '/production-orders'
const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number) => ({
  type: 'string', maxLength, pattern: '^[^\\u0000\\uD800-\\uDFFF]*$',
})
const object = (properties: object, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const orderParams = object({ orderId: uuid })
const draftInputs = { draftId: uuid, draftRevision: { type: 'integer', minimum: 1, maximum: 2147483647 },
  mixingStage: orderPlanSchema.properties.route.properties.mixingStage }
type Applicability = { kind: 'planned' | 'noncritical'; errorId?: string; continuation: 'current_cycle'; reason: string }
const decisionActions = ['approve', 'force_approve', 'return', 'resubmit', 'continue_after_withdrawal', 'pause_after_withdrawal'] as const

type DraftInput = { draftId: string; draftRevision: number; mixingStage?: string }
type Submission = DraftInput & { orderId: string; action?: 'submit' | 'force_approve'; reason?: string }
type Decision = { baseVersionId: string; action: typeof decisionActions[number]; reason?: string }
type Revision = {
  baseVersionId: string; reason: string; title: string; description: string; plan: Omit<OrderPlan, 'source'>;
  preparationChanges?: PreparationChange[];
  proposedItems?: CatalogItem[]; cardDraft?: boolean; replacementCard?: { cardId: string; versionId?: string };
}
type Snapshot = {
  title: string; description: string; plan: Omit<OrderPlan, 'source'>; proposedItems: CatalogItem[];
}
type DraftProjection = Pick<Snapshot, 'title' | 'description'> & { orderPlan?: OrderPlan; proposedItems?: CatalogItem[] }
type OrderStatus = 'submitted' | 'returned' | 'approved'
type CurrentOrder = {
  id: string; status: OrderStatus; currentVersionId: string; cardVersionId: string | null;
  approvedVersionId: string | null; snapshot: Snapshot; approvedSnapshot: Snapshot | null; createdBy: string;
}

export function registerProductionOrders(api: FastifyInstance, { withAccess, command, fail }: RouteAccess, load?: typeof readBatch) {
  function requireRole(role: string, chiefOnly = false) {
    if (role !== 'chief' && (chiefOnly || role !== 'technologist')) fail(403, 'permission_denied', 'Недостаточно полномочий для ПЗ')
  }
  const missing = () => fail(404, 'not_found', 'Производственное задание или личный черновик не найдены')
  const withdrawn = () => fail(409, 'version_stale', 'Версия техкарты не утверждена или отозвана')
  const invalid = (message: string, fields?: string[]) => fail(400, 'invalid_request', message, { fields })

  async function currentOrder(tx: PoolClient, org: string, id: string) {
    const found = (await tx.query<CurrentOrder>(`
      SELECT o.id,o.status,o.created_by AS "createdBy",o.current_version_id AS "currentVersionId",
        o.approved_version_id AS "approvedVersionId", v.tech_card_version_id AS "cardVersionId",v.snapshot,
        a.snapshot AS "approvedSnapshot"
      FROM production_orders o JOIN production_order_versions v ON v.id=o.current_version_id
      LEFT JOIN production_order_versions a ON a.id=o.approved_version_id WHERE o.org_id=$1 AND o.id=$2`, [org, id])).rows[0]
    return found ?? missing()
  }

  async function routeRequirements(tx: PoolClient, org: string, id: string, version: string, starting = false) {
    const order = await currentOrder(tx, org, id)
    if (order.status !== 'approved' || order.approvedVersionId !== version || order.currentVersionId !== version) {
      return fail(409, 'version_stale', 'Требуется текущая утверждённая версия ПЗ', { currentVersionId: order.currentVersionId })
    }
    if (order.cardVersionId && !await publishedCard(tx, org, undefined, order.cardVersionId)) {
      if (starting) return withdrawn()
      const continuation = await tx.query(`
        SELECT 1 FROM tech_card_version_decisions c
        JOIN order_decisions d ON d.org_id=c.org_id
        WHERE (c.org_id,c.version_id,c.status,c.severity)=($1,$2,'withdrawn','noncritical')
          AND (d.order_id,d.version_id,d.action)=($3,$4,'continue_after_withdrawal')`,
      [org, order.cardVersionId, id, order.approvedVersionId])
      if (!continuation.rowCount) return withdrawn()
    }
    const requirements = order.snapshot.plan.requirements
    const stages = requirements?.operations?.map(operation => operation.stage) ?? []
    const stageDependencies = requirements?.stageDependencies
    if (stageDependencies === undefined) {
      return fail(409, 'version_stale', 'Утвердите новую версию ПЗ с явными зависимостями стадий')
    }
    const issue = stageGraphIssue(stages, stageDependencies)
    if (issue) return fail(409, 'version_stale', issue)
    return { stages, stageDependencies }
  }

  function mixingOperation(plan: Snapshot['plan'], confirmation: Awaited<ReturnType<typeof confirmedRoute>> | undefined) {
    const route = plan.route
    const operation = route?.mixing && confirmation?.operations.find(row => row.stage === route.mixingStage)
    return operation ? { operationId: operation.operationId, workshopId: operation.workshopId } : undefined
  }

  async function detail(tx: PoolClient, org: string, id: string) {
    const { rows } = await tx.query<{
      status: OrderStatus; currentVersionId: string; approvedVersionId: string | null;
      versions: { versionId: string; snapshot: Snapshot }[];
      versionError?: Awaited<ReturnType<typeof versionError>>;
      routeConfirmation?: NonNullable<Awaited<ReturnType<typeof confirmedRoute>>> & {
        mixingOperation?: { operationId: string; workshopId: string; closed?: true };
      };
    }>(`
      SELECT o.id AS "orderId", 'ПЗ-' || o.number AS number, o.created_by AS "createdBy",o.created_at AS "createdAt",
        o.source, o.copied_from_id AS "copiedFromId",o.status,o.current_version_id AS "currentVersionId",
        o.approved_version_id AS "approvedVersionId",
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'versionId', v.id, 'version', v.version, 'baseVersionId', v.base_version_id,
          'cardVersionId', v.tech_card_version_id, 'cardDraftVersionId', v.card_draft_version_id,
          'authorId', v.author_id, 'at', v.at, 'reason', v.reason, 'proposal', v.proposal, 'snapshot', v.snapshot,
          'cardWithdrawn', EXISTS (SELECT 1 FROM tech_card_version_decisions c
            WHERE (c.org_id,c.version_id)=(v.org_id,v.tech_card_version_id) AND c.status='withdrawn')
        ) ORDER BY v.version DESC) FROM production_order_versions v WHERE (v.org_id,v.order_id)=(o.org_id,o.id)), '[]') AS versions,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('versionId', d.version_id,'action', d.action,'reason', d.reason,
          'authorId',d.author_id,'at',d.at) || jsonb_strip_nulls(jsonb_build_object('applicability',d.applicability)) ORDER BY d.at,d.action)
          FROM order_decisions d WHERE (d.org_id,d.order_id)=(o.org_id,o.id)), '[]') AS decisions
      FROM production_orders o WHERE o.org_id=$1 AND o.id=$2`, [org, id])
    const order = rows[0] ?? missing()
    const { rows: [error] } = await tx.query(`
      SELECT id, severity, reason, author_id AS "authorId", at, start_id AS "startId",
        operation_id AS "operationId", version_id AS "versionId", permitted
      FROM current_mix_errors WHERE (org_id,order_id)=($1,$2)`, [org, id])
    if (error) order.versionError = error
    const version = order.approvedVersionId
    if (order.status === 'approved' && version && version === order.currentVersionId) {
      const confirmation = await confirmedRoute(tx, org, id, version)
      if (confirmation) {
        const plan = order.versions.find(entry => entry.versionId === version)?.snapshot.plan
        const operation = plan && mixingOperation(plan, confirmation)
        const closed = operation && (await tx.query(
          'SELECT 1 FROM closed_operations WHERE (org_id,operation_id)=($1,$2)', [org, operation.operationId])).rowCount
        order.routeConfirmation = operation ? { ...confirmation,
          mixingOperation: closed ? { ...operation, closed: true } : operation } : confirmation
      }
    }
    return order
  }

  function applyCard(plan: Omit<OrderPlan, 'source'>, card: NonNullable<Awaited<ReturnType<typeof publishedCard>>>) {
    const { requirements } = card
    const applicability = requirements.applicability
    if (!applicability) return invalid('У опубликованной карты отсутствует применимость', ['Техкарта'])
    plan.result = { kind: applicability.resultKind, format: applicability.format, itemId: applicability.itemId, ...plan.result }
    if (applicability.resultKind !== plan.result.kind || applicability.format !== plan.result.format ||
        (applicability.itemId && applicability.itemId.toLowerCase() !== plan.result.itemId?.toLowerCase())) {
      return invalid('Результат не соответствует применимости выбранной техкарты', ['Результат'])
    }
    plan.requirements = {
      construction: requirements.construction ?? plan.requirements?.construction,
      targets: requirements.targets ?? plan.requirements?.targets,
      criteria: requirements.criteria ?? plan.requirements?.criteria,
      operations: requirements.operations,
      stageDependencies: requirements.stageDependencies,
      materials: requirements.materials,
      mixOutputs: requirements.mixOutputs, recipeBasis: requirements.recipeBasis,
    }
  }

  async function draftSnapshot(tx: PoolClient, actor: AuthorizedActor, input: DraftInput) {
    const draftId = input.draftId.toLowerCase()
    const { rows } = await tx.query<{ revision: number; spec: DraftProjection; orderId: string | null }>(`
      SELECT d.revision,d.spec,o.id AS "orderId" FROM production_order_drafts d
      LEFT JOIN production_orders o ON (o.org_id,o.draft_id)=(d.org_id,d.id)
      WHERE (d.org_id,d.owner_id,d.id)=($1,$2,$3)`, [actor.org_id, actor.employee_id, draftId])
    const found = rows[0] ?? missing()
    if (found.orderId) return fail(409, 'version_stale', 'Этот черновик уже направлен', { orderId: found.orderId })
    if (found.revision !== input.draftRevision) {
      return fail(409, 'version_stale', 'Синхронизируйте актуальную ревизию черновика', { currentRevision: found.revision })
    }
    const { source, ...plan } = found.spec.orderPlan ?? {}
    if (!source) return invalid('Выберите источник ПЗ', ['source'])
    if (source.type !== 'experimental' && plan.requirements?.mixOutputs?.length) {
      return invalid('Для карты и копии выходы замеса берутся из источника')
    }
    let cardVersionId: string | null = null
    if (source.type === 'card') {
      if (!source.cardId) return invalid('Выберите действующую техкарту', ['Техкарта'])
      const card = await publishedCard(tx, actor.org_id, source.cardId, source.versionId) ?? withdrawn()
      cardVersionId = card.versionId
      applyCard(plan, card)
    }
    if (source.type === 'copy') {
      if (!source.orderId) return invalid('Выберите исходное производственное задание', ['Исходное ПЗ'])
      const previous = await currentOrder(tx, actor.org_id, source.orderId)
      cardVersionId = previous.cardVersionId
      if (cardVersionId && !await publishedCard(tx, actor.org_id, undefined, cardVersionId)) return withdrawn()
      const saved = previous.snapshot.plan
      const copiedRequirements = saved.requirements
      const copiedRoute = saved.route
      plan.requirements = {
        construction: copiedRequirements?.construction, operations: copiedRequirements?.operations,
        stageDependencies: copiedRequirements?.stageDependencies,
        materials: copiedRequirements?.materials, targets: copiedRequirements?.targets, criteria: copiedRequirements?.criteria,
        mixOutputs: copiedRequirements?.mixOutputs, recipeBasis: copiedRequirements?.recipeBasis,
      }
      plan.result = { kind: saved.result?.kind, itemId: saved.result?.itemId, format: saved.result?.format, ...plan.result }
      plan.route = { mixing: copiedRoute?.mixing, batches: copiedRoute?.batches, needs: copiedRoute?.needs, ...plan.route }
      if (plan.route.mixing && copiedRoute?.mixingStage !== undefined) plan.route.mixingStage = copiedRoute.mixingStage
    }
    if (input.mixingStage !== undefined) plan.route = { ...plan.route, mixingStage: input.mixingStage }
    plan.priority ??= 'normal'
    return { snapshot: { title: found.spec.title.trim(), description: found.spec.description, plan,
      proposedItems: found.spec.proposedItems ?? [] }, source, cardVersionId }
  }

  async function validatePlan(tx: PoolClient, org: string, snapshot: Snapshot, orderId?: string) {
    const { result, requirements, route } = snapshot.plan
    const absent = incompletePlanRows(snapshot.plan)
    if (!snapshot.title.trim()) absent.push('Название')
    if (!result?.kind) absent.push('Тип результата')
    if (!result?.itemId) absent.push('Позиция результата')
    if (!result?.quantity) absent.push('Плановое количество')
    if (!result?.unit) absent.push('Единица результата')
    if (result?.kind === 'finished' && !result.format) absent.push('Формат')
    if (!requirements?.operations?.length) absent.push('Стадии и требования')
    if (!requirements?.criteria?.length) absent.push('Формализованные критерии качества')
    if (route?.mixing === undefined) absent.push('Применимость замеса')
    if (route?.mixing && !route.batches?.length) absent.push('План замесов')
    if (absent.length) return invalid('Заполните: ' + absent.join(', '), absent)
    if (!route?.mixing && route?.batches?.length) return invalid('Замесы указаны для маршрута без замесов')
    if (route?.batches?.some(batch => !Object.hasOwn(massInMilligrams, batch.unit))) return invalid('Для замесов укажите единицу массы')
    const stages = requirements!.operations!.map(operation => operation.stage.trim().toLowerCase())
    if (new Set(stages).size !== stages.length) return invalid('Стадии маршрута должны иметь разные названия')
    if (route?.mixingStage !== undefined && (!route.mixing ||
        requirements!.operations!.filter(operation => operation.stage === route.mixingStage).length !== 1)) {
      return invalid('Укажите одну существующую стадию в плане с замесом', ['Стадия замеса'])
    }
    if (requirements?.stageDependencies !== undefined) {
      const issue = stageGraphIssue(requirements.operations?.map(operation => operation.stage) ?? [], requirements.stageDependencies)
      if (issue) return invalid(issue, ['Зависимости стадий'])
    }
    const materials = requirements?.materials?.map(material => material.itemId.toLowerCase()) ?? []
    if (new Set(materials).size !== materials.length) return invalid('Материал рецептуры указан несколько раз')
    if (route?.mixing && !materials.length) return invalid('Укажите плановую рецептуру замесов', ['Рецептура'])
    const outputs = requirements?.mixOutputs ?? []
    const needs = route?.needs ?? []
    const needIds = needs.map(need => need.itemId.toLowerCase())
    const { rows } = await tx.query<Pick<CatalogItem, 'itemId' | 'kind' | 'unit'>>(`
      SELECT id AS "itemId",kind,unit FROM items WHERE org_id=$1 AND id=ANY($2::uuid[])`,
    [org, [result!.itemId, ...materials, ...needIds, ...outputs.map(row => row.itemId)]])
    const catalog = new Map(rows.map(item => [item.itemId, item]))
    const issue = mixOutputIssue(outputs, catalog)
    if (issue) return invalid(issue)
    if (route?.batches?.some(batch => batch.mixType && !outputs.some(row => row.mixType === batch.mixType))) {
      return invalid('Вид замеса отсутствует в требованиях')
    }
    const projectIds = new Set(snapshot.proposedItems.map(item => item.itemId))
    if (projectIds.size !== snapshot.proposedItems.length ||
        new Set(snapshot.proposedItems.map(item => item.sku.toLowerCase())).size !== snapshot.proposedItems.length ||
        snapshot.proposedItems.some(item => item.kind !== 'intermediate' && item.kind !== 'finished')) {
      return invalid('Проектные позиции должны иметь уникальные UUID и артикулы и тип результата ПЗ')
    }
    const resultId = result!.itemId!.toLowerCase()
    const item = snapshot.proposedItems.find(entry => entry.itemId === resultId) ?? catalog.get(resultId)
    if (!item || item.kind !== result!.kind || item.unit !== result!.unit) {
      return invalid('Тип и единица результата должны совпадать с позицией своей организации или проектной позицией', ['Позиция результата'])
    }
    if (materials.some(id => !['raw', 'material', 'intermediate'].includes(catalog.get(id)?.kind ?? ''))) {
      return invalid('В рецептуре допустимы только опубликованные материалы своей организации', ['Рецептура'])
    }
    if (new Set(needIds).size !== needIds.length || needs.some((need, index) => {
      const source = catalog.get(needIds[index])
      return source?.kind !== 'intermediate' || source.unit !== need.unit
    })) return invalid('Укажите разные полуфабрикаты организации в их единицах учёта')
    const intermediates = materials.filter(id => catalog.get(id)?.kind === 'intermediate')
    const blockers: string[] = []
    let choices: Awaited<ReturnType<typeof suspensionChoices>> = []
    if (intermediates.length || needs.length || route?.selections?.length) {
      const [id] = intermediates
      const demand = rawMaterialDemand(snapshot.plan)
      const line = demand.lines?.find(row => row.itemId === id)
      const batch = route?.batches?.[0]
      const unit = catalog.get(id)?.unit
      if (!line || line.quantity.length > 36 || intermediates.length !== 1 || route?.batches?.length !== 1 ||
          batch?.count !== 1 || outputs.length !== 1 || batch.mixType !== outputs[0].mixType ||
          (needs.length && (needs.length !== 1 || needIds[0] !== id || !sameQuantity(line.quantity, needs[0].quantity)))) {
        blockers.push('Отсутствуют подтверждённые сведения о происхождении, производственном качестве и совместимости полуфабрикатов. Нужна точная потребность по рецептуре одного замеса')
      } else {
        choices = await suspensionChoices(tx, org, id, line.quantity, orderId)
        const selected = route.selections?.[0]
        if (!choices.length) blockers.push('Нет достаточного свободного выпуска с допуском. Проверьте остаток и ограничения ОТК')
        else if (route.selections?.length !== 1 || !selected || selected.unit !== unit ||
            !sameQuantity(line.quantity, selected.quantity) ||
            !choices.some(row => row.positionId === selected.positionId.toLowerCase())) {
          blockers.push('Выберите доступную упаковку суспензии по текущей рецептуре')
        }
      }
    }
    if (route?.batches?.some(batch => !batch.mixType)) blockers.push('Для каждой группы укажите вид замеса с выходом суспензии и решением об ОТК')
    return { blockers, choices }
  }

  async function appendVersion(tx: PoolClient, actor: AuthorizedActor, orderId: string, snapshot: Snapshot, settings: {
    base?: string; card: string | null; cardDraft?: string; reason: string; proposal?: boolean;
  }) {
    const versionId = randomUUID()
    await tx.query(`
      INSERT INTO production_order_versions (org_id,order_id,id,version,base_version_id,proposal,tech_card_version_id,
        card_draft_version_id,author_id,reason,snapshot)
      SELECT $1,$2,$3,coalesce(max(version),0)+1,$4,$5,$6,$7,$8,$9,$10
      FROM production_order_versions WHERE (org_id,order_id)=($1,$2)`,
    [actor.org_id, orderId, versionId, settings.base ?? null, Boolean(settings.proposal), settings.card,
      settings.cardDraft ?? null, actor.employee_id, settings.reason, snapshot])
    if (!settings.proposal) {
      await tx.query('UPDATE production_orders SET current_version_id=$3 WHERE (org_id,id)=($1,$2)',
        [actor.org_id, orderId, versionId])
    }
    return versionId
  }

  async function recordDecision(tx: PoolClient, actor: AuthorizedActor, id: string, version: string, action: string, reason: string, applicability?: Applicability) {
    await tx.query('INSERT INTO order_decisions (org_id,order_id,version_id,action,reason,author_id,applicability) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [actor.org_id, id, version, action, reason, actor.employee_id, applicability])
    await audit(tx, actor.org_id, 'production_order_' + action, {
      actor: actor.employee_id, device: actor.device_id, reason, detail: { orderId: id, versionId: version, applicability },
    })
  }

  async function approve(tx: PoolClient, actor: AuthorizedActor, order: CurrentOrder, blockers: string[]) {
    if (order.cardVersionId && !await publishedCard(tx, actor.org_id, undefined, order.cardVersionId)) return withdrawn()
    if (blockers.length) return fail(409, 'invalid_request', blockers.join('. '), { routeBlockers: blockers })
    if (order.snapshot.plan.requirements?.stageDependencies === undefined) {
      return fail(409, 'invalid_request', 'Для утверждения укажите зависимости стадий или подтвердите их отсутствие')
    }
    const published = new Map(order.approvedSnapshot?.proposedItems.map(item => [item.itemId, canonicalJson(item)]))
    const projectItems = order.snapshot.proposedItems.filter(item => published.get(item.itemId) !== canonicalJson(item))
    await publishOrderItems(tx, actor.org_id, actor.employee_id, projectItems, fail)
    await tx.query("UPDATE production_orders SET status='approved',approved_version_id=current_version_id WHERE (org_id,id)=($1,$2)",
      [actor.org_id, order.id])
  }

  function runWrite(request: FastifyRequest, name: string, payload: unknown[], required: 'engineering' | 'chief' | 'technologist',
    run: (tx: PoolClient, actor: AuthorizedActor) => Promise<{ status: number; body: unknown }>,
  ) {
    return withAccess(request, 'write', 'engineering', async (tx, actor) => {
      requireRole(actor.role, required === 'chief')
      if (required === 'technologist' && actor.role !== required) {
        return fail(403, 'permission_denied', 'Обычное решение принимает технолог')
      }
      return command(tx, request, actor.org_id, actor.employee_id, 'production_order_' + name, payload, () => run(tx, actor))
    })
  }

  api.get<{ Querystring: { workshopId: string; orderId?: string } }>('/operations', {
    schema: { querystring: object({ workshopId: uuid, orderId: uuid }, ['workshopId']) },
  }, (request, reply) => withAccess(request, 'read', 'active', async (tx, actor) => {
    if (actor.role !== 'chief' && actor.role !== 'supervisor' && actor.role !== 'operator') {
      return fail(403, 'permission_denied', 'Недостаточно полномочий для просмотра очереди участка')
    }
    const workshop = request.query.workshopId.toLowerCase()
    const orderId = request.query.orderId?.toLowerCase()
    const rows = await workshopQueue(tx, actor, workshop, { orderId }, fail)
    if (!orderId && actor.role !== 'operator') reply.header('X-Queue-Revision', queueRevision(workshop, rows))
    const mixing = actor.role === 'supervisor'
      ? await issuedMixingOperations(tx, actor.org_id, actor.employee_id, rows.map(row => row.operationId))
      : undefined
    return rows.map(row => ({
      ...queueEntry(row),
      ...(!orderId && actor.role === 'supervisor' ? { priority: row.priority === 0 ? 'high' : row.priority === 2 ? 'low' : 'normal' } : {}),
      ...(mixing?.has(row.operationId) ? { materialRequestApplicable: true } : {}),
    }))
  }))

  api.get<{ Querystring: { workshopId: string } }>('/operations/my-assignments', {
    schema: { querystring: object({ workshopId: uuid }) },
  }, request => withAccess(request, 'read', 'active', async (tx, actor) => {
    if (actor.role !== 'operator') {
      return fail(403, 'permission_denied', 'Личные назначения доступны оператору')
    }
    const workshop = request.query.workshopId.toLowerCase()
    await requireWorkshop(tx, actor, workshop, fail)
    return (await workshopScope(tx, [actor], workshop)).get(actor.id)?.assignmentIds
  }))

  api.get(root, request => withAccess(request, 'read', 'engineering', async (tx, actor) => {
    requireRole(actor.role)
    const { rows } = await tx.query(`
      SELECT o.id AS "orderId", 'ПЗ-' || o.number AS number, o.status, v.version,
        v.snapshot->>'title' AS title, v.snapshot->'plan'->>'priority' AS priority, o.created_at AS "createdAt"
      FROM production_orders o JOIN production_order_versions v ON v.id=o.current_version_id
      WHERE o.org_id=$1 ORDER BY o.number DESC`, [actor.org_id])
    return { orders: rows }
  }))

  api.get<{ Params: { orderId: string } }>(root + '/:orderId', { schema: { params: orderParams } },
    request => withAccess(request, 'read', 'engineering', (tx, actor) => {
      requireRole(actor.role)
      return detail(tx, actor.org_id, request.params.orderId)
    }))

  async function approvedMaterialDemand(tx: PoolClient, org: string, order: CurrentOrder) {
    if (order.status !== 'approved' || order.approvedVersionId !== order.currentVersionId || !order.approvedSnapshot) {
      return fail(409, 'version_stale', 'Требуется текущая утверждённая версия ПЗ')
    }
    const demand = rawMaterialDemand(order.approvedSnapshot.plan)
    if (demand.error !== undefined) return fail(409, 'invalid_request', demand.error)
    const selection = order.approvedSnapshot.plan.route?.selections?.[0]
    const { rows } = await tx.query<{ itemId: string; unit: string; kind: string }>(`
      SELECT id AS "itemId",unit,kind FROM items WHERE org_id=$1 AND id=ANY($2::uuid[]) AND kind IN ('raw','material','intermediate')`,
    [org, demand.lines.map(line => line.itemId)])
    const units = new Map(rows.map(item => [item.itemId, item.unit]))
    const intermediate = rows.find(item => item.kind === 'intermediate')
    if (Boolean(intermediate) !== Boolean(selection)) return fail(409, 'invalid_request', 'Проверьте выбор суспензии')
    if (units.size !== demand.lines.length) return fail(409, 'invalid_request', 'Расчёт доступен для рецептуры из сырья и материалов организации')
    return { orderId: order.id, versionId: order.approvedVersionId,
      materials: demand.lines.map(line => ({ ...line, unit: units.get(line.itemId)!,
        ...(line.itemId === intermediate?.itemId && { positionId: selection!.positionId }) })) }
  }

  api.get<{ Params: { orderId: string } }>(root + '/:orderId/raw-material-demand', { schema: { params: orderParams } },
    request => withAccess(request, 'read', 'engineering', async (tx, actor) => {
      requireRole(actor.role)
      return approvedMaterialDemand(tx, actor.org_id, await currentOrder(tx, actor.org_id, request.params.orderId))
    }))

  async function mixingMaterialDemand(tx: PoolClient, org: string, orderId: string, supervisorId?: string) {
    const order = await currentOrder(tx, org, orderId)
    const version = order.approvedVersionId
    const current = order.status === 'approved' && version && version === order.currentVersionId
    const confirmation = current ? await confirmedRoute(tx, org, order.id, version) : undefined
    const operation = mixingOperation(order.snapshot.plan, confirmation)
    if (supervisorId) {
      const issued = operation && await issuedMixingOperations(tx, org, supervisorId, [operation.operationId])
      if (!issued || !issued.size) return fail(404, 'not_found', 'Выданная операция замеса своего участка не найдена')
    }
    const demand = await approvedMaterialDemand(tx, org, order)
    await routeRequirements(tx, org, order.id, demand.versionId)
    if (!operation) return fail(409, 'version_stale', 'Подтвердите маршрут текущей утверждённой версии с указанной стадией замеса')
    return { ...demand, ...operation }
  }

  api.get<{ Params: { orderId: string } }>(root + '/:orderId/raw-material-shortfall', { schema: { params: orderParams } },
    request => withAccess(request, 'read', 'engineering', async (tx, actor) => {
      requireRole(actor.role)
      const demand = await mixingMaterialDemand(tx, actor.org_id, request.params.orderId)
      const materials = await workshopMaterialShortfall(tx, actor.org_id, demand.workshopId, demand.materials)
      return { ...demand, materials }
    }))

  registerMaterialRequests(api, { withAccess, command, fail }, mixingMaterialDemand)
  const inputsPath = '/operations/:operationId/mixing-inputs'
  type Operation = { operationId: string }
  const params = object({ operationId: uuid })
  async function assignedBatch(tx: PoolClient, actor: AuthorizedActor, operationId: string) {
    const assignment = actor.role === 'operator' && actor.device_id && await assignedOperator(tx, actor, operationId)
    if (!assignment) return fail(403, 'permission_denied', 'Требуется назначение оператора на участке')
    const { order_id: orderId, order_version_id: versionId } = assignment
    // The issued route and reserve stay with the original approval, including withdrawal controls.
    await routeRequirements(tx, actor.org_id, orderId, versionId)
    const batch = await currentBatch(tx, actor, operationId, fail)
    if (batch.startVersion !== versionId) return fail(409, 'version_stale', 'Проверьте версию запуска')
    return { orderId, batch }
  }

  async function inputs(tx: PoolClient, actor: AuthorizedActor, operationId: string) {
    const { orderId, batch } = await assignedBatch(tx, actor, operationId)
    const sources = await reservedMixingInputs(tx, actor.org_id, operationId, batch.startVersion)
    if (!sources.length) return fail(404, 'not_found', 'Нет действующего резерва начатого замеса')
    return { operationId, orderId, versionId: batch.effective.version, sources }
  }

  api.get<{ Params: Operation }>(inputsPath + '/missing-consumption', { schema: { params } },
    request => withAccess(request, 'read', 'active', (tx, actor) =>
      missingComponentFacts(tx, actor, request.params.operationId.toLowerCase(), fail)))

  api.get<{ Params: Operation }>(inputsPath + '/remaining-bases', { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      const operationId = request.params.operationId.toLowerCase()
      const { batch } = await assignedBatch(tx, actor, operationId)
      const { startAuthorizationId, missingConfirmationHandlingUnitIds, sources } =
        await remainingBases(tx, actor.org_id, operationId, batch.startVersion, fail, batch.transition)
      return { operationId, versionId: batch.effective.version, startAuthorizationId, missingConfirmationHandlingUnitIds, sources,
        ...(batch.transition && { startVersionId: batch.startVersion }) }
    }))

  api.get<{ Params: Operation }>(inputsPath, { schema: { params } },
    request => withAccess(request, 'read', 'active', (tx, actor) =>
      inputs(tx, actor, request.params.operationId.toLowerCase())))

  type Observation = {
    versionId: string; reservationId: string; unit: string; quantity: string; remainingObserved: string; lossObserved: string
  }
  const observed = { type: 'string', maxLength: 36, pattern: '^(0|[1-9][0-9]*)([.][0-9]+)?$' }
  const fields = { versionId: uuid, reservationId: uuid, unit: text(32),
      quantity: { ...observed, pattern: '^([1-9][0-9]*([.][0-9]+)?|0[.][0-9]*[1-9][0-9]*)$' },
      remainingObserved: observed, lossObserved: observed }
  api.post<{ Params: Operation; Body: Observation }>(inputsPath + '/preview', { schema: {
    params, body: object(fields),
  } }, request => withAccess(request, 'read', 'active', async (tx, actor) => {
    const { operationId, orderId, versionId, sources } = await inputs(tx, actor, request.params.operationId.toLowerCase())
    const { reservationId, unit, quantity, remainingObserved, lossObserved } = request.body
    const source = sources.find(row => row.reservationId === reservationId.toLowerCase())
    if (!source || versionId !== request.body.versionId.toLowerCase() || source.unit !== unit) {
      return fail(409, 'version_stale', 'Проверьте версию ПЗ, резерв и единицу материала')
    }
    if (!source.eligible) return fail(409, 'quality_restricted', 'Проверьте состояние сырья и обеспечение резервов')
    const { rows: [result] } = await tx.query<{ calculatedRemaining: string; unexplained: string }>(`
      SELECT trim_scale($1::numeric-$2::numeric)::text AS "calculatedRemaining",
        trim_scale($1::numeric-$2::numeric-$3::numeric-$4::numeric)::text AS unexplained
      WHERE $2::numeric <= $5::numeric`, [source.physicalQuantity, quantity, remainingObserved, lossObserved, source.reservedRemaining])
    if (!result) return fail(409, 'quantity_exceeds_authorization', 'Количество превышает остаток резерва')
    return { previewOnly: true, operationId, orderId, versionId, authorId: actor.employee_id, source,
      quantity, remainingObserved, lossObserved, ...result }
  }))

  const consumptionFields = { ...fields, physicalActionId: uuid, positionId: uuid, lotId: uuid, handlingUnitId: uuid,
    occurredAt: { type: 'string', format: 'date-time', maxLength: 35 } }
  api.post<{ Params: Operation; Body: RemainingConfirmation }>(inputsPath + '/confirm-remaining', { schema: {
    params, body: object({ versionId: uuid, consumptionEventId: uuid, handlingUnitId: uuid, unit: fields.unit,
      actualRemaining: observed, remeasured: { type: 'boolean' }, occurredAt: consumptionFields.occurredAt }),
  } }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const result = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const { batch } = await assignedBatch(tx, actor, operationId)
      return confirmRemaining(tx, actor, operationId, batch, request, command, fail)
    })
    return reply.code(result.status).send(result.body)
  })

  api.post<{ Params: Operation; Body: Consumption }>(inputsPath + '/consume', { schema: {
    params, body: object({ ...consumptionFields, expectedReservedRemaining: fields.quantity, lossReason: text(500) },
      Object.keys(consumptionFields)),
  } }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const result = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const context = await assignedBatch(tx, actor, operationId)
      return consumeMixingInput(tx, actor, { ...context, operationId }, request, command, fail)
    })
    return reply.code(result.status).send(result.body)
  })

  registerMixingPreparations(api, { withAccess, command, fail })
  registerMixingMeasurements(api, { withAccess, command, fail }, load)
  registerMixingClose(api, { withAccess, command, fail }, load)
  registerProductionQuality(api, { withAccess, command, fail }, load)
  registerMeasurementCorrections(api, { withAccess, command, fail })
  registerCriticalStart(api, { withAccess, command, fail }, async (tx, org, orderId, operationId, versionId) => {
    const order = await currentOrder(tx, org, orderId)
    await routeRequirements(tx, org, orderId, versionId, true)
    const plan = order.snapshot.plan
    const route = plan.route
    const operation = mixingOperation(plan, await confirmedRoute(tx, org, orderId, versionId))
    const critical = plan.requirements?.operations?.some(stage => stage.stage === route?.mixingStage && stage.critical)
    const batch = route?.batches?.[0]
    if (!critical || !operation || operation.operationId !== operationId || !batch || batch.count !== 1 ||
        route?.batches?.length !== 1 || (route.needs?.length && !route.selections?.length)) {
      return fail(409, 'invalid_request', 'Доступен критический замес одной утверждённой партии')
    }
    return { ...await approvedMaterialDemand(tx, org, order), workshopId: operation.workshopId, batch }
  })

  api.post<{ Body: DraftInput }>(root + '/validate', { schema: { body: object(draftInputs, ['draftId', 'draftRevision']) } },
    request => withAccess(request, 'read', 'chief', async (tx, actor) => {
      const { snapshot, cardVersionId } = await draftSnapshot(tx, actor, request.body)
      const { blockers, choices } = await validatePlan(tx, actor.org_id, snapshot)
      return { snapshot, cardVersionId, routeBlockers: blockers, ...(choices.length && {
        suspensionProposal: { choices, stages: snapshot.plan.requirements!.operations!.map(row => row.stage) },
      }) }
    }))

  api.post<{ Body: Submission }>(root, { schema: { body: object({
    ...draftInputs, orderId: uuid, action: { enum: ['submit', 'force_approve'] }, reason: text(500),
  }, ['draftId', 'draftRevision', 'orderId']) } }, async (request, reply) => {
    const input = request.body
    const outcome = await runWrite(request, 'create', [canonicalJson(input)], 'chief', async (tx, actor) => {
      const forced = input.action === 'force_approve'
      const reason = input.reason?.trim()
      if (forced && !reason) return invalid('Укажите причину форсированного утверждения', ['Причина'])
      const { snapshot, source, cardVersionId } = await draftSnapshot(tx, actor, input)
      const { blockers } = await validatePlan(tx, actor.org_id, snapshot)
      const orderId = input.orderId.toLowerCase()
      const made = await tx.query(`
        INSERT INTO production_orders (org_id,id,number,draft_id,draft_revision,created_by,source,copied_from_id,status)
        SELECT $1,$2,coalesce(max(number),0)+1,$3,$4,$5,$6,$7,'submitted'
        FROM production_orders WHERE org_id=$1 ON CONFLICT DO NOTHING RETURNING id`,
      [actor.org_id, orderId, input.draftId, input.draftRevision, actor.employee_id, source.type,
        source.type === 'copy' ? source.orderId : null])
      if (!made.rowCount) return fail(409, 'item_conflict', 'Идентификатор ПЗ или связь с черновиком уже используются')
      const why = reason || 'Направление на рассмотрение'
      const versionId = await appendVersion(tx, actor, orderId, snapshot, { card: cardVersionId, reason: why })
      if (forced) await approve(tx, actor, await currentOrder(tx, actor.org_id, orderId), blockers)
      await recordDecision(tx, actor, orderId, versionId, forced ? 'force_approve' : 'submit', why)
      return { status: 201, body: await detail(tx, actor.org_id, orderId) }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  type MixChange = { baseVersionId: string; headVersionId: string; operationId: string; reason: string;
    nextInstruction?: string; viscosityTarget?: string }
  const proposals = root + '/:orderId/mix-proposals'
  api.post<{ Params: { orderId: string }; Body: MixChange }>(proposals, {
    schema: { params: orderParams, body: object({
      baseVersionId: uuid, headVersionId: uuid, operationId: uuid, reason: text(500),
      nextInstruction: text(2500), viscosityTarget: orderPlanSchema.properties.requirements.properties.targets.items.properties.value,
    }, ['baseVersionId', 'headVersionId', 'operationId', 'reason']) },
  }, async (request, reply) => {
    const id = request.params.orderId.toLowerCase()
    const input = request.body
    const outcome = await runWrite(request, 'propose_mix', [id, canonicalJson(input)], 'engineering', async (tx, actor) => {
      const org = actor.org_id
      const base = input.baseVersionId.toLowerCase()
      const operationId = input.operationId.toLowerCase()
      const reason = input.reason.trim()
      if (!reason || (input.nextInstruction === undefined) === (input.viscosityTarget === undefined)) {
        return invalid('Укажите причину и ровно одно изменение')
      }
      await routeRequirements(tx, org, id, base, true)
      const { snapshot, cardVersionId } = await currentOrder(tx, org, id)
      const { edit } = await activeRevision(tx, org, id, base, operationId,
        input.headVersionId.toLowerCase(), snapshot, fail)
      edit(input)
      await validatePlan(tx, org, snapshot)
      const proposalId = await appendVersion(tx, actor, id, snapshot, { base, card: cardVersionId, reason, proposal: true })
      const detail = { orderId: id, operationId, baseVersionId: base, proposalId }
      await audit(tx, org, 'production_order_mix_proposed', { actor: actor.employee_id, device: actor.device_id, reason, detail })
      return { status: 200, body: detail }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  type MixError = { versionId: string; operationId: string; severity: 'critical' | 'noncritical'; reason: string }
  api.post<{ Params: { orderId: string }; Body: MixError }>(root + '/:orderId/mix-errors', {
    schema: { params: orderParams, body: object({
      versionId: uuid, operationId: uuid, severity: { enum: ['critical', 'noncritical'] }, reason: text(500),
    }) },
  }, async (request, reply) => {
    const id = request.params.orderId.toLowerCase()
    const { severity, versionId, operationId } = request.body
    const outcome = await runWrite(request, 'mix_error', [id, canonicalJson(request.body)], 'engineering', async (tx, actor) => {
      const org = actor.org_id
      const reason = request.body.reason.trim()
      if (!reason) return invalid('Обоснуйте критичность ошибки')
      const order = await detail(tx, org, id)
      const mix = order.routeConfirmation?.mixingOperation
      if (!mix || mix.closed || mix.operationId !== operationId.toLowerCase() || order.approvedVersionId !== versionId.toLowerCase() ||
          (order.versionError && (order.versionError.operationId !== mix.operationId || order.versionError.severity === 'critical' || severity !== 'critical'))) {
        return fail(409, 'version_stale', 'Проверьте версию, замес и ранее зарегистрированные ошибки')
      }
      const { rows: [error] } = await tx.query(`
        INSERT INTO mix_version_errors(org_id,order_id,version_id,operation_id,start_id,severity,reason,author_id)
        VALUES ($1,$2,$3,$4,(SELECT id FROM start_authorizations WHERE org_id=$1 AND operation_id=$4 AND used_at IS NOT NULL),
          $5,$6,$7) RETURNING id, start_id`, [org, id, versionId, operationId, severity, reason, actor.employee_id])
      await audit(tx, org, 'production_order_mix_error', { actor: actor.employee_id, device: actor.device_id, reason,
        detail: { orderId: id, operationId, versionId, severity, errorId: error.id, startAuthorizationId: error.start_id } })
      return { status: 200, body: await detail(tx, org, id) }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  type ProposalParams = { orderId: string; proposalId: string }
  const proposalParams = object({ orderId: uuid, proposalId: uuid })
  const proposalPath = proposals + '/:proposalId'
  async function reviewProposal(tx: PoolClient, org: string, id: string, proposalId: string) {
    const { rows: [proposal] } = await tx.query<{ base: string; operation: string; snapshot: Snapshot }>(`
      SELECT v.base_version_id AS base, a.response->>'operationId' AS operation, v.snapshot
      FROM production_order_versions v JOIN command_idempotency a ON a.org_id=v.org_id AND a.actor_scope=v.author_id::text
        AND a.response->>'baseVersionId'=v.base_version_id::text AND a.response->>'orderId'=v.order_id::text
        AND a.operation='production_order_propose_mix' AND a.status_code=200 AND a.response->>'proposalId'=v.id::text
      WHERE (v.org_id,v.order_id,v.id)=($1,$2,$3) AND v.proposal
        AND v.card_draft_version_id IS NULL AND v.tech_card_version_id IS NOT DISTINCT FROM
          (SELECT tech_card_version_id FROM production_order_versions WHERE id=v.base_version_id)`, [org, id, proposalId])
    if (!proposal) return missing()
    const { base, operation } = proposal
    await routeRequirements(tx, org, id, base, true)
    const { snapshot } = await currentOrder(tx, org, id)
    const { compare, preview } = await activeRevision(tx, org, id, base, operation, proposalId, snapshot, fail)
    const diff = compare(proposal.snapshot)
    return { diff, snapshot: proposal.snapshot, preview: (actor: AuthorizedActor) => preview(actor, diff) }
  }

  api.get<{ Params: ProposalParams }>(proposalPath, { schema: { params: proposalParams } },
    request => withAccess(request, 'read', 'chief', async (tx, actor) => {
      const review = await reviewProposal(tx, actor.org_id, request.params.orderId.toLowerCase(), request.params.proposalId.toLowerCase())
      return review.preview(actor)
    }, { bindWebSession: true }))

  type MixDecision = { applicability: Applicability; baseVersionId: string; operationId: string; action: 'approve' | 'force_approve'; reason?: string }
  api.post<{ Params: ProposalParams; Body: MixDecision }>(proposalPath + '/decision', {
    schema: { params: proposalParams, body: object({
      baseVersionId: uuid, operationId: uuid, action: { enum: ['approve', 'force_approve'] }, reason: text(500),
      applicability: object({ kind: { enum: ['planned','noncritical'] }, errorId: uuid,
        continuation: { const: 'current_cycle' }, reason: text(500) }, ['kind','continuation','reason']),
    }, ['baseVersionId', 'operationId', 'action', 'applicability']) },
  }, async (request, reply) => {
    const id = request.params.orderId.toLowerCase()
    const version = request.params.proposalId.toLowerCase()
    const { action, operationId, baseVersionId } = request.body
    const forced = action === 'force_approve'
    const outcome = await runWrite(request, 'decide_mix', [id, version, canonicalJson(request.body)], forced ? 'chief' : 'technologist', async (tx, actor) => {
      const reason = request.body.reason?.trim()
      if (forced && !reason) return invalid('Укажите причину форсированного утверждения')
      const org = actor.org_id
      const applicability = { ...request.body.applicability, reason: request.body.applicability.reason.trim() }
      if (!applicability.reason) return invalid('Обоснуйте продолжение текущего цикла')
      if ((applicability.kind === 'noncritical') !== !!applicability.errorId) return invalid('Проверьте ссылку на ошибку')
      const error = await versionError(tx, org, operationId)
      if (error?.id !== applicability.errorId || (error && (error.severity !== 'noncritical' || !error.startId))) {
        return fail(409, 'quality_restricted', 'Проверьте решение об ошибке версии')
      }
      const { diff, snapshot } = await reviewProposal(tx, org, id, version)
      if (diff.operationId !== operationId.toLowerCase() || diff.baseVersionId !== baseVersionId.toLowerCase() ||
          (await tx.query('SELECT 1 FROM order_decisions WHERE (org_id,order_id,version_id)=($1,$2,$3)', [org, id, version])).rowCount) {
        return fail(409, 'version_stale', 'Обновите предложение и решения по ПЗ')
      }
      const { blockers } = await validatePlan(tx, org, snapshot, id)
      if (blockers.length) return fail(409, 'invalid_request', blockers.join('. '), { routeBlockers: blockers })
      await recordDecision(tx, actor, id, version, action, reason || 'Проверено технологом', applicability)
      return { status: 200, body: await detail(tx, org, id) }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.post<{ Params: { orderId: string }; Body: Revision }>(root + '/:orderId/versions', {
    bodyLimit: 48 * 1024,
    schema: { params: orderParams, body: object({
      baseVersionId: uuid, reason: text(500), title: text(160), description: text(4000),
      plan: { ...orderPlanSchema, properties: Object.fromEntries(Object.entries(orderPlanSchema.properties).filter(([name]) => name !== 'source')) },
      preparationChanges: preparationChangesSchema,
      proposedItems: proposedItemsSchema, cardDraft: { type: 'boolean' },
      replacementCard: object({ cardId: uuid, versionId: uuid }, ['cardId']),
    }, ['baseVersionId', 'reason', 'title', 'description', 'plan']) },
  }, async (request, reply) => {
    const input = request.body
    const id = request.params.orderId.toLowerCase()
    const outcome = await runWrite(request, 'revise', [id, canonicalJson(input)], 'engineering', async (tx, actor) => {
      const order = await currentOrder(tx, actor.org_id, id)
      if (order.status === 'returned' && actor.role !== 'chief') return fail(403, 'permission_denied', 'ПЗ находится на доработке у начальника')
      if (!input.reason.trim()) return invalid('Укажите причину изменения')
      const base = input.baseVersionId.toLowerCase()
      const basis = (await tx.query<{ tech_card_version_id: string | null; snapshot: Snapshot }>(`
        SELECT tech_card_version_id,snapshot FROM production_order_versions WHERE (org_id,order_id,id)=($1,$2,$3) AND NOT proposal`,
      [actor.org_id, id, base])).rows[0]
      if (!basis) return invalid('Выберите базовую версию этого ПЗ')
      const proposed = input.proposedItems?.map(normalizeItem) ?? basis.snapshot.proposedItems
      if (actor.role !== 'chief' && canonicalJson(input.plan.route?.selections ?? []) !== canonicalJson(basis.snapshot.plan.route?.selections ?? [])) {
        return fail(403, 'permission_denied', 'Объёмы полуфабрикатов выбирает начальник')
      }
      const replacement = input.replacementCard && (await publishedCard(tx, actor.org_id,
        input.replacementCard.cardId, input.replacementCard.versionId) ?? withdrawn())
      const card = replacement?.versionId ?? basis.tech_card_version_id
      const snapshot: Snapshot = { title: input.title.trim(), description: input.description, plan: { ...input.plan }, proposedItems: proposed }
      if (replacement) applyCard(snapshot.plan, replacement)
      else if (card) {
        const stageDependencies = basis.snapshot.plan.requirements?.stageDependencies
        const recipeBasis = basis.snapshot.plan.requirements?.recipeBasis
        const submitted = snapshot.plan.requirements?.stageDependencies
        if (submitted !== undefined && canonicalJson(submitted) !== canonicalJson(stageDependencies ?? null)) {
          return invalid('Измените зависимости в версии техкарты и выберите её для ПЗ', ['Зависимости стадий'])
        }
        const submittedBasis = snapshot.plan.requirements?.recipeBasis
        if (submittedBasis !== undefined && canonicalJson(submittedBasis) !== canonicalJson(recipeBasis ?? null)) {
          return invalid('Измените базовую массу в версии техкарты и выберите её для ПЗ', ['Базовая масса рецептуры'])
        }
        snapshot.plan.requirements = { ...snapshot.plan.requirements, stageDependencies, recipeBasis }
      } else if (basis.snapshot.plan.requirements?.recipeBasis && !snapshot.plan.requirements?.recipeBasis) {
        snapshot.plan.requirements = { ...snapshot.plan.requirements, recipeBasis: basis.snapshot.plan.requirements.recipeBasis }
      }
      if (!replacement) {
        const previous = basis.snapshot.plan.requirements?.mixOutputs
        const submitted = snapshot.plan.requirements?.mixOutputs
        if (card && submitted !== undefined && canonicalJson(submitted) !== canonicalJson(previous ?? null)) {
          return invalid('Измените выходы замеса в новой версии техкарты')
        }
        if (previous && submitted === undefined) snapshot.plan.requirements = { ...snapshot.plan.requirements, mixOutputs: previous }
        const batches = snapshot.plan.route?.batches
        const prior = basis.snapshot.plan.route?.batches
        if (prior?.some(row => row.mixType) && batches?.some(row => !row.mixType)) {
          return invalid('При изменении плана сохраните явный вид каждой группы замесов')
        }
      }
      const route = snapshot.plan.route
      const requirements = snapshot.plan.requirements
      const rows = protectPreparation(basis.snapshot.plan.requirements?.materials, requirements?.materials,
        input.preparationChanges, invalid, replacement ? 'copy' : 'edit')
      if (requirements?.materials) snapshot.plan.requirements = { ...requirements, materials: rows }
      const previousMixingStage = basis.snapshot.plan.route?.mixingStage
      if (route?.mixing && route.mixingStage === undefined && previousMixingStage !== undefined) {
        snapshot.plan.route = { ...route, mixingStage: previousMixingStage }
      }
      snapshot.plan.priority ??= 'normal'
      await validatePlan(tx, actor.org_id, snapshot)
      const proposal = base !== order.currentVersionId
      // Moving the current pointer would remove a running operation from the issued queue.
      if (!proposal && order.status === 'approved' && (await tx.query(`
        SELECT 1 FROM start_authorizations a
        WHERE (a.org_id,a.order_id,a.order_version_id)=($1,$2,$3) AND a.used_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM closed_operations c WHERE (c.org_id,c.operation_id)=(a.org_id,a.operation_id))`,
      [actor.org_id, id, base])).rowCount) {
        return fail(409, 'invalid_request', 'Операция начата. Смена версии требует подтверждения оператора и недоступна через изменение ПЗ')
      }
      let cardDraft: string | undefined
      if (!proposal && input.cardDraft) {
        const result = snapshot.plan.result!
        if (!card) return invalid('Для отдельной версии выберите действующую техкарту')
        const cardSource = await publishedCard(tx, actor.org_id, undefined, card) ?? withdrawn()
        const publishedResult = (await tx.query('SELECT 1 FROM items WHERE (org_id,id)=($1,$2)', [actor.org_id, result.itemId])).rowCount
        protectPreparation(cardSource.requirements.materials, rows, input.preparationChanges, invalid, 'copy')
        cardDraft = await draftCardFromOrder(tx, actor.org_id, actor.employee_id, card, input.reason.trim(), {
          applicability: { product: cardSource.requirements.applicability!.product,
            format: result.format ?? cardSource.requirements.applicability!.format,
            resultKind: result.kind!, itemId: publishedResult ? result.itemId : undefined },
          ...snapshot.plan.requirements,
        }, fail)
      }
      // The projection must leave approved before changing an approved version pointer.
      if (!proposal && order.status === 'approved') {
        await tx.query("UPDATE production_orders SET status='submitted' WHERE (org_id,id)=($1,$2)", [actor.org_id, id])
      }
      const versionId = await appendVersion(tx, actor, id, snapshot, { base, card, cardDraft, reason: input.reason.trim(), proposal })
      await audit(tx, actor.org_id, proposal ? 'production_order_proposed' : 'production_order_revised', {
        actor: actor.employee_id, device: actor.device_id, reason: input.reason.trim(), detail: { orderId: id, versionId },
      })
      if (proposal) return { status: 409, body: { code: 'version_stale', message: 'Предложение сохранено для разбора',
        proposalId: versionId, currentVersionId: order.currentVersionId } }
      return { status: 200, body: await detail(tx, actor.org_id, id) }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.put<{ Params: { orderId: string }; Body: RouteConfirmationInput }>(root + '/:orderId/route', {
    schema: { params: orderParams, body: routeConfirmationSchema },
  }, async (request, reply) => {
    const id = request.params.orderId.toLowerCase()
    const input = request.body
    const version = input.baseVersionId.toLowerCase()
    const outcome = await runWrite(request, 'confirm_route', [id, canonicalJson(input)], 'chief', async (tx, actor) => {
      const { stages, stageDependencies } = await routeRequirements(tx, actor.org_id, id, version)
      await confirmRoute(tx, actor, { id, versionId: version, stages, stageDependencies },
        input.operations, fail)
      return { status: 200, body: await detail(tx, actor.org_id, id) }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.put<{ Params: { orderId: string; operationId: string }; Body: { baseVersionId: string } }>(
    root + '/:orderId/operations/:operationId/issue', {
      schema: { params: object({ orderId: uuid, operationId: uuid }), body: object({ baseVersionId: uuid }) },
    }, async (request, reply) => {
      const id = request.params.orderId.toLowerCase()
      const operationId = request.params.operationId.toLowerCase()
      const version = request.body.baseVersionId.toLowerCase()
      const outcome = await runWrite(request, 'issue_operation', [id, version, operationId], 'chief', async (tx, actor) => {
        await routeRequirements(tx, actor.org_id, id, version)
        const receipt = await issueRouteOperation(tx, actor, id, version, operationId, fail)
        return { status: 200, body: receipt }
      })
      return reply.code(outcome.status).send(outcome.body)
    },
  )

  api.patch<{ Params: { operationId: string }; Body: { queueRank: number; reason: string } }>(
    '/operations/:operationId/queue', {
      schema: { params: object({ operationId: uuid }), body: object({
        queueRank: { type: 'integer', minimum: 0 }, reason: text(500),
      }) },
    }, async (request, reply) => {
      const operationId = request.params.operationId.toLowerCase()
      const { queueRank } = request.body
      const reason = request.body.reason.trim()
      const revision = request.headers['x-queue-revision']
      const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
        if (actor.role !== 'chief' && actor.role !== 'supervisor') {
          return fail(403, 'permission_denied', 'Порядок меняет начальник или мастер участка')
        }
        if (!reason) return invalid('Укажите причину перестановки')
        if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) {
          return invalid('Требуется ревизия полной очереди участка')
        }
        const org = actor.org_id
        const operation = (await tx.query<{ workshopId: string }>(`
          SELECT o.workshop_id AS "workshopId" FROM operations o
          JOIN operation_issues i ON i.operation_id=o.id
          WHERE (o.org_id,o.id)=($1,$2)`, [org, operationId])).rows[0]
        if (!operation) return fail(404, 'not_found', 'Выданная операция не найдена')
        const workshop = operation.workshopId
        const rows = await workshopQueue(tx, actor, workshop, {}, fail)
        return command(tx, request, org, actor.employee_id, 'workshop_queue_reorder',
          [operationId, queueRank, reason, revision], async () => {
            if (revision !== queueRevision(workshop, rows)) {
              return fail(409, 'version_stale', 'Обновите очередь участка перед перестановкой')
            }
            const index = rows.findIndex(row => row.operationId === operationId)
            if (index === -1) return fail(409, 'version_stale', 'Требуется выданная операция текущей утверждённой версии ПЗ')
            const first = rows[index]
            const second = rows[queueRank]
            if (!second || Math.abs(index - queueRank) !== 1 || first.priority !== second.priority) {
              return invalid('В этом срезе доступны соседние операции одного приоритета')
            }
            await routeRequirements(tx, org, first.orderId, first.versionId)
            await routeRequirements(tx, org, second.orderId, second.versionId)
            await swapQueuePositions(tx, actor, workshop, first, second, reason)
            return { status: 200, body: queueEntry(first) }
          })
      })
      return reply.code(outcome.status).send(outcome.body)
    },
  )

  registerOperationAssignments(api, { withAccess, command, fail }, routeRequirements)

  api.post<{ Params: { orderId: string }; Body: Decision }>(root + '/:orderId/decision', {
    schema: { params: orderParams, body: object({
      baseVersionId: uuid, action: { enum: decisionActions }, reason: text(500),
    }, ['baseVersionId', 'action']) },
  }, async (request, reply) => {
    const id = request.params.orderId.toLowerCase()
    const { baseVersionId, action } = request.body
    const role = action === 'force_approve' || action === 'resubmit' ? 'chief'
      : action === 'approve' || action === 'return' ? 'technologist' : 'engineering'
    const outcome = await runWrite(request, 'decide', [id, canonicalJson(request.body)], role, async (tx, actor) => {
      const order = await currentOrder(tx, actor.org_id, id)
      const version = baseVersionId.toLowerCase()
      const stale = () => fail(409, 'version_stale', 'Обновите состояние ПЗ перед принятием решения', { currentVersionId: order.currentVersionId })
      if (version !== order.currentVersionId) return stale()
      const reason = request.body.reason?.trim()
      if (!reason && action !== 'approve' && action !== 'resubmit') return invalid('Укажите комментарий или причину', ['Причина'])
      if (action === 'return') {
        if (order.status !== 'submitted') return stale()
        await tx.query("UPDATE production_orders SET status='returned' WHERE (org_id,id)=($1,$2)", [actor.org_id, id])
      } else if (action === 'resubmit') {
        if (order.status !== 'returned') return stale()
        const sameVersion = await tx.query("SELECT 1 FROM order_decisions WHERE (org_id,order_id,version_id,action)=($1,$2,$3,'return')",
          [actor.org_id, id, version])
        if (sameVersion.rowCount) return invalid('Сначала сохраните исправленную версию ПЗ')
        if (order.cardVersionId && !await publishedCard(tx, actor.org_id, undefined, order.cardVersionId)) return withdrawn()
        await validatePlan(tx, actor.org_id, order.snapshot, order.id)
        await tx.query("UPDATE production_orders SET status='submitted' WHERE (org_id,id)=($1,$2)", [actor.org_id, id])
      } else if (action === 'approve' || action === 'force_approve') {
        if (order.status !== 'submitted' && !(action === 'force_approve' && order.status === 'returned')) return stale()
        await approve(tx, actor, order, (await validatePlan(tx, actor.org_id, order.snapshot, order.id)).blockers)
      } else {
        if (order.status !== 'approved' || !order.cardVersionId ||
            await publishedCard(tx, actor.org_id, undefined, order.cardVersionId)) return stale()
        const exists = await tx.query(`
          SELECT 1 FROM order_decisions WHERE (org_id,order_id,version_id)=($1,$2,$3)
          AND action IN ('continue_after_withdrawal','pause_after_withdrawal')`, [actor.org_id, id, version])
        if (exists.rowCount) return stale()
      }
      await recordDecision(tx, actor, id, version, action, reason || (action === 'approve' ? 'Проверено технологом' : 'Повторное направление'))
      return { status: 200, body: await detail(tx, actor.org_id, id) }
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  return async (tx: PoolClient, actor: AuthorizedActor, order: string, version: string) =>
    (await reviewProposal(tx, actor.org_id, order, version)).preview(actor)
}
