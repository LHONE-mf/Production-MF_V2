import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { normalizeItem, proposedItemsSchema, publishOrderItems } from '../catalog.js'
import type { CatalogItem } from '../catalog.js'
import { audit, canonicalJson, uuidPattern } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { incompletePlanRows, orderPlanSchema, stageGraphIssue } from '../documents/order-planning.js'
import type { OrderPlan } from '../documents/order-planning.js'
import { draftCardFromOrder, publishedCard } from '../documents/tech-cards.js'
import { confirmRoute, confirmedRoute, issueRouteOperation, routeConfirmationSchema } from './route-confirmation.js'
import type { RouteConfirmationInput } from './route-confirmation.js'
import { queueEntry, queueRevision, swapQueuePositions, workshopQueue } from './workshop-queue.js'

const root = '/production-orders'
const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number) => ({
  type: 'string', maxLength, pattern: '^[^\\u0000\\uD800-\\uDFFF]*$',
})
const object = (properties: object, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const orderParams = object({ orderId: uuid })
const draftInputs = { draftId: uuid, draftRevision: { type: 'integer', minimum: 1, maximum: 2147483647 } }
const decisionActions = ['approve', 'force_approve', 'return', 'resubmit', 'continue_after_withdrawal', 'pause_after_withdrawal'] as const
const massUnits = new Set(['mg', 'g', 'kg', 't', 'мг', 'г', 'кг', 'т'])

type DraftInput = { draftId: string; draftRevision: number }
type Submission = DraftInput & { orderId: string; action?: 'submit' | 'force_approve'; reason?: string }
type Decision = { baseVersionId: string; action: typeof decisionActions[number]; reason?: string }
type Revision = {
  baseVersionId: string; reason: string; title: string; description: string; plan: Omit<OrderPlan, 'source'>;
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

export function registerProductionOrders(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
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

  async function routeRequirements(tx: PoolClient, org: string, id: string, version: string) {
    const order = await currentOrder(tx, org, id)
    if (order.status !== 'approved' || order.approvedVersionId !== version || order.currentVersionId !== version) {
      return fail(409, 'version_stale', 'Требуется текущая утверждённая версия ПЗ', { currentVersionId: order.currentVersionId })
    }
    if (order.cardVersionId && !await publishedCard(tx, org, undefined, order.cardVersionId)) {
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

  async function detail(tx: PoolClient, org: string, id: string) {
    const { rows } = await tx.query(`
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
          'authorId',d.author_id,'at',d.at) ORDER BY d.at,d.action)
          FROM order_decisions d WHERE (d.org_id,d.order_id)=(o.org_id,o.id)), '[]') AS decisions
      FROM production_orders o WHERE o.org_id=$1 AND o.id=$2`, [org, id])
    const order = rows[0] ?? missing()
    if (order.status === 'approved') {
      const confirmation = await confirmedRoute(tx, org, id, order.approvedVersionId)
      if (confirmation) order.routeConfirmation = confirmation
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
      }
      plan.result = { kind: saved.result?.kind, itemId: saved.result?.itemId, format: saved.result?.format, ...plan.result }
      plan.route = { mixing: copiedRoute?.mixing, batches: copiedRoute?.batches, needs: copiedRoute?.needs, ...plan.route }
    }
    plan.priority ??= 'normal'
    return { snapshot: { title: found.spec.title.trim(), description: found.spec.description, plan,
      proposedItems: found.spec.proposedItems ?? [] }, source, cardVersionId }
  }

  async function validatePlan(tx: PoolClient, org: string, snapshot: Snapshot) {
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
    if (route?.batches?.some(batch => !massUnits.has(batch.unit))) return invalid('Для замесов укажите единицу массы')
    const stages = requirements!.operations!.map(operation => operation.stage.trim().toLowerCase())
    if (new Set(stages).size !== stages.length) return invalid('Стадии маршрута должны иметь разные названия')
    if (requirements?.stageDependencies !== undefined) {
      const issue = stageGraphIssue(requirements.operations?.map(operation => operation.stage) ?? [], requirements.stageDependencies)
      if (issue) return invalid(issue, ['Зависимости стадий'])
    }
    const materials = requirements?.materials?.map(material => material.itemId.toLowerCase()) ?? []
    if (new Set(materials).size !== materials.length) return invalid('Материал рецептуры указан несколько раз')
    if (route?.mixing && !materials.length) return invalid('Укажите плановую рецептуру замесов', ['Рецептура'])
    const needs = route?.needs ?? []
    const needIds = needs.map(need => need.itemId.toLowerCase())
    const { rows } = await tx.query<Pick<CatalogItem, 'itemId' | 'kind' | 'unit'>>(`
      SELECT id AS "itemId",kind,unit FROM items WHERE org_id=$1 AND id=ANY($2::uuid[])`,
    [org, [result!.itemId, ...materials, ...needIds]])
    const catalog = new Map(rows.map(item => [item.itemId, item]))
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
    const unavailable = needIds.length > 0 || Boolean(route?.selections?.length) ||
      materials.some(id => catalog.get(id)?.kind === 'intermediate')
    return unavailable ? ['Отсутствуют подтверждённые сведения о происхождении, производственном качестве и совместимости полуфабрикатов'] : []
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

  async function recordDecision(tx: PoolClient, actor: AuthorizedActor, id: string, version: string, action: string, reason: string) {
    await tx.query('INSERT INTO order_decisions (org_id,order_id,version_id,action,reason,author_id) VALUES ($1,$2,$3,$4,$5,$6)',
      [actor.org_id, id, version, action, reason, actor.employee_id])
    await audit(tx, actor.org_id, 'production_order_' + action, {
      actor: actor.employee_id, device: actor.device_id, reason, detail: { orderId: id, versionId: version },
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

  function runWrite(request: FastifyRequest, name: string, payload: unknown[], chiefOnly: boolean,
    run: (tx: PoolClient, actor: AuthorizedActor) => Promise<{ status: number; body: unknown }>,
  ) {
    return withAccess(request, 'write', 'engineering', async (tx, actor) => {
      requireRole(actor.role, chiefOnly)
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
    return rows.map(queueEntry)
  }))

  api.get<{ Querystring: { workshopId: string } }>('/operations/my-assignments', {
    schema: { querystring: object({ workshopId: uuid }) },
  }, request => withAccess(request, 'read', 'active', async (tx, actor) => {
    if (actor.role !== 'operator') {
      return fail(403, 'permission_denied', 'Личные назначения доступны оператору')
    }
    const rows = await workshopQueue(tx, actor, request.query.workshopId.toLowerCase(), { own: true }, fail)
    return rows.map(({ operationId }) => operationId)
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

  api.post<{ Body: DraftInput }>(root + '/validate', { schema: { body: object(draftInputs) } },
    request => withAccess(request, 'read', 'chief', async (tx, actor) => {
      const { snapshot, cardVersionId } = await draftSnapshot(tx, actor, request.body)
      return { snapshot, cardVersionId, routeBlockers: await validatePlan(tx, actor.org_id, snapshot) }
    }))

  api.post<{ Body: Submission }>(root, { schema: { body: object({
    ...draftInputs, orderId: uuid, action: { enum: ['submit', 'force_approve'] }, reason: text(500),
  }, ['draftId', 'draftRevision', 'orderId']) } }, async (request, reply) => {
    const input = request.body
    const outcome = await runWrite(request, 'create', [canonicalJson(input)], true, async (tx, actor) => {
      const forced = input.action === 'force_approve'
      const reason = input.reason?.trim()
      if (forced && !reason) return invalid('Укажите причину форсированного утверждения', ['Причина'])
      const { snapshot, source, cardVersionId } = await draftSnapshot(tx, actor, input)
      const blockers = await validatePlan(tx, actor.org_id, snapshot)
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

  api.post<{ Params: { orderId: string }; Body: Revision }>(root + '/:orderId/versions', {
    bodyLimit: 48 * 1024,
    schema: { params: orderParams, body: object({
      baseVersionId: uuid, reason: text(500), title: text(160), description: text(4000),
      plan: { ...orderPlanSchema, properties: Object.fromEntries(Object.entries(orderPlanSchema.properties).filter(([name]) => name !== 'source')) },
      proposedItems: proposedItemsSchema, cardDraft: { type: 'boolean' },
      replacementCard: object({ cardId: uuid, versionId: uuid }, ['cardId']),
    }, ['baseVersionId', 'reason', 'title', 'description', 'plan']) },
  }, async (request, reply) => {
    const input = request.body
    const id = request.params.orderId.toLowerCase()
    const outcome = await runWrite(request, 'revise', [id, canonicalJson(input)], false, async (tx, actor) => {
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
        const submitted = snapshot.plan.requirements?.stageDependencies
        if (submitted !== undefined && canonicalJson(submitted) !== canonicalJson(stageDependencies ?? null)) {
          return invalid('Измените зависимости в версии техкарты и выберите её для ПЗ', ['Зависимости стадий'])
        }
        snapshot.plan.requirements = { ...snapshot.plan.requirements, stageDependencies }
      }
      snapshot.plan.priority ??= 'normal'
      await validatePlan(tx, actor.org_id, snapshot)
      const proposal = base !== order.currentVersionId
      let cardDraft: string | undefined
      if (!proposal && input.cardDraft) {
        const result = snapshot.plan.result!
        if (!card) return invalid('Для отдельной версии выберите действующую техкарту')
        const cardSource = await publishedCard(tx, actor.org_id, undefined, card) ?? withdrawn()
        const publishedResult = (await tx.query('SELECT 1 FROM items WHERE (org_id,id)=($1,$2)', [actor.org_id, result.itemId])).rowCount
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
    const outcome = await runWrite(request, 'confirm_route', [id, canonicalJson(input)], true, async (tx, actor) => {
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
      const outcome = await runWrite(request, 'issue_operation', [id, version, operationId], true, async (tx, actor) => {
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

  api.post<{ Params: { operationId: string }; Body: { employeeId: string; reason: string } }>(
    '/operations/:operationId/assignment', {
      schema: { params: object({ operationId: uuid }), body: object({ employeeId: uuid, reason: text(500) }) },
    }, async (request, reply) => {
      const operationId = request.params.operationId.toLowerCase()
      const employeeId = request.body.employeeId.toLowerCase()
      const reason = request.body.reason.trim()
      const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
        if (actor.role !== 'chief' && actor.role !== 'supervisor') {
          return fail(403, 'permission_denied', 'Оператора назначает начальник или мастер участка')
        }
        if (!reason) return invalid('Укажите причину назначения')
        const org = actor.org_id
        const operation = (await tx.query<{ orderId: string; versionId: string; workshopId: string; stage: string }>(`
          SELECT o.order_id AS "orderId", o.order_version_id AS "versionId", o.workshop_id AS "workshopId", o.stage
          FROM operations o JOIN operation_issues i ON (i.org_id,i.operation_id)=(o.org_id,o.id)
          WHERE (o.org_id,o.id)=($1,$2)
            AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
              WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(o.org_id,o.workshop_id,$4)))
            AND NOT EXISTS (SELECT 1 FROM operation_dependencies d
              WHERE (d.org_id,d.order_id,d.order_version_id,d.successor_id)=(o.org_id,o.order_id,o.order_version_id,o.id))`,
        [org, operationId, actor.role === 'chief', actor.employee_id])).rows[0]
        if (!operation) return fail(404, 'not_found', 'Выданная начальная операция не найдена')
        return command(tx, request, org, actor.employee_id, 'operation_assign', [operationId, employeeId, reason], async () => {
          await routeRequirements(tx, org, operation.orderId, operation.versionId)
          const eligible = await tx.query(`
            SELECT 1 FROM employees e JOIN employee_workshops ew ON (ew.org_id,ew.employee_id)=(e.org_id,e.id)
            WHERE (e.org_id,e.id,ew.workshop_id)=($1,$2,$3) AND e.role='operator' AND e.blocked_at IS NULL`,
          [org, employeeId, operation.workshopId])
          if (!eligible.rowCount) return fail(403, 'permission_denied', 'Выберите действующего оператора этого участка')
          const { orderId, versionId, workshopId } = operation
          const inserted = await tx.query(`
            INSERT INTO operation_assignments (org_id,order_id,order_version_id,operation_id,employee_id,author_id,reason)
            VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (operation_id) DO NOTHING`,
          [org, orderId, versionId, operationId, employeeId, actor.employee_id, reason])
          const assignment = (await tx.query<{ employeeId: string; authorId: string; reason: string; assignedAt: Date }>(`
            SELECT employee_id AS "employeeId", author_id AS "authorId", reason, at AS "assignedAt"
            FROM operation_assignments WHERE (org_id,operation_id)=($1,$2)`, [org, operationId])).rows[0]
          if (assignment.employeeId !== employeeId || assignment.reason !== reason) {
            return fail(409, 'version_stale', 'Оператор уже назначен на эту операцию')
          }
          if (inserted.rowCount) {
            await audit(tx, org, 'operation_assigned', { actor: actor.employee_id, employee: employeeId, device: actor.device_id,
              reason, detail: { operationId, orderId, versionId, workshopId } })
          }
          return { status: 200, body: { operationId, ...operation, status: 'planned', assignment } }
        })
      })
      return reply.code(outcome.status).send(outcome.body)
    },
  )

  api.post<{ Params: { orderId: string }; Body: Decision }>(root + '/:orderId/decision', {
    schema: { params: orderParams, body: object({
      baseVersionId: uuid, action: { enum: decisionActions }, reason: text(500),
    }, ['baseVersionId', 'action']) },
  }, async (request, reply) => {
    const id = request.params.orderId.toLowerCase()
    const { baseVersionId, action } = request.body
    const chiefOnly = action === 'force_approve' || action === 'resubmit'
    const outcome = await runWrite(request, 'decide', [id, canonicalJson(request.body)], chiefOnly, async (tx, actor) => {
      if ((action === 'approve' || action === 'return') && actor.role !== 'technologist') {
        return fail(403, 'permission_denied', 'Обычное решение принимает технолог')
      }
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
        await validatePlan(tx, actor.org_id, order.snapshot)
        await tx.query("UPDATE production_orders SET status='submitted' WHERE (org_id,id)=($1,$2)", [actor.org_id, id])
      } else if (action === 'approve' || action === 'force_approve') {
        if (order.status !== 'submitted' && !(action === 'force_approve' && order.status === 'returned')) return stale()
        await approve(tx, actor, order, await validatePlan(tx, actor.org_id, order.snapshot))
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
}
