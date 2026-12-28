import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { InjectOptions, LightMyRequestResponse } from 'fastify'
import type { Pool } from 'pg'

type Headers = Record<string, string>

export async function verifyExperimentalMixOutputs({
  owner, db, organizationId, spec, save, request, remote, session, tech, warehouse, foreign,
}: {
  owner: Pool; db: Pool; organizationId: string; remote: string
  session: Headers; tech: Headers; warehouse: Headers; foreign: Headers
  spec: { title: string; proposedItems: { itemId: string }[]; orderPlan: {
    result: { itemId: string }; requirements: object; priority: string
  } }
  save: (value: object) => Promise<{ draftId: string; orderId: string }>
  request: (method: InjectOptions['method'], path: string, body?: object, headers?: Headers, remote?: string) => Promise<LightMyRequestResponse>
}) {
  const root = '/production-orders'
  const { orderPlan, proposedItems } = spec
  const { result: { itemId }, requirements } = orderPlan
  const header = (access: Headers) => ({ ...access, 'idempotency-key': randomUUID() })
  function expect(response: LightMyRequestResponse, status: number, code?: string) {
    assert.equal(response.statusCode, status, response.body)
    if (code) assert.equal(response.json().code, code)
    return response.body ? response.json() : undefined
  }

  const accounting = `SELECT (SELECT count(*) FROM stock_movements) AS movements,
    (SELECT count(*) FROM reservations) AS reservations, (SELECT count(*) FROM lots) AS lots,
    (SELECT jsonb_object_agg(id,physical_quantity) FROM stock_positions) AS positions`
  const stockBefore = await owner.query(accounting)
  const massItem = (await owner.query("SELECT id FROM items WHERE org_id=$1 AND kind='raw' LIMIT 1", [organizationId])).rows[0].id
  const suspension = randomUUID()
  await owner.query(`INSERT INTO items (org_id,id,sku,name,kind,unit,created_by)
    SELECT $1,$2,'SUSP','Суспензия','intermediate','kg',id FROM employees WHERE org_id=$1 AND login='chief'`,
  [organizationId, suspension])
  const mixOutputs = [{ mixType: 'А', itemId: suspension, qcRequired: false },
    { mixType: 'Б', itemId: suspension, qcRequired: true, toleranceText: 'По методике Т' }]
  const batches = [{ mixType: 'А', count: 2, mass: '1.025', unit: 'kg' }, { mixType: 'Б', count: 1, mass: '550.05', unit: 'g' }]
  const rawPlan = { ...orderPlan,
    requirements: { ...requirements, mixOutputs, materials: [{ itemId: massItem, quantityPerBatch: '0.001' }] },
    route: { mixing: true, batches },
  }
  // Incoming stock can be eligible and available without any production provenance.
  const positions: { positionId: string; unit: string; availableQuantity: string; qualityState: string }[] =
    expect(await request('GET', '/inventory', undefined, session, remote), 200)
  const available = positions.find(row => row.qualityState === 'eligible' && Number(row.availableQuantity) >= 1)
  assert.ok(available)
  const unconfirmed = await save({ ...spec, proposedItems: [], orderPlan: { ...rawPlan,
    route: { ...rawPlan.route, selections: [{ positionId: available.positionId, quantity: '1', unit: available.unit }] } } })
  const unconfirmedOrder = expect(await request('POST', root, {
    draftId: unconfirmed.draftId, draftRevision: 1, orderId: unconfirmed.orderId,
  }, header(session), remote), 201)
  const unconfirmedPath = root + '/' + unconfirmedOrder.orderId
  expect(await request('GET', unconfirmedPath, undefined, foreign, remote), 404)
  const attempts = await Promise.all([
    request('POST', unconfirmedPath + '/decision', {
      baseVersionId: unconfirmedOrder.currentVersionId, action: 'approve',
    }, header(tech), remote),
    request('POST', unconfirmedPath + '/decision', {
      baseVersionId: unconfirmedOrder.currentVersionId, action: 'force_approve', reason: 'Проверка остатка',
    }, header(session), remote),
  ])
  for (const attempt of attempts) {
    const refusal = expect(attempt, 409, 'invalid_request')
    assert.equal(refusal.routeBlockers.length, 1)
    assert.match(refusal.message, /Отсутствуют подтверждённые сведения.*качестве.*полуфабрикатов/)
  }
  assert.deepEqual(expect(await request('GET', unconfirmedPath, undefined, session, remote), 200), unconfirmedOrder)
  assert.deepEqual((await owner.query(accounting)).rows, stockBefore.rows)

  for (const outputs of [[mixOutputs[0], mixOutputs[0]], [{ ...mixOutputs[0], itemId: massItem }, mixOutputs[1]],
    [{ ...mixOutputs[0], itemId }, mixOutputs[1]], [{ ...mixOutputs[0], itemId: randomUUID() }, mixOutputs[1]],
    [{ mixType: 'А', itemId: suspension }, mixOutputs[1]], [mixOutputs[0]]]) {
    const bad = await save({ ...spec, proposedItems: [], orderPlan: { ...rawPlan,
      requirements: { ...rawPlan.requirements, mixOutputs: outputs } } })
    expect(await request('POST', root + '/validate', { draftId: bad.draftId, draftRevision: 1 }, session, remote), 400)
  }
  const blockedItem = { ...proposedItems[0], itemId: randomUUID(), sku: 'NO-OUTPUT' }
  const blocked = await save({ ...spec, proposedItems: [blockedItem], orderPlan: { ...rawPlan,
    route: { mixing: true, batches: [{ count: 1, mass: '1', unit: 'kg' }] } } })
  expect(await request('POST', root, { draftId: blocked.draftId, draftRevision: 1, orderId: blocked.orderId,
    action: 'force_approve', reason: 'Не задан вид' }, header(session), remote), 409)
  assert.equal((await db.query('SELECT id FROM items WHERE id=$1', [blockedItem.itemId])).rowCount, 0)
  const planned = await save({ ...spec, proposedItems: [], orderPlan: rawPlan })
  const rawOrder = expect(await request('POST', root, {
    draftId: planned.draftId, draftRevision: 1, orderId: planned.orderId,
  }, header(session), remote), 201)
  assert.equal(rawOrder.status, 'submitted')
  const outputRevision = { baseVersionId: rawOrder.currentVersionId, title: spec.title, description: '',
    reason: 'Проверка', plan: rawOrder.versions[0].snapshot.plan }
  expect(await request('POST', root + '/' + rawOrder.orderId + '/versions', outputRevision, header(warehouse), remote), 403)
  const rawApproval = expect(await request('POST', root + '/' + rawOrder.orderId + '/decision', {
    baseVersionId: rawOrder.currentVersionId, action: 'approve',
  }, header(tech), remote), 200)
  assert.equal(rawApproval.status, 'approved')
  assert.equal(rawApproval.approvedVersionId, rawOrder.currentVersionId)
  assert.deepEqual(rawApproval.versions[0].snapshot.plan, {
    result: rawPlan.result, priority: rawPlan.priority, requirements: rawPlan.requirements, route: rawPlan.route,
  })
  assert.deepEqual((await owner.query(accounting)).rows, stockBefore.rows)
  assert.equal((await db.query('SELECT 1 FROM operations')).rowCount, 0)

  const mixCopy = await save({ title: 'Копия замесов', description: '', orderPlan: {
    source: { type: 'copy', orderId: rawOrder.orderId }, result: { quantity: '2', unit: 'шт' },
  } })
  const copyPlan = expect(await request('POST', root + '/validate', { draftId: mixCopy.draftId, draftRevision: 1 }, session, remote), 200).snapshot.plan
  assert.deepEqual(copyPlan.requirements.mixOutputs, mixOutputs)
  assert.deepEqual(copyPlan.route.batches, batches)
}
