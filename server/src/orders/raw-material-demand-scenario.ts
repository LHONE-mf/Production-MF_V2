import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { InjectOptions, LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'

type Headers = Record<string, string>
type Order = { orderId: string; currentVersionId: string; createdBy: string }

export async function verifyRawMaterialDemand({
  owner, organizationId, order, requirements, session, tech, foreign, request, submit, decide, routeEffects,
}: {
  owner: Pool; organizationId: string; order: Order; requirements: object; session: Headers; tech: Headers; foreign: Headers;
  request: (method: InjectOptions['method'], path: string, body?: object, headers?: Headers) => Promise<LightMyRequestResponse>;
  submit: (version: string, card: string, batches: { count: number; mass: string; unit: string }[]) => Promise<Order>;
  decide: (order: Order, action: string) => Promise<LightMyRequestResponse>;
  routeEffects: () => Promise<unknown>;
}) {
  const root = '/production-orders'
  const header = (access: Headers) => ({ ...access, 'idempotency-key': randomUUID() })
  function expect(response: LightMyRequestResponse, status: number, code?: string) {
    assert.equal(response.statusCode, status, response.body)
    if (code) assert.equal(response.json().code, code)
    return response.body ? response.json() : undefined
  }
  const getDemand = (orderId: string, headers = session) =>
    request('GET', root + '/' + orderId + '/raw-material-demand', undefined, headers)
  expect(await getDemand(order.orderId), 409, 'invalid_request')
  expect(await getDemand(randomUUID()), 404)

  const raw = randomUUID()
  const secondRaw = randomUUID()
  const thirdRaw = randomUUID()
  await owner.query(`INSERT INTO items (org_id,id,sku,name,kind,unit,created_by)
    VALUES ($1,$2,'TEST-DEMAND-G','Учебное сырьё','raw','г',$3),
           ($1,$4,'TEST-DEMAND-B','Учебное сырьё Б','raw','г',$3),
           ($1,$5,'TEST-DEMAND-C','Учебное сырьё В','raw','г',$3)`, [organizationId, raw, order.createdBy, secondRaw, thirdRaw])
  const stockBefore = await routeEffects()
  const demandCard = randomUUID()
  const cardPath = root + '/tech-cards/' + demandCard + '/versions'
  const recipeBasis = { mass: '1', unit: 'кг' }
  const targets = ['viscosity', 'density', 'grind_fineness', 'dry_solids_fraction'].map(mixingIndicator =>
    ({ field: 'Показатель', unit: 'тест', value: '1.000', mixingIndicator }))
  const criteria = ['min', 'max'].map(comparison => ({ ...targets[1], comparison, method: 'Учебный метод' }))
  const recipe = { ...requirements, targets, criteria, recipeBasis, materials: [{ itemId: raw, quantityPerBatch: '100' }] }
  const { versionId: version } = expect(await request('POST', root + '/tech-cards', {
    cardId: demandCard, code: 'TEST-DEMAND-CARD', reason: 'Базовая масса', requirements: recipe,
  }, header(tech)), 201)
  const publish = (versionId: string) => request('POST', cardPath + '/' + versionId + '/decision',
    { action: 'publish', reason: 'Учебная карта' }, header(tech))
  expect(await publish(version), 204)
  const half = await submit(version, demandCard, [{ count: 1, mass: '0.5', unit: 'kg' }])
  expect(await getDemand(half.orderId), 409, 'version_stale')
  expect(await getDemand(half.orderId, foreign), 404)
  const originals = () => owner.query(`SELECT event_id, original FROM server_events
    WHERE org_id=$1 AND draft_id=(SELECT draft_id FROM production_orders WHERE id=$2) ORDER BY event_id`,
  [organizationId, half.orderId])
  const { rows: signedBefore } = await originals()
  assert.ok(signedBefore.length)
  assert.equal(JSON.parse(signedBefore[0].original).envelopeVersion, 3)
  assert.equal(JSON.parse(signedBefore[0].original).payload.spec.orderPlan.requirements?.recipeBasis, undefined)

  const released = expect(await decide(half, 'approve'), 200)
  assert.deepEqual(released.versions[0].snapshot.plan.requirements.recipeBasis, recipeBasis)
  assert.deepEqual(released.versions[0].snapshot.plan.requirements.targets, targets)
  assert.deepEqual(released.versions[0].snapshot.plan.requirements.criteria, criteria)
  const check = (body: unknown, versionId: string, quantity: string, orderId = half.orderId) =>
    assert.deepEqual(body, { orderId, versionId, materials: [{ itemId: raw, quantity, unit: 'г' }] })
  check(expect(await getDemand(half.orderId), 200), half.currentVersionId, '50')
  const cardUpdated = expect(await request('POST', cardPath, {
    baseVersionId: version, reason: 'Новая масса', requirements: { ...recipe, recipeBasis: { mass: '3', unit: 'kg' } },
  }, header(tech)), 200)
  expect(await publish(cardUpdated.versionId), 204)
  check(expect(await getDemand(half.orderId), 200), half.currentVersionId, '50')
  const third = await submit(cardUpdated.versionId, demandCard, [{ count: 1, mass: '1', unit: 'kg' }])
  expect(await decide(third, 'approve'), 200)
  assert.match(expect(await getDemand(third.orderId), 409, 'invalid_request').message, /округления/)

  // Only an explicit value on this recipe line determines applicability.
  const materials = [
    { itemId: raw, quantityPerBatch: '100', preparationRequired: true },
    { itemId: secondRaw, quantityPerBatch: '100', preparationRequired: false },
  ]
  const reviseCard = (baseVersionId: string, rows: object[], preparationChanges?: object[], headers = header(tech)) =>
    request('POST', cardPath, {
      baseVersionId, reason: 'Подготовка компонентов', requirements: { ...recipe, materials: rows }, preparationChanges,
    }, headers)
  const readCard = async () => expect(await request('GET', root + '/tech-cards', undefined, tech), 200)
    .cards.find((row: { cardId: string }) => row.cardId === demandCard).versions
  const setFlags = materials.map(({ itemId, preparationRequired }) => ({ itemId, preparationRequired }))
  const flip = setFlags.map(row => ({ ...row, preparationRequired: !row.preparationRequired }))
  expect(await reviseCard(cardUpdated.versionId, [{ ...materials[0], preparationRequired: 'false' }]), 400)
  const before = await readCard()
  expect(await reviseCard(cardUpdated.versionId, materials), 400, 'invalid_request')
  expect(await reviseCard(cardUpdated.versionId, materials, flip), 400)
  expect(await reviseCard(cardUpdated.versionId, materials, [...setFlags, setFlags[0]]), 400)
  expect(await reviseCard(cardUpdated.versionId, materials, [...setFlags, { itemId: thirdRaw, preparationRequired: true }]), 400)
  assert.deepEqual(await readCard(), before)
  const key = header(tech)
  const prepared = expect(await reviseCard(cardUpdated.versionId, materials, setFlags, key), 200)
  assert.deepEqual(expect(await reviseCard(cardUpdated.versionId, materials, setFlags, key), 200), prepared)
  expect(await reviseCard(cardUpdated.versionId, materials, undefined, key), 409, 'idempotency_mismatch')
  expect(await publish(prepared.versionId), 204)
  const batch = await submit(prepared.versionId, demandCard, [{ count: 1, mass: '1', unit: 'kg' }])
  expect(await decide(batch, 'approve'), 200)
  const changed = expect(await reviseCard(prepared.versionId,
    materials.map(row => ({ ...row, preparationRequired: !row.preparationRequired })), flip), 200)
  expect(await publish(changed.versionId), 204)
  for (const [source, cardVersion, expected] of [
    [half, version, recipe.materials], [batch, prepared.versionId, materials],
  ] as const) {
    const saved = expect(await request('GET', root + '/' + source.orderId, undefined, session), 200)
    assert.equal(saved.approvedVersionId, source.currentVersionId)
    assert.equal(saved.versions[0].cardVersionId, cardVersion)
    assert.deepEqual(saved.versions[0].snapshot.plan.requirements.materials, expected)
  }

  // The web editor can copy old contents while sending the current head as base.
  const history = await readCard()
  expect(await reviseCard(changed.versionId, materials), 400, 'invalid_request')
  const replacement = { itemId: thirdRaw, quantityPerBatch: '90' }
  expect(await reviseCard(changed.versionId, [{ ...replacement, preparationRequired: false }]), 400)
  assert.deepEqual(await readCard(), history)
  const legacy = [{ itemId: secondRaw, quantityPerBatch: '95' }, { itemId: raw, quantityPerBatch: '105' }, replacement]
  const preserved = [{ ...legacy[0], preparationRequired: true }, { ...legacy[1], preparationRequired: false }, replacement]
  const latest = expect(await reviseCard(changed.versionId, legacy), 200)
  const revisedCards = await readCard()
  assert.deepEqual(revisedCards[0].requirements.materials, preserved)
  assert.deepEqual(revisedCards.slice(1), history)
  expect(await reviseCard(prepared.versionId, materials.map(({ itemId }) => ({ itemId, quantityPerBatch: '99' }))),
    409, 'version_stale')
  const [proposal] = await readCard()
  assert.equal(proposal.status, 'proposal')
  assert.deepEqual(proposal.requirements.materials, materials.map(row => ({ ...row, quantityPerBatch: '99' })))
  expect(await publish(latest.versionId), 204)

  const path = root + '/' + batch.orderId
  const readOrder = async () => expect(await request('GET', path, undefined, session), 200)
  const initial = await readOrder()
  const plan = initial.versions[0].snapshot.plan
  const reviseOrder = (rows: object[], options: object = {}, baseVersionId = batch.currentVersionId) =>
    request('POST', path + '/versions', {
      baseVersionId, reason: 'Проверка подготовки', title: 'Учебный замес', description: '',
      plan: { ...plan, requirements: { ...plan.requirements, materials: rows } }, ...options,
    }, header(tech))
  expect(await reviseOrder([{ ...replacement, preparationRequired: true }]), 400)
  expect(await reviseOrder(preserved), 400)
  const replace = { replacementCard: { cardId: demandCard, versionId: latest.versionId } }
  expect(await reviseOrder(materials, replace), 400)
  assert.deepEqual(await readOrder(), initial)
  const edited = expect(await reviseOrder(legacy), 200)
  assert.deepEqual(edited.versions[0].snapshot.plan.requirements.materials,
    [{ ...legacy[0], preparationRequired: false }, { ...legacy[1], preparationRequired: true }, replacement])
  assert.deepEqual(edited.versions.slice(1), initial.versions)
  const switched = expect(await reviseOrder(legacy, { ...replace, preparationChanges: flip }, edited.currentVersionId), 200)
  assert.deepEqual(switched.versions[0].snapshot.plan.requirements.materials, preserved)
  const changedOrder = expect(await reviseOrder(materials, { preparationChanges: setFlags }, switched.currentVersionId), 200)
  const priorCards = await readCard()
  expect(await reviseOrder(materials, { cardDraft: true }, changedOrder.currentVersionId), 400)
  assert.deepEqual(await readCard(), priorCards)
  assert.deepEqual(await readOrder(), changedOrder)
  const both = expect(await reviseOrder(materials, { cardDraft: true, preparationChanges: setFlags }, changedOrder.currentVersionId), 200)
  const [draft] = await readCard()
  assert.equal(draft.versionId, both.versions[0].cardDraftVersionId)
  assert.deepEqual(draft.requirements.materials, materials)
  assert.deepEqual(both.versions.at(-1), initial.versions[0])
  assert.deepEqual(both.decisions, initial.decisions)

  // Only an explicit reset removes the stored flag. A legacy omission still preserves false.
  const unknown = { itemId: raw.toUpperCase(), preparationRequired: null }
  expect(await reviseOrder(materials, { preparationChanges: [unknown] }, both.currentVersionId), 400)
  const reset = expect(await reviseOrder(legacy, { preparationChanges: [unknown] }, both.currentVersionId), 200)
  assert.deepEqual(reset.versions[0].snapshot.plan.requirements.materials,
    [{ ...legacy[0], preparationRequired: false }, legacy[1], replacement])
  assert.deepEqual(reset.versions.slice(1), both.versions)
  expect(await reviseOrder(preserved, {}, both.currentVersionId), 400)
  assert.deepEqual(await readOrder(), reset)

  const { recipeBasis: omittedBasis, ...legacyRequirements } = released.versions[0].snapshot.plan.requirements
  assert.deepEqual(omittedBasis, recipeBasis)
  const revised = expect(await request('POST', root + '/' + half.orderId + '/versions', {
    baseVersionId: half.currentVersionId, reason: 'План нескольких групп', title: 'Учебный замес', description: '',
    plan: { ...released.versions[0].snapshot.plan, requirements: legacyRequirements,
      route: { mixing: true, batches: [{ mixType: 'А', count: 2, mass: '0.5', unit: 'кг' }, { mixType: 'А', count: 3, mass: '125', unit: 'g' }] } },
  }, header(tech)), 200)
  expect(await getDemand(half.orderId), 409, 'version_stale')
  expect(await decide(revised, 'approve'), 200)
  check(expect(await getDemand(half.orderId), 200), revised.currentVersionId, '137.5')
  assert.deepEqual((await originals()).rows, signedBefore)
  const stockAfter = await routeEffects()
  assert.deepEqual(stockAfter, stockBefore)

  const currentPlan = revised.versions[0].snapshot.plan
  const [firstStage, mixingStage] = currentPlan.requirements.operations.map((row: { stage: string }) => row.stage)
  const orderPath = root + '/' + half.orderId
  const getShortfall = (headers = session) => request('GET', orderPath + '/raw-material-shortfall', undefined, headers)
  const revise = (baseVersionId: string, route: object) => request('POST', orderPath + '/versions', {
    baseVersionId, reason: 'Уточнение стадии замеса', title: 'Учебный замес', description: '',
    plan: { ...currentPlan, route },
  }, header(tech))
  expect(await revise(revised.currentVersionId, { ...currentPlan.route, mixingStage: 'Нет в плане' }), 400)
  expect(await revise(revised.currentVersionId, { mixing: false, mixingStage }), 400)
  const marked = expect(await revise(revised.currentVersionId, { ...currentPlan.route, mixingStage }), 200)
  expect(await decide(marked, 'approve'), 200)
  expect(await getShortfall(), 409)
  expect(await getShortfall(foreign), 404)
  assert.equal(expect(await request('GET', orderPath, undefined, session), 200).routeConfirmation, undefined)
  const [firstWorkshop, mixingWorkshop] = expect(await request('GET', '/workshops', undefined, session), 200)
  const predecessorId = randomUUID()
  const operationId = randomUUID()
  const operations = [
    { operationId: predecessorId, stage: firstStage, workshopId: firstWorkshop.workshopId, predecessorIds: [] },
    { operationId, stage: mixingStage, workshopId: mixingWorkshop.workshopId, predecessorIds: [predecessorId] },
  ]
  const confirm = (baseVersionId: string) =>
    request('PUT', orderPath + '/route', { baseVersionId, operations, selectedInputs: [] }, header(session))
  const confirmed = expect(await confirm(marked.currentVersionId), 200)
  assert.deepEqual(confirmed.routeConfirmation.mixingOperation, { operationId, workshopId: mixingWorkshop.workshopId })
  assert.deepEqual(expect(await getShortfall(tech), 200), {
    orderId: half.orderId, versionId: marked.currentVersionId, operationId, workshopId: mixingWorkshop.workshopId,
    materials: [{ itemId: raw, quantity: '137.5', unit: 'г', creditedQuantity: '0', shortfallQuantity: '137.5' }],
  })
  check(expect(await getDemand(half.orderId), 200), marked.currentVersionId, '137.5')

  const legacyEdit = expect(await revise(marked.currentVersionId, currentPlan.route), 200)
  assert.equal(legacyEdit.versions[0].snapshot.plan.route.mixingStage, mixingStage)
  const next = expect(await decide(legacyEdit, 'approve'), 200)
  assert.equal(next.routeConfirmation, undefined)
  expect(await getShortfall(), 409)
  expect(await confirm(marked.currentVersionId), 409, 'version_stale')
  assert.deepEqual((await originals()).rows, signedBefore)
}
