import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { canonicalJson, uuidPattern } from '../db.js'
import type { RouteAccess } from '../identity/route-access.js'
import { mixOutputIssue, orderPlanSchema, preparationChangesSchema, protectPreparation, stageGraphIssue } from './order-planning.js'
import type { OrderPlan, PreparationChange } from './order-planning.js'

const readRoles = ['chief', 'technologist']
const root = '/production-orders/tech-cards'
const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number) => ({
  type: 'string', minLength: 1, maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$',
})
const object = (properties: object, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const { construction, materials, targets, criteria, stageDependencies, mixOutputs, recipeBasis } = orderPlanSchema.properties.requirements.properties
const versionFields = {
  reason: text(500),
  requirements: object({
    construction, targets, criteria, stageDependencies, mixOutputs, recipeBasis,
    applicability: object({
      product: text(160), format: text(80), resultKind: { enum: ['intermediate', 'finished'] }, itemId: uuid,
    }, ['product', 'format', 'resultKind']),
    operations: { type: 'array', maxItems: 20, items: object({
      stage: text(80), critical: { type: 'boolean' }, requirements: text(2500),
    }) },
    materials,
  }, []),
}
type Requirements = NonNullable<OrderPlan['requirements']> & {
  applicability?: { product: string; format: string; resultKind: 'intermediate' | 'finished'; itemId?: string };
}
type VersionInput = { reason: string; requirements: Requirements }
type Revision = VersionInput & { baseVersionId?: string; preparationChanges?: PreparationChange[] }
type Decision = { action: 'publish' | 'withdraw'; reason: string; severity?: 'critical' | 'noncritical' }
type CardParams = { cardId: string }
type VersionParams = CardParams & { versionId: string }

const decisionView = `
  SELECT jsonb_agg(jsonb_build_object('status', d.status, 'reason', d.reason,
    'severity', d.severity, 'authorId', d.author_id, 'at', d.at) ORDER BY d.at, d.status)
  FROM tech_card_version_decisions d WHERE (d.org_id,d.version_id)=(v.org_id,v.id)`
const versionView = `jsonb_build_object(
  'versionId', v.id, 'version', v.version, 'baseVersionId', v.base_version_id,
  'authorId', v.author_id, 'reason', v.reason, 'at', v.at, 'requirements', v.requirements,
  'status', COALESCE((SELECT d.status FROM tech_card_version_decisions d
    WHERE (d.org_id,d.version_id)=(v.org_id,v.id) ORDER BY d.status DESC LIMIT 1),
    CASE WHEN v.proposal THEN 'proposal' ELSE 'draft' END),
  'decisions', COALESCE((${decisionView}), '[]'::jsonb)
)`

async function appendVersion(tx: PoolClient, org: string, author: string, card: string, input: VersionInput,
  number: number, base?: string, proposal = false,
) {
  const id = randomUUID()
  await tx.query(`INSERT INTO tech_card_versions (org_id,id,card_id,version,base_version_id,proposal,author_id,reason,requirements)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [org, id, card, number, base ?? null, proposal, author, input.reason.trim(), input.requirements])
  return id
}

export async function publishedCard(tx: PoolClient, org: string, card?: string, version?: string) {
  if (!card && !version) return undefined
  return (await tx.query<{ cardId: string; versionId: string; requirements: Requirements }>(`
    SELECT v.card_id AS "cardId", v.id AS "versionId", v.requirements
    FROM tech_card_versions v
    WHERE v.org_id=$1 AND ($2::uuid IS NULL OR v.card_id=$2) AND ($3::uuid IS NULL OR v.id=$3)
      AND EXISTS (SELECT 1 FROM tech_card_version_decisions d WHERE (d.org_id,d.version_id)=(v.org_id,v.id) AND d.status='published')
      AND NOT EXISTS (SELECT 1 FROM tech_card_version_decisions d WHERE (d.org_id,d.version_id)=(v.org_id,v.id) AND d.status='withdrawn')
    ORDER BY v.version DESC LIMIT 1`, [org, card ?? null, version ?? null])).rows[0]
}

export async function draftCardFromOrder(tx: PoolClient, org: string, author: string, base: string,
  reason: string, requirements: Requirements, fail: RouteAccess['fail'],
) {
  const versions = (await tx.query<{ card_id: string; id: string; version: number; proposal: boolean }>(`
    SELECT v.card_id,v.id,v.version,v.proposal
    FROM tech_card_versions b JOIN tech_card_versions v ON (b.org_id,b.card_id)=(v.org_id,v.card_id)
    WHERE b.org_id=$1 AND b.id=$2 ORDER BY v.version DESC`, [org, base])).rows
  const head = versions.find(version => !version.proposal)
  if (head?.id !== base) return fail(409, 'version_stale', 'У техкарты уже есть более новая версия', { currentVersionId: head?.id })
  return appendVersion(tx, org, author, head.card_id, { reason, requirements }, versions[0].version + 1, base)
}

export function registerTechCards(api: FastifyInstance, { withAccess, command, fail }: RouteAccess) {
  function requiredRole(role: string) {
    if (!readRoles.includes(role)) fail(403, 'permission_denied', 'Техкарты доступны начальнику и технологу')
  }
  const missing = () => fail(404, 'not_found', 'Техкарта или её версия не найдена')
  const conflict = (message: string) => fail(409, 'version_stale', message)

  async function validateItems(tx: PoolClient, org: string, requirements: Requirements) {
    const materials = requirements.materials?.map(material => material.itemId.toLowerCase()) ?? []
    if (new Set(materials).size !== materials.length) fail(400, 'invalid_request', 'Материал рецептуры указан несколько раз')
    const operations = requirements.operations?.map(operation => operation.stage.trim().toLowerCase()) ?? []
    if (new Set(operations).size !== operations.length) fail(400, 'invalid_request', 'Названия операций должны различаться')
    if (requirements.stageDependencies !== undefined) {
      const issue = stageGraphIssue(requirements.operations?.map(operation => operation.stage) ?? [], requirements.stageDependencies)
      if (issue) fail(400, 'invalid_request', issue)
    }
    const returned = await tx.query(
      "SELECT 1 FROM items WHERE org_id=$1 AND id=ANY($2::uuid[]) AND kind IN ('raw','material','intermediate')", [org, materials],
    )
    if (returned.rowCount !== materials.length) fail(400, 'invalid_request', 'Выберите материалы своей организации')
    if (requirements.mixOutputs?.length) {
      const items = await tx.query<{ id: string; kind: string; unit: string }>(
        'SELECT id,kind,unit FROM items WHERE org_id=$1 AND id=ANY($2::uuid[])',
        [org, requirements.mixOutputs.map(row => row.itemId)])
      const issue = mixOutputIssue(requirements.mixOutputs, new Map(items.rows.map(item => [item.id, item])))
      if (issue) fail(400, 'invalid_request', issue)
    }
    const target = requirements.applicability
    if (target?.itemId) {
      const item = await tx.query('SELECT 1 FROM items WHERE (org_id,id,kind)=($1,$2,$3)', [org, target.itemId, target.resultKind])
      if (!item.rowCount) fail(400, 'invalid_request', 'Тип результата и позиция номенклатуры не совпали')
    }
  }


  api.get(root, request => withAccess(request, 'read', 'engineering', async (tx, access) => {
    requiredRole(access.role)
    const { rows } = await tx.query(`
      SELECT c.id AS "cardId", c.code, (
        SELECT v.id FROM tech_card_versions v WHERE (v.org_id,v.card_id)=(c.org_id,c.id) AND NOT v.proposal
        ORDER BY v.version DESC LIMIT 1
      ) AS "headVersionId", (
        SELECT v.id FROM tech_card_versions v WHERE (v.org_id,v.card_id)=(c.org_id,c.id)
          AND EXISTS (SELECT 1 FROM tech_card_version_decisions d WHERE (d.org_id,d.version_id)=(v.org_id,v.id) AND d.status='published')
          AND NOT EXISTS (SELECT 1 FROM tech_card_version_decisions d WHERE (d.org_id,d.version_id)=(v.org_id,v.id) AND d.status='withdrawn')
        ORDER BY v.version DESC LIMIT 1
      ) AS "defaultPublishedVersionId", (
        SELECT jsonb_agg(${versionView} ORDER BY v.version DESC)
        FROM tech_card_versions v WHERE (v.org_id,v.card_id)=(c.org_id,c.id)
      ) AS versions
      FROM tech_cards c WHERE c.org_id=$1 ORDER BY lower(c.code), c.id`, [access.org_id])
    return { scopeRevision: Number(access.access_revision), asOf: new Date().toISOString(), cards: rows }
  }))

  api.post<{ Body: VersionInput & { cardId: string; code: string } }>(root, {
    bodyLimit: 256 * 1024,
    schema: { body: object({ ...versionFields, cardId: uuid, code: text(80) }) },
  }, async (request, reply) => {
    const input = request.body
    const outcome = await withAccess(request, 'write', 'engineering', async (tx, access) => {
      requiredRole(access.role)
      const card = input.cardId.toLowerCase()
      const code = input.code.trim()
      return command(tx, request, access.org_id, access.employee_id, 'tech_card_create',
        [card, code, input.reason.trim(), canonicalJson(input.requirements)], async () => {
          await validateItems(tx, access.org_id, input.requirements)
          const made = await tx.query('INSERT INTO tech_cards (org_id,id,code) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
            [access.org_id, card, code])
          if (!made.rowCount) return fail(409, 'item_conflict', 'Этот код или UUID карты уже используется')
          const versionId = await appendVersion(tx, access.org_id, access.employee_id, card, input, 1)
          return { status: 201, body: { cardId: card, versionId, status: 'draft' } }
        })
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.post<{ Params: CardParams; Body: Revision }>(root + '/:cardId/versions', {
    bodyLimit: 256 * 1024,
    schema: { params: object({ cardId: uuid }), body: object({
      ...versionFields, baseVersionId: uuid, preparationChanges: preparationChangesSchema,
    }, ['reason', 'requirements']) },
  }, async (request, reply) => {
    const input = request.body
    const card = request.params.cardId.toLowerCase()
    const base = input.baseVersionId?.toLowerCase()
    const outcome = await withAccess(request, 'write', 'engineering', async (tx, access) => {
      requiredRole(access.role)
      return command(tx, request, access.org_id, access.employee_id, 'tech_card_revise',
        [card, base ?? null, input.reason.trim(), canonicalJson(input.requirements),
          ...(input.preparationChanges ? [canonicalJson(input.preparationChanges)] : [])], async () => {
          const versions = (await tx.query<{
            id: string; version: number; proposal: boolean; mixOutputs?: Requirements['mixOutputs']; recipeBasis?: Requirements['recipeBasis']; materials: Requirements['materials'] | null;
          }>(`
            SELECT id,version,proposal,requirements->'mixOutputs' AS "mixOutputs",requirements->'recipeBasis' AS "recipeBasis",
              CASE WHEN id=$3 THEN requirements->'materials' END AS materials
            FROM tech_card_versions WHERE (org_id,card_id)=($1,$2) ORDER BY version DESC`,
          [access.org_id, card, base ?? null])).rows
          if (!versions.length) return missing()
          const previous = versions.find(version => version.id === base)
          if (!base || !previous) return fail(400, 'invalid_request', 'Выберите базовую версию этой карты')
          const head = versions.find(version => !version.proposal)!
          const proposal = head.id !== base
          const requirements = { ...input.requirements,
            mixOutputs: input.requirements.mixOutputs ?? previous.mixOutputs ?? undefined,
            recipeBasis: input.requirements.recipeBasis ?? previous.recipeBasis ?? undefined }
          await validateItems(tx, access.org_id, requirements)
          const rows = protectPreparation(previous.materials ?? [], requirements.materials, input.preparationChanges,
            message => fail(400, 'invalid_request', message))
          if (requirements.materials) requirements.materials = rows
          const versionId = await appendVersion(tx, access.org_id, access.employee_id, card,
            { reason: input.reason, requirements }, versions[0].version + 1, base, proposal)
          return proposal ? {
            status: 409, body: { code: 'version_stale', message: 'Предложение сохранено. Сверьте его с текущей версией.',
              versionId, currentVersionId: head.id },
          } : { status: 200, body: { versionId, status: 'draft' } }
        })
    })
    return reply.code(outcome.status).send(outcome.body)
  })

  api.post<{ Params: VersionParams; Body: Decision }>(root + '/:cardId/versions/:versionId/decision', {
    schema: { params: object({ cardId: uuid, versionId: uuid }), body: object({
      action: { enum: ['publish', 'withdraw'] }, severity: { enum: ['critical', 'noncritical'] }, reason: text(500),
    }, ['action', 'reason']) },
  }, async (request, reply) => {
    const { action, severity, reason } = request.body
    const card = request.params.cardId.toLowerCase()
    const id = request.params.versionId.toLowerCase()
    const outcome = await withAccess(request, 'write', 'engineering', async (tx, access) => {
      requiredRole(access.role)
      if ((action === 'withdraw') !== Boolean(severity)) fail(400, 'invalid_request', 'Для отзыва укажите критичность')
      return command(tx, request, access.org_id, access.employee_id, 'tech_card_decision',
        [card, id, action, severity ?? null, reason.trim()], async () => {
          const found = (await tx.query<{ proposal: boolean; requirements: Requirements; head: boolean; decisions: string[] }>(`
            SELECT v.proposal, v.requirements, v.id=(SELECT h.id FROM tech_card_versions h
              WHERE (h.org_id,h.card_id)=(v.org_id,v.card_id) AND NOT h.proposal ORDER BY h.version DESC LIMIT 1) AS head,
              ARRAY(SELECT d.status FROM tech_card_version_decisions d WHERE (d.org_id,d.version_id)=(v.org_id,v.id)) AS decisions
            FROM tech_card_versions v WHERE (v.org_id,v.card_id,v.id)=($1,$2,$3)`, [access.org_id, card, id])).rows[0]
          if (!found) return missing()
          if (action === 'publish') {
            if (found.proposal || !found.head || found.decisions.length) return conflict('Утвердите актуальный черновик')
            if (!found.requirements.applicability || !found.requirements.operations?.length) {
              return fail(400, 'invalid_request', 'Заполните применимость и требования к операциям')
            }
            if (found.requirements.stageDependencies === undefined) {
              return fail(400, 'invalid_request', 'Укажите зависимости стадий или подтвердите их отсутствие')
            }
            await validateItems(tx, access.org_id, found.requirements)
          } else if (!found.decisions.includes('published') || found.decisions.includes('withdrawn')) {
            return conflict('Отозвать можно действующую утверждённую версию')
          }
          await tx.query(`
            INSERT INTO tech_card_version_decisions (org_id,version_id,status,severity,reason,author_id)
            VALUES ($1,$2,$3,$4,$5,$6)`, [access.org_id, id, action === 'publish' ? 'published' : 'withdrawn',
            severity ?? null, reason.trim(), access.employee_id])
          return { status: 204 }
        })
    })
    return reply.code(outcome.status).send(outcome.body)
  })
}
