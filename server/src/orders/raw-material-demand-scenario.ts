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
  await owner.query(`INSERT INTO items (org_id,id,sku,name,kind,unit,created_by)
    VALUES ($1,$2,'TEST-DEMAND-G','Учебное сырьё','raw','г',$3),
           ($1,$4,'TEST-DEMAND-B','Учебное сырьё Б','raw','г',$3)`, [organizationId, raw, order.createdBy, secondRaw])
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
  const reviseCard = (baseVersionId: string, rows: object[]) => request('POST', cardPath, {
    baseVersionId, reason: 'Подготовка компонентов', requirements: { ...recipe, materials: rows },
  }, header(tech))
  expect(await reviseCard(cardUpdated.versionId, [{ ...materials[0], preparationRequired: 'false' }]), 400)
  const prepared = expect(await reviseCard(cardUpdated.versionId, materials), 200)
  expect(await publish(prepared.versionId), 204)
  const batch = await submit(prepared.versionId, demandCard, [{ count: 1, mass: '1', unit: 'kg' }])
  expect(await decide(batch, 'approve'), 200)
  const changed = expect(await reviseCard(prepared.versionId,
    materials.map(row => ({ ...row, preparationRequired: !row.preparationRequired }))), 200)
  expect(await publish(changed.versionId), 204)
  for (const [source, cardVersion, expected] of [
    [half, version, recipe.materials], [batch, prepared.versionId, materials],
  ] as const) {
    const saved = expect(await request('GET', root + '/' + source.orderId, undefined, session), 200)
    assert.equal(saved.approvedVersionId, source.currentVersionId)
    assert.equal(saved.versions[0].cardVersionId, cardVersion)
    assert.deepEqual(saved.versions[0].snapshot.plan.requirements.materials, expected)
  }

  const { recipeBasis: omittedBasis, ...legacyRequirements } = released.versions[0].snapshot.plan.requirements
  assert.deepEqual(omittedBasis, recipeBasis)
  const revised = expect(await request('POST', root + '/' + half.orderId + '/versions', {
    baseVersionId: half.currentVersionId, reason: 'План нескольких групп', title: 'Учебный замес', description: '',
    plan: { ...released.versions[0].snapshot.plan, requirements: legacyRequirements,
      route: { mixing: true, batches: [{ count: 2, mass: '0.5', unit: 'кг' }, { count: 3, mass: '125', unit: 'g' }] } },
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
