import { fork } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID, sign, verify as verifySignature } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { remainingCoverage } from '../server/dist/orders/mixing/mixing-consumption.js'
import { buildApp } from '../server/dist/app.js'
import { canonicalJson, connect, hashSecret, hashPassword, migrate, transaction } from '../server/dist/db.js'

const state = process.argv[2]
const clients = process.env.T14_CLIENTS
const expenseReplies = []
const t02 = process.argv[3] === '--t02'
const shared = process.argv[3] === '--shared-reserve'
const extraOperators = shared ? Array.from({ length: 24 }, () => 'operator-' + randomUUID()) : []
const withLoss = process.argv[3] === '--single-batch-loss'
const fillMode = process.argv[3] === '--single-batch-mode'
const preparationRequired = fillMode || withLoss || process.argv[3] === '--single-batch-preparation'
const restored = process.argv[3] === '--t12-restored'
const t12 = restored || process.argv[3] === '--t12'
const singleBatch = t12 || preparationRequired || process.argv[3] === '--single-batch'
assert.equal(process.argv.length, t02 || shared || singleBatch ? 4 : 3, 'Usage: scripts/c211-thirty.sh [--t12|--t02|--shared-reserve|--single-batch|--single-batch-preparation|--single-batch-loss|--single-batch-mode]')
assert.match(state, /^\/tmp\/mf-thirty\.[a-zA-Z0-9]{8}$/)
const ca = readFileSync(state + (clients ? '/ca.pem' : '/cert'))
const origin = 'https://127.0.0.1:38473'
const headersWithKey = headers => ({ ...headers, 'Idempotency-Key': randomUUID() })

async function seed(db, operators = extraOperators) {
  const password = randomUUID()
  const passwordHash = await hashPassword(password)
  const [org, source, empty, locationId, dest, itemId, finished, suspension] = Array.from({ length: 8 }, randomUUID)
  await transaction(db, async tx => {
    await tx.query("insert into organizations(id,name) values($1,'Synthetic route')", [org])
    await tx.query("insert into workshops(org_id,id,code) values($1,$2,'Замес'),($1,$3,'Склад')", [org, source, empty])
    await tx.query("insert into locations(org_id,id,workshop_id,code) values($1,$2,$3,'Склад'),($1,$4,$5,'Замес')", [org, locationId, empty, dest, source])
    const accounts = ['chief', 'operator', 'technologist', 'warehouse', 'qa', 'supervisor']
    if (t12) accounts.push('mixqa')
    accounts.push(...operators)
    if (t02 || fillMode || t12) accounts.push('teammate')
    for (const account of accounts) {
      const role = account === 'mixqa' ? 'qa' : account === 'teammate' || extraOperators.includes(account) ? 'operator' : account
      const id = randomUUID()
      await tx.query('insert into employees(org_id,id,name,login,role,password_hash,must_change_password) values($1,$2,$3,$3,$4,$5,false)', [org, id, 'test-' + account, role, passwordHash])
      if (['operator', 'supervisor', 'warehouse', 'qa'].includes(role)) await tx.query('insert into employee_workshops(org_id,employee_id,workshop_id) values($1,$2,$3)', [org, id, ['warehouse', 'qa'].includes(account) ? empty : source])
      if (account === 'qa' && t02 && clients === 'web') {
        await tx.query('INSERT INTO employee_workshops(org_id,employee_id,workshop_id) VALUES ($1,$2,$3)', [org, id, source])
      }
      if (role === 'chief') await tx.query("insert into items(org_id,id,sku,name,kind,unit,created_by) values ($1,$2,'TEST-RAW','Сырьё','raw','kg',$4),($1,$3,'TEST-FIN','Изделие','finished','шт',$4),($1,$5,'TEST-SUSP','Суспензия','intermediate','kg',$4)", [org, itemId, finished, id, suspension])
    }
  })
  return { organizationId: org, operators, password, workshopId: source, locationId, dest, itemId, finished, suspension }
}

let active = 0, peak = 0
const codes = new Map()
const durations = []
const samples = new Map()
let logins = 0
function reportOperations() {
  for (const [operation, rows] of samples) {
    const times = rows.map(r => r.ms).sort((a, b) => a - b)
    const percentile = p => times[Math.ceil(times.length * p) - 1].toFixed(1)
    console.log(operation, JSON.stringify({
      n: rows.length, elapsedMs: (Math.max(...rows.map(r => r.end)) - Math.min(...rows.map(r => r.start))).toFixed(1),
      p50: percentile(.5), p95: percentile(.95), errors: rows.filter(r => !r.ok).length,
      codes: Object.fromEntries(Object.entries(Object.groupBy(rows, r => r.code)).map(([k, v]) => [k, v.length]))
    }))
  }
}
async function rest(method, path, status, headers = {}, payload, endpoint = origin) {
  const start = performance.now()
  peak = Math.max(peak, ++active)
  let code = 'transport', ok = false
  // Simulate three loopback clients, at most 15 logins per source per minute.
  const localAddress = shared && path === '/auth/login' ? '127.0.0.' + (1 + Math.floor(logins++ / 15))
    : t12 && clients === 'android' ? '127.0.0.2' : undefined
  try {
    const response = await new Promise((resolve, reject) => {
      const req = request(endpoint + '/api/v1' + path, {
        method, ca, rejectUnauthorized: true,
        localAddress,
        headers: { Origin: origin, ...(payload && { 'Content-Type': 'application/json' }), ...headers },
      }, res => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { raw += chunk })
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw }))
      })
      req.on('error', reject)
      req.setTimeout(shared ? 30000 : 5000, () => req.destroy(new Error('HTTPS timeout')))
      req.end(payload && JSON.stringify(payload))
    })
    code = response.status
    const body = response.raw && JSON.parse(response.raw)
    const refusal = method === 'GET' && path.endsWith('/version-acknowledgements') && code === 409
      ? ' ' + body.code + ' ' + body.message : ''
    assert.ok([status].flat().includes(code), method + ' ' + path.split('?')[0] + ' HTTP ' + code + refusal)
    ok = true
    return { status: code, headers: response.headers, body }
  } catch (error) {
    if (shared && lost && !lost.disconnected && error.code === 'ECONNRESET' && headers['Idempotency-Key'] === lost.key) {
      lost.disconnected = true
      code = 'lost201'
      ok = true
    }
    throw error
  } finally {
    active--
    codes.set(code, (codes.get(code) ?? 0) + 1)
    const end = performance.now()
    durations.push(end - start)
    if (shared) {
      const operation = method + ' ' + path.split('?')[0].replace(/[a-f0-9-]{36}/gi, ':id')
      if (!samples.has(operation)) samples.set(operation, [])
      samples.get(operation).push({ start, end, ms: end - start, code, ok })
    }
  }
}

async function wave(label, tasks) {
  const start = performance.now()
  peak = 0
  codes.clear()
  durations.length = 0
  const results = await Promise.allSettled(tasks.map(run => run()))
  const errors = results.filter(r => r.status === 'rejected')
  durations.sort((a, b) => a - b)
  const percentile = p => durations[Math.ceil(durations.length * p) - 1]?.toFixed(1)
  console.log(label, {
    tasks: tasks.length, failedTasks: errors.length, peak, http: Object.fromEntries(codes),
    elapsedMs: (performance.now() - start).toFixed(1), p50ms: percentile(.5), p95ms: percentile(.95), maxMs: percentile(1)
  })
  if (errors.length) throw errors[0].reason
  return results.map(r => r.value)
}
async function webLogin({ organizationId, password }, login = 'test-chief') {
  const result = await rest('POST', '/auth/login', 200, {}, { organizationId, login, password })
  return { cookie: result.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': result.body.csrfToken }
}
async function firstShift(fixture) {
  const chief = await webLogin(fixture)
  const wh = await webLogin(fixture, 'test-warehouse')
  const qa = await webLogin(fixture, 'test-qa')
  return { ...fixture, chief, wh, qa }
}

async function secondShift(fixture) {
  const { organizationId, password, chief } = fixture
  const signers = new Map()
  async function login(account, signer = account) {
    const deviceId = randomUUID()
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await rest('POST', '/devices', 201, headersWithKey({}),
      {
        organizationId,
        deviceId,
        publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      })
    await rest('POST', '/devices/' + deviceId + '/decision', 200, headersWithKey(chief),
      { status: 'approved', reason: 'Synthetic route' })
    const { body: { challengeId, nonce } } = await rest('POST', '/devices/' + deviceId + '/challenge', 200, {}, {})
    const { body: { sessionToken } } = await rest('POST', '/auth/login', 200, {}, {
      organizationId, deviceId, challengeId, login: account, password,
      deviceSignature: sign('sha256', Buffer.from(nonce, 'base64url'), privateKey).toString('base64'),
    })
    if (t02 || t12) signers.set(signer, event => ({
      ...event, deviceSignature: sign('sha256', Buffer.from(canonicalJson(event)), privateKey).toString('base64')
    }))
    return { authorization: 'Bearer ' + sessionToken }
  }
  const tech = await webLogin(fixture, 'test-technologist')
  const a = await login('test-operator')
  const master = await login('test-supervisor')
  const teammate = t02 || fillMode ? await login('test-teammate') : undefined
  const session = { ...fixture, tech, a, master, signers, teammate,
    secondPhone: () => login('test-operator', 'second-phone') }
  if (fixture.operators.length) {
    const crew = [a]
    for (const account of extraOperators) {
      crew.push(await login('test-' + account))
    }
    session.crew = await checkStaff(session, crew)
  }
  return session
}

async function route({ organizationId, password, locationId, dest, itemId, finished, suspension, workshopId, wh, qa, tech, a, master, chief, teammate, crew, signers, secondPhone }) {
  const get = async (h, path, status = 200) => (await rest('GET', path, status, h)).body
  const send = async (h, path, data, status = 201, method = 'POST', key = randomUUID()) => (await rest(method, path, status, { ...h, 'Idempotency-Key': key }, data)).body
  chief['X-MF-Draft-Plan'] = '3'
  const reason = 'Синтетическая проверка', rawLot = randomUUID(), pack = randomUUID(), arrival = randomUUID()
  const quality = await send(qa, '/incoming-quality/items/' + itemId + '/versions', {
    baseRevision: 0,
    required: true,
    program: 'TEST-PROGRAM',
    criteria: [{ field: 'Признак', unit: 'категория', criterion: 'TEST-CRITERION', method: 'TEST-METHOD' }],
    reason
  })
  const receive = (lotId, handlingUnitId, key, suffix) => send(wh, '/inventory/receipts', {
    itemId,
    positionId: randomUUID(),
    lotId,
    locationId,
    lotNumber: 'LOT-30' + suffix,
    supplier: 'TEST',
    quantity: '20',
    packaging: [{ handlingUnitId, code: 'UNIT-30' + suffix, kind: 'Пакет', quantity: '20' }]
  }, 200, 'POST', key)
  await receive(rawLot, pack, arrival, '')
  const raw = async () => (await get(wh, '/inventory?lotId=' + rawLot))[0]
  assert.equal((await raw()).availableQuantity, '0')
  const cases = '/incoming-quality/cases'
  assert.equal((await get(qa, cases + '/' + arrival)).lotId, rawLot)
  await send(qa, cases + '/' + arrival + '/reports', {
    number: 'TEST-REPORT',
    inspectedOn: new Date().toISOString().slice(0, 10),
    expectedAttempt: 0,
    observations: [{ field: 'Признак', value: 'Соответствие', observedAt: new Date().toISOString() }],
    results: [{ field: 'Признак', result: 'conforms' }],
    conclusion: 'positive',
    reason,
    fileIds: []
  })
  assert.equal((await raw()).availableQuantity, '20')
  const root = '/production-orders', cardId = randomUUID(), draftId = randomUUID(), operationId = randomUUID()
  const stages = ['Учебный замес', 'Контроль результата']
  const requirements = {
    stageDependencies: [{ predecessor: stages[0], successor: stages[1] }],
    applicability: { product: 'Учебное изделие', format: 'Образец', resultKind: 'finished', itemId: finished },
    operations: stages.map((stage, i) => ({ stage, critical: i === 0, requirements: 'Учебное' })),
    materials: [{ itemId, quantityPerBatch: '1' }],
    mixOutputs: [{ mixType: 'А', itemId: suspension, qcRequired: true }],
    recipeBasis: { mass: '1', unit: 'kg' },
    criteria: [{ field: 'Учебный показатель', unit: 'шт', comparison: 'equal', value: '1', method: 'Учебный метод' }]
  }
  if (singleBatch) {
    if (t12) requirements.criteria = [{ field: 'Плотность', mixingIndicator: 'density', unit: 'г/см³', value: '1', comparison: 'min', method: 'Тест' }]
    else requirements.mixOutputs[0].toleranceText = '± 0,10 кг по ТК'
    requirements.materials[0].preparationRequired = preparationRequired
    requirements.targets = [
      { mixingIndicator: 'viscosity', field: 'Вязкость', unit: 'Па·с', value: '1' },
      { mixingIndicator: 'density', field: 'Плотность', unit: 'г/см³', value: '1' },
      { mixingIndicator: 'grind_fineness', field: 'Тонкость помола', unit: 'мкм', value: '10' },
      { mixingIndicator: 'dry_solids_fraction', field: 'Сухой остаток', unit: '%', value: '50' }
    ]
  }
  const card = await send(tech, root + '/tech-cards', { cardId, code: 'TEST-30', reason, requirements })
  await send(tech, root + '/tech-cards/' + cardId + '/versions/' + card.versionId + '/decision', { action: 'publish', reason }, 204)
  const { revision } = await send(chief, root + '/drafts/' + draftId, {
    baseRevision: 0,
    spec: {
      title: 'Учебный маршрут',
      description: '',
      orderPlan: {
        source: { type: 'card', cardId, versionId: card.versionId },
        result: { quantity: '1', unit: 'шт' },
        route: { mixing: true, batches: [{ mixType: 'А', count: 1, mass: '18', unit: 'kg' }] }
      }
    }
  }, 200, 'PUT')
  const orderId = randomUUID()
  const { number, currentVersionId: baseVersionId } = await send(chief, root, {
    draftId, draftRevision: revision, mixingStage: stages[0], orderId
  })
  const order = root + '/' + orderId
  await send(tech, order + '/decision', { baseVersionId, action: 'approve', reason }, 200)
  await send(chief, order + '/route', {
    baseVersionId,
    selectedInputs: [],
    operations: [{ operationId, stage: stages[0], workshopId, predecessorIds: [] }, { operationId: randomUUID(), stage: stages[1], workshopId, predecessorIds: [operationId] }]
  }, 200, 'PUT')
  await send(chief, order + '/operations/' + operationId + '/issue', { baseVersionId }, 200, 'PUT')
  const op = '/operations/' + operationId
  const me = await get(a, "/me")
  const assignment = crew ? { employeeIds: crew.map(member => member.employeeId) } : teammate
    ? { employeeIds: [me.employee.employeeId, (await get(teammate, '/me')).employee.employeeId] }
    : { employeeId: me.employee.employeeId }
  await send(chief, op + '/assignment', { ...assignment, reason }, 200)
  const demand = await send(master, order + '/material-request', { baseVersionId })
  assert.deepEqual([demand.orderId, demand.versionId, demand.operationId, demand.workshopId],
    [orderId, baseVersionId, operationId, workshopId])
  assert.deepEqual(demand.materials, [{ itemId, quantity: '18', unit: 'kg' }])
  const pick = '/inventory/material-requests/' + operationId
  await get(wh, pick + '/package-options')
  const dispatch = await send(wh, pick + '/dispatches', { handlingUnitIds: [pack] })
  assert.equal(dispatch.transfers[0].handlingUnitId, pack)
  const queue = '/inventory/warehouse-transfers'
  const { transfers } = await get(a, queue)
  assert.equal(transfers.length, 1)
  const [t] = transfers
  assert.equal(t.transferId, dispatch.transfers[0].transferId)
  assert.equal(t.operationId, operationId)
  assert.equal(t.quantity, '20')
  await send(a, queue + '/' + t.transferId + '/receipts', { operationId, dispatchEventId: t.dispatchEventId, locationId: dest }, 200)
  const start = op + '/critical-start'
  const { body: { versionId, requestedQuantity, unit } } = await rest('GET', start, 200, a)
  assert.equal(versionId, baseVersionId)
  assert.deepEqual([requestedQuantity, unit], ['18', 'kg'])
  const startRequestId = randomUUID()
  const { body: { confirmationToken, startAuthorizationId } } = await rest('POST', start, 200, { ...a, 'Idempotency-Key': startRequestId }, { versionId, requestedQuantity, unit })
  if (t12 && clients === 'web') {
    const { raceStart } = await import('./c211-thirty.versions.mjs')
    await raceStart({ state, settings, rest, tech, a, order, operationId, organizationId },
      { startRequestId, confirmationToken, startAuthorizationId, versionId })
  }
  const { body: { startedAt } } = await rest('POST', start + '/confirm', 200, headersWithKey(a), { startRequestId, confirmationToken, startAuthorizationId, versionId })
  const path = op + '/mixing-inputs'
  const { body: { sources } } = await rest('GET', path, 200, a)
  assert.equal(sources.length, 1)
  assert.ok(startedAt)
  const source = sources[0]
  assert.deepEqual([source.handlingUnitId, source.lotId, source.physicalQuantity, source.reservedRemaining,
    source.unit, source.eligible], [pack, rawLot, '20', '18', 'kg', true])
  if (fillMode) {
    const journal = op + '/mixing-preparations'
    const context = { startAuthorizationId, versionId, itemId, occurredAt: startedAt }
    const observation = { ...context, massBefore: '18', massAfter: '18', unit: 'kg',
      steps: [{ type: 'Просеивание', mode: 'Первый проход' }, { type: 'Просеивание' }] }
    const first = await send(a, journal, observation)
    const addition = { ...context, observationEventId: first.eventId, stepNumber: 2, mode: 'Второй проход' }
    assert.equal((await get(teammate, journal)).observations[0].eventId, first.eventId)
    await send(teammate, journal, addition, 404)
    await send(master, journal, addition, 403)
    await send(a, journal, { ...addition, mode: ' ' }, 400)
    await send(a, journal, { ...addition, stepNumber: 1 }, 409)
    const key = randomUUID()
    const fill = () => send(a, journal, addition, 201, 'POST', key)
    const result = await fill()
    assert.deepEqual(await fill(), result)
    await send(a, journal, addition, 409)
    assert.deepEqual((await get(master, journal)).observations, [{
      eventId: first.eventId, receivedAt: first.receivedAt, authorId: first.authorId, observation,
      modeAdditions: [{ eventId: result.eventId, authorId: first.authorId, receivedAt: result.receivedAt,
        stepNumber: 2, mode: addition.mode, occurredAt: startedAt }]
    }])
    assert.deepEqual((await get(a, path)).sources, sources)
    console.log('Preparation mode HTTPS: second step filled once, original and reserve preserved')
  }
  const consume = async () => {
    const input = {
      versionId, reservationId: source.reservationId, positionId: source.positionId,
      handlingUnitId: pack, lotId: t02 ? rawLot.toUpperCase() : rawLot, physicalActionId: randomUUID(), unit,
      expectedReservedRemaining: '18', remainingObserved: singleBatch ? '2' : '17',
      occurredAt: new Date().toISOString(),
      ...(withLoss ? { quantity: '16', lossObserved: '2', lossReason: 'Потери при пересыпании' }
        : { quantity: singleBatch ? '18' : '3', lossObserved: '0' })
    }
    const receipt = t02
      ? await lostConsumptionAck(path, input, a, teammate, master, operationId)
      : await send(a, path + '/consume', input)
    const { movementId, eventId, receivedAt } = receipt
    const authorId = me.employee.employeeId
    assert.deepEqual(receipt, { ...input, operationId, orderId, itemId, startAuthorizationId,
      movementId, eventId, receivedAt, authorId, reservedRemaining: singleBatch ? '0' : '15' })
    return receipt
  }
  const otherLot = crew && randomUUID()
  const readers = [
    async () => {
      const current = await get(chief, order)
      assert.deepEqual([current.orderId, current.currentVersionId, current.approvedVersionId, current.status],
        [orderId, baseVersionId, baseVersionId, 'approved'])
      if (singleBatch) {
        assert.deepEqual(current.versions[0].snapshot.plan.requirements.materials, requirements.materials)
      }
      assert.deepEqual(current.routeConfirmation.mixingOperation, { operationId, workshopId })
      assert.deepEqual(current.versions.map(v => [v.versionId, v.cardVersionId]), [[baseVersionId, card.versionId]])
    },
    async () => {
      const { cards } = await get(tech, root + '/tech-cards')
      assert.deepEqual(cards.map(c => [c.cardId, c.headVersionId, c.defaultPublishedVersionId, c.versions.map(v => v.versionId)]),
        [[cardId, card.versionId, card.versionId, [card.versionId]]])
    },
    // After transfer, QA at the warehouse opens its active queue, not the workshop's lot.
    async () => assert.deepEqual((await get(qa, cases)).cases.map(c => c.lotId), crew ? [otherLot] : []),
    async () => {
      const requests = await get(wh, '/inventory/material-requests')
      assert.deepEqual(requests.map(r => [r.operationId, 'ПЗ-' + r.orderNumber, r.workshopCode, r.at, r.materials]),
        [[operationId, number, 'Замес', demand.at, demand.materials]])
    },
    async () => {
      const queue = await get(master, '/operations?workshopId=' + workshopId)
      assert.deepEqual(queue.map(row => [row.operationId, row.orderId, row.versionId, row.workshopId, row.stage]),
        [[operationId, orderId, baseVersionId, workshopId, stages[0]]])
    }
  ]
  const inspect = async () => assert.deepEqual((await get(a, path)).sources, sources)
  if (t02) {
    const debit = await consume()
    if (clients) await clientRoute(debit, master, signers, chief, a, organizationId, password, dest, () =>
      send(qa, '/incoming-quality/lots/' + rawLot + '/assign', { versionId: quality.versionId, reason }), async () => {
      const { publishNext } = await import('./c211-thirty.versions.mjs')
      await publishNext({ db, get, send, chief, tech, master, operator: a, order, cardId, requirements, draw: debit })
    })
    else await checkReconciliation(debit, master, signers, chief, dest, a)
    return debit
  }
  if (crew) return sharedReserve({ crew, readers, master, path, source, versionId, operationId, get, organizationId,
    inbound: () => receive(otherLot, randomUUID(), randomUUID(), '-pending'),
    warehouse: async () => {
      const [row] = await get(wh, '/inventory?lotId=' + otherLot)
      assert.equal(row.availableQuantity, '0')
    }
  })
  if (singleBatch) {
    for (const read of readers) await read()
    const draw = await consume()
    const run = beforeSubmit => handoff(draw, requirements.targets, t.transferId,
      (path, body, status) => send(a, op + path, body, status), (operator = false) => get(operator ? a : master, op + '/measurements'),
      beforeSubmit)
    if (t12) {
      const { checkVersions } = await import('./c211-thirty.versions.mjs')
      const proof = await checkVersions({ db, owner, state, rest, server: app.server, settings, secondPhone, signers, sign: signers.get('test-operator'), get, send, chief, tech, master, operator: a, order, cardId, requirements, draw,
        dest, workshopId, origin, organizationId, password, otherShift: async () => secondShift(await firstShift(await seed(owner))) }, run)
      writeFileSync(state + '/t12.json', JSON.stringify({ organizationId, password, ...proof }), { mode: 0o600 })
    } else await run()
    return
  }
  return { readers, inspect, consume }
}

async function handoff(draw, targets, transferId, post, readJournal, beforeSubmit) {
  const { operationId, versionId, startAuthorizationId, authorId, handlingUnitId: pack } = draw
  const context = { versionId, startAuthorizationId }
  const stock = async () => (await db.query(`
    SELECT (SELECT jsonb_agg(m ORDER BY id) FROM stock_movements m) AS movements,
      (SELECT jsonb_agg(p ORDER BY id) FROM stock_positions p) AS positions,
      (SELECT jsonb_agg(r ORDER BY id) FROM reservations r) AS reserves`)).rows[0]
  const before = await stock()
  assert.equal(before.movements.length, 4)
  const credit = await db.query('SELECT position_id FROM warehouse_transfer_receipts WHERE transfer_id=$1', [transferId])
  assert.deepEqual(credit.rows, [{ position_id: draw.positionId }])
  const debit = before.movements.find(m => m.id === draw.movementId)
  assert.equal(debit.action_id, draw.physicalActionId)
  assert.deepEqual([debit.kind, debit.quantity, debit.position_id, debit.reservation_id],
    ['consumption', -18, draw.positionId, draw.reservationId])
  const position = before.positions.find(p => p.id === draw.positionId)
  assert.deepEqual([position.handling_unit_id, position.physical_quantity], [pack, 2])
  assert.deepEqual(before.reserves.map(r => [r.id, r.authorization_id, r.remaining]), [[draw.reservationId, startAuthorizationId, 0]])

  const observed = { viscosity: '1.25', density: '1.03', grind_fineness: '11', dry_solids_fraction: '49' }
  const readings = targets.map(({ field, unit, mixingIndicator }) => ({
    parameter: field, unit, mixingIndicator, value: observed[mixingIndicator], measurementId: randomUUID()
  }))
  const mass = { parameter: 'Масса суспензии', measurementPurpose: 'suspension_mass',
    unit: 'kg', value: withLoss ? '16.000' : '18.000', measurementId: randomUUID() }
  const facts = [...readings, mass]
  for (const fact of facts) {
    const correct = t12 && fact.mixingIndicator === 'viscosity'
    await post('/measurements', { ...context, ...fact, value: correct ? '1.20' : fact.value,
      occurredAt: new Date().toISOString(), sampleContext: {} })
    if (correct) await post('/measurements/corrections', { measurementId: fact.measurementId, oldValue: '1.20',
      newValue: fact.value, reason: 'Сверка с прибором', occurredAt: new Date().toISOString() })
  }
  const confirmation = await post('/mixing-inputs/confirm-remaining', {
    consumptionEventId: draw.eventId, versionId, handlingUnitId: pack, unit: 'kg',
    actualRemaining: '2', remeasured: false, occurredAt: new Date().toISOString()
  })
  assert.deepEqual([confirmation.authorId, confirmation.startAuthorizationId, confirmation.consumptionEventId],
    [authorId, startAuthorizationId, draw.eventId])
  assert.deepEqual([confirmation.handlingUnitId, confirmation.actualRemaining, confirmation.remainingObserved,
    confirmation.lossObserved, confirmation.remeasured], [pack, '2', '2', draw.lossObserved, false])
  context.snapshot = (await readJournal(true)).snapshot
  let receipt
  if (beforeSubmit) {
    const { race, extra, deliver } = await beforeSubmit()
    facts.push(extra)
    const refreshed = await readJournal(true)
    assert.notEqual(refreshed.snapshot, context.snapshot)
    await post('/mixing-submissions', context, 409)
    context.snapshot = refreshed.snapshot
    const [ack, submitted] = await Promise.all([race(), deliver(context)])
    assert.ok(ack.applied === false || ack.code === 'version_stale')
    receipt = submitted
  } else receipt = await post('/mixing-submissions', context, preparationRequired ? 409 : 201)
  const journal = await readJournal()
  assert.deepEqual([journal.operationId, journal.versionId, journal.operationStatus],
    [operationId, versionId, 'Операция не закрыта'])
  assert.deepEqual(journal.latestMeasurementIds, Object.fromEntries(readings.map(r => [r.mixingIndicator, r.measurementId])))
  assert.equal(journal.suspensionMassMeasurementId, mass.measurementId)
  assert.equal(journal.measurements.length, facts.length)
  assert.deepEqual(journal.tolerances, t12 ? [{ mixType: 'А' }] : [{ mixType: 'А', toleranceText: '± 0,10 кг по ТК' }])
  assert.deepEqual(journal.balance, { chargedMg: withLoss ? '16000000' : '18000000', differenceMg: '0' })
  assert.deepEqual(new Set(journal.measurements.map(r => [r.measurementId, r.authorId, r.value, r.unit])),
    new Set(facts.map(r => [r.measurementId, authorId, r.value, r.unit])))
  assert.deepEqual(journal.reviewGaps, [])
  assert.equal(journal.hasMissingConsumptionFact, false)
  assert.deepEqual(await stock(), before)
  if (preparationRequired) {
    assert.equal(journal.submissionReview, undefined)
    // The current submission contract excludes recipes requiring preparation.
    assert.equal(receipt.code, 'invalid_request')
    assert.match(receipt.message, /без подготовки сырья/)
    const events = await db.query(`
      SELECT e.event_id, e.author_id, e.original::jsonb->'payload' AS payload
      FROM server_events e JOIN event_processing ep USING(event_id)
      JOIN physical_actions a USING(org_id,event_id)
      WHERE e.kind='material_consumed' AND ep.status='applied' AND a.action_id=$1`, [debit.action_id])
    const { eventId, authorId: actor, receivedAt, reservedRemaining, ...payload } = draw
    assert.deepEqual(events.rows, [{ event_id: eventId, author_id: actor, payload }])
    const submitted = await db.query("SELECT 1 FROM server_events WHERE kind='mixing_submitted'")
    assert.equal(submitted.rowCount, 0)
    console.log(`Single batch: ${draw.quantity} kg consumed + ${draw.lossObserved} kg loss, one -18 kg debit, 2/0 kg left, five readings, preparation blocked submission (409), open`)
    return
  }
  assert.deepEqual([receipt.operationId, receipt.versionId, receipt.startAuthorizationId, receipt.authorId],
    [operationId, versionId, startAuthorizationId, authorId])
  const submitted = await db.query(`
    SELECT event_id, author_id, original::jsonb AS original, status
    FROM server_events JOIN event_processing USING(event_id) WHERE kind='mixing_submitted'`)
  assert.equal(submitted.rowCount, 1)
  const [event] = submitted.rows
  assert.deepEqual([event.event_id, event.author_id, event.status, event.original.payload, event.original.latestDrawIds],
    [receipt.eventId, authorId, 'applied', context, [draw.eventId]])
  assert.deepEqual(event.original.readings.map(r => r.measurementId).sort(), facts.filter(r => r.mixingIndicator || r.measurementPurpose).map(r => r.measurementId).sort())
  assert.deepEqual(journal.submissionReview, {
    eventId: receipt.eventId, currentReadings: event.original.readings, matchesSubmittedReadings: true, matchesSubmittedDraws: true
  })
  if (t12) return receipt
  // Fault injection is owner-only. Every journal read still uses the restricted HTTPS server.
  const legacy = structuredClone(event.original)
  delete legacy.snapshot
  delete legacy.revision
  delete legacy.payload.snapshot
  const replaceOriginal = original => owner.query(
    'UPDATE server_events SET original=$2,original_hash=$3 WHERE event_id=$1', [receipt.eventId, original, hashSecret(original)])
  const saved = (await owner.query('SELECT original FROM server_events WHERE event_id=$1', [receipt.eventId])).rows[0].original
  await replaceOriginal(JSON.stringify(legacy))
  try {
    const historical = await readJournal()
    assert.deepEqual(historical.submissionReview, journal.submissionReview)
    assert.equal(historical.latestSubmission.stale, true)
    assert.equal(historical.latestSubmission.revision, 1)
  } finally {
    await replaceOriginal(saved)
  }
  for (const id of [receipt.eventId, confirmation.eventId, draw.eventId]) {
    await owner.query('UPDATE server_events SET original_hash=$2 WHERE event_id=$1', [id, hashSecret('damaged')])
    try {
      const review = await readJournal()
      if (id === receipt.eventId) assert.equal(review.submissionReview, undefined)
      if (id === confirmation.eventId) assert.deepEqual(review.reviewGaps, ['remaining_confirmations'])
      if (id === draw.eventId) assert.equal(review.submissionReview.matchesSubmittedDraws, null)
    } finally {
      await owner.query("UPDATE server_events SET original_hash=sha256(convert_to(original,'UTF8')) WHERE event_id=$1", [id])
    }
  }
  assert.deepEqual(await readJournal(), journal)
  const correction = await post('/measurements/corrections', {
    measurementId: mass.measurementId, oldValue: mass.value, newValue: '17.999',
    reason: 'Уточнена масса', occurredAt: new Date().toISOString()
  })
  const revised = await readJournal()
  assert.deepEqual(revised.submissionReview, {
    eventId: receipt.eventId, matchesSubmittedReadings: false, matchesSubmittedDraws: true,
    currentReadings: event.original.readings.map(r => r.measurementId === mass.measurementId
      ? { ...r, correctionId: correction.correctionId } : r)
  })
  assert.deepEqual(await stock(), before)
  console.log('Single batch: incoming QA through submission, one -18 kg debit, 2/0 kg left, five readings, one applied submission, open')
}

async function verify(db) {
  const result = await db.query(`
    SELECT
      (SELECT count(DISTINCT id) FROM employees) AS employees,
      (SELECT count(*) FROM start_authorizations) AS starts,
      (SELECT count(*) FROM reservations) AS reservations,
      (SELECT count(*) FROM stock_movements) AS movements,
      (SELECT count(*) FROM stock_movements WHERE kind='consumption') AS consumption,
      (SELECT count(DISTINCT a.org_id) FROM start_authorizations a
        JOIN reservations r ON (r.org_id,r.authorization_id)=(a.org_id,a.id)
        JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
        WHERE a.used_at IS NOT NULL AND a.unit='kg' AND a.max_quantity=18
          AND p.physical_quantity=20 AND r.remaining=18) AS valid`)
  const ledger = await db.query(`
    SELECT kind, count(*)::int AS n, count(DISTINCT org_id)::int AS orgs,
      bool_and(quantity = CASE WHEN kind='warehouse_dispatch' THEN -20 ELSE 20 END) AS exact
    FROM stock_movements GROUP BY kind ORDER BY kind`)
  assert.deepEqual(ledger.rows, ['inventory_inbound', 'warehouse_dispatch', 'warehouse_transfer_receipt']
    .map(kind => ({kind, n:5, orgs:5, exact:true})))
  console.log('SQL', result.rows[0])
  assert.deepEqual(result.rows[0], { employees: '30', starts: '5', reservations: '5', movements: '15', consumption: '0', valid: '5' })
}

const database = restored ? 'restored' : 'postgres'
const pool = user => connect('postgres://' + user + '@localhost/' + database + '?host=' + state)
const owner = pool('fixture')
const db = pool('mf_thirty')
let settings, app, rendezvous, lost, targetPosition
try {
  if (!restored) {
    await owner.query('CREATE ROLE mf_thirty LOGIN')
    await migrate(owner, 'test', 'mf_thirty')
  }
  if (shared || t12 || clients) {
    const role = await db.query(`SELECT current_user FROM pg_roles WHERE rolname=current_user AND NOT rolsuper
      AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls AND NOT has_table_privilege('security_audit','SELECT')`)
    assert.deepEqual(role.rows, [{ current_user: 'mf_thirty' }])
  }
  settings = {
    db, webRoot: clients ? 'web/dist' : undefined, environment: 'test', webOrigin: origin, signingSecret: randomBytes(48),
    https: { key: readFileSync(state + '/key'), cert: readFileSync(state + '/cert'), minVersion: 'TLSv1.2' }
  }
  app = await buildApp(settings)
  let loseAck = t12 && clients === "android"
  if (t02 || t12) app.addHook('onSend', async (request, reply, payload) => {
    if (loseAck && request.url.endsWith("/version-acknowledgements") && request.method === "POST" &&
        !request.headers["x-test-drop"] && reply.statusCode === 200 && request.body.payload.completed === "Замес измерен на Android") {
      loseAck = false
      reply.raw.destroy()
    }
    if (t02 && clients === "android" && request.url === "/api/v1/sync/events" && request.body.type === "material_consumed" && reply.statusCode === 200) {
      expenseReplies.push(JSON.parse(payload))
      if (expenseReplies.length === 1) reply.raw.destroy()
    }
    if (request.headers['x-test-drop'] && reply.statusCode === 200) reply.raw.destroy()
    return payload
  })
  if (shared) {
    app.addHook('preHandler', async request => rendezvous?.(request))
    app.addHook('onSend', async (request, reply, payload) => {
      if (!lost && request.url.endsWith('/consume') && reply.statusCode === 201 && request.body.positionId === targetPosition) {
        lost = { key: request.headers['idempotency-key'], receipt: JSON.parse(payload) }
        reply.raw.destroy()
      }
      return payload
    })
  }
  await app.listen({ host: '127.0.0.1', port: 38473 })
  if (restored) {
    const proof = JSON.parse(readFileSync(state + '/t12.json', 'utf8'))
    const chief = await webLogin(proof)
    const read = async status => (await rest('GET', proof.archive, status, chief)).body
    assert.deepEqual(await read(200), proof.records)
    await rest('GET', proof.latest, 409, chief)
    const audit = await owner.query(`
      SELECT v.id FROM production_order_versions v JOIN security_audit a ON a.org_id=v.org_id
        AND a.action='production_order_mix_proposed' AND a.actor_id=v.author_id AND a.reason=v.reason
        AND a.detail->>'proposalId'=v.id::text AND a.detail->>'baseVersionId'=v.base_version_id::text
        AND a.detail->>'operationId'=$1 AND a.detail->>'orderId'=v.order_id::text
      WHERE v.proposal AND v.base_version_id=$2`, [proof.records[0].operationId, proof.records[0].versionId])
    assert.equal(audit.rowCount, 2)
    const decisions = await owner.query(`
      SELECT d.action FROM order_decisions d JOIN security_audit a ON a.org_id=d.org_id
        AND a.action='production_order_' || d.action AND a.actor_id=d.author_id AND a.reason=d.reason
        AND a.detail->>'versionId'=d.version_id::text AND a.detail->>'orderId'=d.order_id::text
      WHERE d.version_id=ANY($1::uuid[]) ORDER BY d.action`, [audit.rows.map(row => row.id)])
    assert.deepEqual(decisions.rows, [{ action: 'approve' }, { action: 'force_approve' }])
    const { storedVersionAck } = await import('../server/dist/orders/mixing/mixing-signatures.js')
    const restoredAcks = await owner.query(`
      SELECT a.event_id, a.base_version_id, a.version_id, e.original_hash, e.original, d.public_key, p.status
      FROM operation_version_acknowledgements a JOIN server_events e USING(org_id,event_id)
      JOIN devices d ON (d.org_id,d.id)=(e.org_id,e.device_id)
      JOIN event_processing p USING(event_id) JOIN security_audit u ON u.detail->>'eventId'=e.original::jsonb->>'eventId'
        AND lower(u.detail->>'eventId')=e.event_id::text AND u.action=e.kind AND u.org_id=e.org_id
      WHERE e.original_hash=sha256(convert_to(e.original,'UTF8')) AND e.author_id=a.employee_id
        AND e.original::jsonb->>'versionId'=a.base_version_id::text AND e.original::jsonb#>>'{payload,versionId}'=a.version_id::text
        AND NOT EXISTS (SELECT FROM jsonb_array_elements(e.original::jsonb#>'{payload,evidence,facts}') f
          LEFT JOIN server_events src ON src.event_id=(f->>'eventId')::uuid
          WHERE encode(sha256(convert_to(src.original,'UTF8')),'hex') IS DISTINCT FROM f->>'hash')`)
    assert.equal(restoredAcks.rowCount, proof.ackCount)
    for (const row of restoredAcks.rows) {
      const { deviceSignature, ...signed } = JSON.parse(row.original)
      assert.ok(verifySignature('sha256', Buffer.from(canonicalJson(signed)), { key: row.public_key, type: 'spki', format: 'der' },
        Buffer.from(deviceSignature, 'base64')))
      const saved = await storedVersionAck(db, proof.organizationId, signed.startAuthorizationId,
        signed.payload.operationId, row.base_version_id, row.version_id)
      assert.equal(saved.eventId, row.event_id)
      assert.equal(saved.hash, row.original_hash.toString('hex'))
      console.log('Restored personal ACK', row.event_id, row.original_hash.toString('hex'), row.base_version_id, row.version_id)
    }
    assert.ok(restoredAcks.rows.every(row => row.status === 'received'))
    assert.ok(restoredAcks.rows.some(row => row.original_hash.toString('hex') === proof.ackHash))
    console.log('T12 fresh HTTPS session on restored database matches original journal')
    // Fault injection only in the disposable restored copy, after comparison.
    const fault = await owner.query("UPDATE measurement_corrections SET new_value='99' WHERE id=$1", [proof.correctionId])
    assert.equal(fault.rowCount, 1)
    assert.equal((await read(409)).code, 'version_stale')
  } else if (t02 || singleBatch || shared) await route(await secondShift(await firstShift(await seed(owner))))
  else await runThirty()
} finally {
  if (shared) reportOperations()
  await app?.close()
  await db.end()
  await owner.end()
}

async function checkStaff({ chief, tech, wh, qa, master, workshopId, organizationId }, crew) {
  const staff = await db.query(`
    SELECT e.role, count(DISTINCT employee_id)::int AS n
    FROM sessions s JOIN employees e ON (s.org_id,s.employee_id)=(e.org_id,e.id)
    WHERE s.org_id=$1 AND s.revoked_at IS NULL AND s.expires_at>now() GROUP BY e.role`, [organizationId])
  assert.deepEqual(Object.fromEntries(staff.rows.map(r => [r.role, r.n])),
    { chief: 1, technologist: 1, qa: 1, warehouse: 1, supervisor: 1, operator: 25 })
  for (const [role, headers] of Object.entries({ chief, technologist: tech, qa, warehouse: wh })) {
    const { body } = await rest('GET', '/auth/session', 200, headers)
    assert.deepEqual([body.role, body.status], [role, 'active'])
  }
  const ids = new Set()
  async function check(headers, role) {
    const { body: { employee } } = await rest('GET', '/me', 200, headers)
    assert.equal(employee.role, role)
    assert.deepEqual(employee.workshopIds, [workshopId])
    ids.add(employee.employeeId)
    return { headers, employeeId: employee.employeeId }
  }
  await check(master, 'supervisor')
  const members = await Promise.all(crew.map(headers => check(headers, 'operator')))
  assert.equal(ids.size, 26)
  return members
}

async function sharedReserve({ crew, readers, master, path, source, versionId, operationId, get, organizationId, inbound, warehouse }) {
  const control = await secondShift(await firstShift(await seed(owner, [])))
  const { reservationId, positionId, handlingUnitId, lotId, unit } = source
  const commands = crew.slice(0, 2).map(({ headers, employeeId }) => {
    const input = { versionId, reservationId, positionId, handlingUnitId, lotId, unit,
      expectedReservedRemaining: '18', quantity: '3', remainingObserved: '17', lossObserved: '0',
      physicalActionId: randomUUID(), occurredAt: new Date().toISOString() }
    const write = (auth, status) => rest('POST', path + '/consume', status, auth, input)
    const keyed = headersWithKey(headers)
    return { employeeId, input, keyed, run: () => write(keyed, [201, 409]), retry: () => write(headersWithKey(headers), 201) }
  })
  const denied = await rest('POST', path + '/consume', 403, headersWithKey(master),
    { ...commands[0].input, physicalActionId: randomUUID() })
  assert.equal(denied.body.code, 'permission_denied')
  const observe = async ({ headers }) => {
    const { sources } = await get(headers, path)
    assert.equal(sources.length, 1)
    const [row] = sources
    assert.deepEqual([row.positionId, row.reservationId, row.handlingUnitId, row.lotId], [positionId, reservationId, handlingUnitId, lotId])
    assert.deepEqual([row.physicalQuantity, row.reservedRemaining, row.eligible], ['20', '18', true])
  }

  targetPosition = positionId
  await Promise.all(crew.slice(0, 2).map(observe))
  const foreign = await rest('POST', path + '/consume', 403, headersWithKey(control.a), commands[0].input)
  assert.equal(foreign.body.code, 'permission_denied')
  const originals = async () => (await db.query(
    'SELECT event_id, original, original_hash FROM server_events WHERE org_id=$1 ORDER BY event_id', [organizationId])).rows
  const attempt = async command => {
    try {
      const result = await command.run()
      assert.equal(result.status, 409, 'Successful response must be lost before the client sees it')
      return result
    } catch (error) {
      assert.equal(error.code, 'ECONNRESET')
      assert.ok(lost?.disconnected)
      assert.equal(lost.key, command.keyed['Idempotency-Key'])
      return { status: 201, body: lost.receipt }
    }
  }
  const writes = await transaction(owner, async tx => {
    const lock = await tx.query('SELECT pg_backend_pid() AS pid FROM stock_positions WHERE org_id=$1 AND id=$2 FOR UPDATE',
      [organizationId, positionId])
    // A row lock alone must not obstruct another lot in the warehouse of this organization.
    assert.equal(lock.rowCount, 1)
    await inbound()
    const before = await originals()
    const sessions = new Set()
    const ready = Promise.withResolvers(), reading = Promise.withResolvers()
    rendezvous = ({ headers, method }) => {
      sessions.add(headers.authorization ?? headers.cookie)
      if (sessions.size === 30) ready.resolve()
      return method === 'POST' ? ready.promise : reading.promise
    }
    const start = performance.now()
    const attempts = Promise.allSettled(commands.map(attempt))
    const reads = Promise.allSettled([...crew.slice(2).map(observe), ...readers.map(read => read())])
    try {
      const chain = await blockedWriters(lock.rows[0].pid)
      assert.equal(sessions.size, 30)
      rendezvous = undefined
      reading.resolve()
      const independent = await route(control)
      const other = await independent.consume()
      assert.notEqual(other.positionId, positionId)
      await warehouse()
      for (const result of await reads) if (result.status === 'rejected') throw result.reason
      assert.deepEqual(await blockedWriters(lock.rows[0].pid), chain)
      console.log('30 sessions, blocked PG writers', chain, '28 reads and control route completed before unlock ms',
        (performance.now() - start).toFixed(1))
      // Return the pending promises without awaiting them inside the row lock.
      return { attempts, other, before, start }
    } finally {
      rendezvous = undefined
      ready.resolve()
      reading.resolve()
    }
  })
  const results = (await writes.attempts).map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409])
  console.log('30 sessions through lost ACK and rejection ms', (performance.now() - writes.start).toFixed(1))
  const winner = results.findIndex(r => r.status === 201)
  const { employeeId, input, retry, keyed } = commands[winner]
  const receipt = results[winner].body
  assert.equal(lost.key, keyed['Idempotency-Key'])
  assert.equal(results[1 - winner].body.code, 'invalid_request')
  assert.deepEqual([receipt.authorId, receipt.physicalActionId, receipt.reservedRemaining], [employeeId, input.physicalActionId, '15'])
  const committed = await originals()
  const event = committed.find(row => row.event_id === receipt.eventId)
  assert.deepEqual(committed.filter(row => row !== event), writes.before)
  assert.deepEqual(event.original_hash, hashSecret(event.original))
  const { authorId, eventId, receivedAt, reservedRemaining, ...payload } = receipt
  const identity = await db.query('SELECT device_id FROM sessions WHERE token_hash=$1 AND employee_id=$2',
    [hashSecret(keyed.authorization.slice('Bearer '.length)), employeeId])
  const deviceId = identity.rows[0].device_id
  const original = JSON.parse(event.original)
  for (const [field, value] of Object.entries(input)) assert.equal(payload[field], value)
  assert.deepEqual(original, { type: 'material_consumed', authorId, deviceId, eventId, requestId: lost.key,
    physicalActionId: input.physicalActionId, versionId, occurredAt: input.occurredAt, payload })
  const verifyBoth = async () => {
    await checkDebit(receipt, input, employeeId, operationId, 1, organizationId)
    await checkDebit(writes.other, writes.other, writes.other.authorId, writes.other.operationId, 1, control.organizationId)
  }
  await verifyBoth()
  for (const [i, command] of commands.entries()) {
    const replay = await command.run()
    assert.equal(replay.status, results[i].status)
    assert.deepEqual(replay.body, results[i].body)
  }
  assert.deepEqual((await retry()).body, receipt)
  const stale = { ...input, physicalActionId: randomUUID(), remainingObserved: '14' }
  const key = headersWithKey(crew[1 - winner].headers)
  const repeat = async () => (await rest('POST', path + '/consume', 409, key, stale)).body
  const refused = await repeat()
  assert.equal(refused.code, 'version_stale')
  assert.deepEqual(await repeat(), refused)
  const changed = { ...input, quantity: '4', remainingObserved: '16' }
  const mismatch = await rest('POST', path + '/consume', 409, keyed, changed)
  assert.equal(mismatch.body.code, 'idempotency_mismatch')
  const variants = await db.query('SELECT original, original_hash FROM event_variants WHERE event_id=$1', [eventId])
  assert.equal(variants.rowCount, 1)
  const variant = variants.rows[0]
  assert.deepEqual(variant.original_hash, hashSecret(variant.original))
  assert.deepEqual(JSON.parse(variant.original), { type: 'material_consumed', authorId, deviceId, operationId,
    requestId: lost.key, input: changed })
  assert.deepEqual((await commands[winner].run()).body, receipt)
  const rejected = await db.query('SELECT action_id FROM physical_actions WHERE action_id IN ($1,$2)',
    [commands[1 - winner].input.physicalActionId, stale.physicalActionId])
  assert.equal(rejected.rowCount, 0)
  assert.deepEqual(await originals(), committed)
  await verifyBoth()
}

async function blockedWriters(holder) {
  const deadline = performance.now() + 5000
  do {
    const { rows } = await owner.query(`
      SELECT w.pid AS writer, q.pid AS waiter
      FROM pg_stat_activity w JOIN pg_stat_activity q ON w.pid=ANY(pg_blocking_pids(q.pid))
      WHERE w.usename='mf_thirty' AND q.usename='mf_thirty' AND w.wait_event_type='Lock'
        AND $1=ANY(pg_blocking_pids(w.pid)) AND w.query ILIKE '%UPDATE stock_positions%'
        AND q.wait_event='advisory' AND q.query LIKE '%pg_advisory_xact_lock%'`, [holder])
    if (rows.length === 1) return rows[0]
  } while (performance.now() < deadline)
  assert.fail('Missing fixture → stock update → organization lock chain')
}

async function checkDebit(receipt, input, employeeId, operationId, events = 1, org = null) {
  const { positionId, reservationId } = input
  const counts = await db.query(`
    SELECT (SELECT count(*)::int FROM stock_movements WHERE kind='consumption' AND ($1::uuid IS NULL OR org_id=$1)) AS debits,
      (SELECT count(*)::int FROM server_events WHERE kind='material_consumed' AND ($1::uuid IS NULL OR org_id=$1)) AS events`, [org])
  assert.deepEqual(counts.rows, [{ debits: 1, events }])
  // Only the isolated fixture owner can read the append-only audit.
  const audit = await owner.query(`
    SELECT actor_id, detail->>'eventId' AS event FROM security_audit WHERE action='material_consumed' AND ($1::uuid IS NULL OR org_id=$1)`, [org])
  assert.deepEqual(audit.rows, [{ actor_id: employeeId, event: receipt.eventId }])
  const effects = await db.query(`
    SELECT m.id, m.quantity::text, m.position_id, m.reservation_id, a.action_id, e.event_id, e.author_id,
      e.original::jsonb->'payload'->>'operationId' AS operation, ep.status, p.physical_quantity::text, r.remaining::text
    FROM stock_movements m JOIN physical_actions a USING(org_id, action_id)
    JOIN server_events e USING(org_id, event_id) JOIN event_processing ep USING(event_id)
    JOIN reservations r ON (r.org_id,r.id,r.position_id)=(m.org_id,m.reservation_id,m.position_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    WHERE m.kind='consumption' AND e.kind='material_consumed' AND ($1::uuid IS NULL OR m.org_id=$1)`, [org])
  assert.deepEqual(effects.rows, [{ id: receipt.movementId, quantity: '-3', position_id: positionId,
    reservation_id: reservationId, action_id: input.physicalActionId, event_id: receipt.eventId,
    author_id: employeeId, operation: operationId, status: 'applied', physical_quantity: '17', remaining: '15' }])
}

async function runThirty() {
  const groups = []
  for (let i = 0; i < 5; i++) groups.push(await seed(owner))
  // Same loopback IP for everyone. Respect /auth/login's 15 logins per minute.
  const first = await wave('login 1', groups.map(group => () => firstShift(group)))
  await delay(60_000)
  const sessions = await wave('login 2', first.map(group => () => secondShift(group)))
  const routes = await wave('routes', sessions.map(session => () => route(session)))
  await wave('workplaces', routes.flatMap(r => [...r.readers, r.inspect]))
  await verify(db)

  const staff = await db.query(`
    SELECT count(DISTINCT employee_id)::int AS employees, count(DISTINCT (s.org_id,e.role))::int AS workplaces
    FROM sessions s JOIN employees e ON (e.org_id,e.id)=(s.org_id,s.employee_id)
    WHERE s.revoked_at IS NULL AND s.expires_at > now()`)
  assert.deepEqual(staff.rows[0], { employees: 30, workplaces: 30 })
  const results = await wave('mixed', [...routes.map(r => r.consume), ...routes.flatMap(r => r.readers)])
  const debits = await db.query(`
    SELECT m.id AS "movementId", e.event_id AS "eventId", e.author_id AS "authorId",
      m.position_id AS "positionId", m.reservation_id AS "reservationId"
    FROM stock_movements m JOIN physical_actions a USING (org_id,action_id)
    JOIN server_events e USING (org_id,event_id) JOIN event_processing ep USING (event_id)
    JOIN reservations r ON (r.org_id,r.id,r.position_id)=(m.org_id,m.reservation_id,m.position_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    WHERE m.kind='consumption' AND m.quantity=-3 AND e.kind='material_consumed'
      AND ep.status='applied' AND r.remaining=15 AND p.physical_quantity=17`)
  assert.equal((await db.query('SELECT count(*)::int AS n FROM stock_movements')).rows[0].n, 20)
  assert.equal(debits.rowCount, 5)
  const receipts = results.slice(0, routes.length).map(({ movementId, eventId, authorId, positionId, reservationId }) =>
    ({ movementId, eventId, authorId, positionId, reservationId }))
  assert.deepEqual(new Set(debits.rows), new Set(receipts))
  console.log('Mixed: 30 employees, six roles in five organizations, five applied -3 kg, each 17 physical / 15 reserved')
}

async function lostConsumptionAck(inputsPath, input, operator, teammate, master, operationId) {
  const proxy = fork('.github/checks/c216-android-queue-proxy.mjs', [state + (clients ? '/ca.pem' : '/cert'), '0'], {
    env: { PORT: '38473', TLS_KEY_FILE: state + '/key', TLS_CERT_FILE: state + '/cert' }
  })
  try {
    const [port] = await once(proxy, 'message', { signal: AbortSignal.timeout(5000) })
    const endpoint = 'https://127.0.0.1:' + port
    const post = async (headers, body, status) => (await rest('POST', inputsPath + '/consume', status, headers, body, endpoint)).body
    const first = headersWithKey(operator)
    await assert.rejects(post(first, input, 201), { code: 'ECONNRESET' })
    const { body: { consumption } } = await rest('GET', '/__queue_probe', 200, {}, undefined, endpoint)
    assert.equal(consumption.length, 1)
    const [lost] = consumption
    assert.deepEqual([lost.status, lost.waiting, lost.key, JSON.parse(lost.body)], [201, true, first['Idempotency-Key'], input])
    const receipt = JSON.parse(lost.receipt)
    const { eventId, authorId, receivedAt, reservedRemaining, ...payload } = receipt
    const identity = async headers => {
      const { rows } = await db.query(`
        SELECT employee_id AS "authorId", device_id AS "deviceId" FROM sessions
        WHERE token_hash=$1 AND revoked_at IS NULL`, [hashSecret(headers.authorization.slice('Bearer '.length))])
      assert.equal(rows.length, 1)
      return rows[0]
    }
    const writer = await identity(operator)
    const other = await identity(teammate)
    assert.equal(authorId, writer.authorId)
    assert.notEqual(authorId, other.authorId)
    const original = async id => {
      const { rows: [event] } = await db.query('SELECT original,original_hash FROM server_events WHERE event_id=$1', [id])
      assert.deepEqual(event.original_hash, hashSecret(event.original))
      return event.original
    }
    // A separate connection must see the committed debit before any retry.
    await checkDebit(receipt, input, authorId, operationId)
    const saved = await original(eventId)
    assert.deepEqual(JSON.parse(saved), { type: 'material_consumed', eventId, ...writer, requestId: lost.key,
      physicalActionId: input.physicalActionId, versionId: input.versionId, occurredAt: input.occurredAt, payload })
    assert.deepEqual(await post(first, input, 201), receipt)
    assert.deepEqual(await post(headersWithKey(operator), input, 201), receipt)

    // Operator observation only. This is not a supervisor's reserve reconciliation.
    const observation = { consumptionEventId: eventId, versionId: input.versionId, handlingUnitId: input.handlingUnitId,
      unit: input.unit, actualRemaining: '17', remeasured: false, occurredAt: new Date().toISOString() }
    const confirmationKey = headersWithKey(operator)
    const confirm = async () => (await rest('POST', inputsPath + '/confirm-remaining', 201, confirmationKey, observation)).body
    const confirmed = await confirm()
    const observed = await original(confirmed.eventId)
    assert.deepEqual(JSON.parse(observed), { type: 'remaining_confirmed', eventId: confirmed.eventId,
      ...writer, operationId, requestId: confirmationKey['Idempotency-Key'], occurredAt: observation.occurredAt,
      startAuthorizationId: receipt.startAuthorizationId, payload: observation })

    // A distinct action balances physical stock (17 - 1 = 16) but expects the pre-draw reserve.
    // The failed reserve update must roll back the preceding stock update.
    const late = { ...input, physicalActionId: randomUUID(), quantity: '1', remainingObserved: '16' }
    assert.equal((await post(headersWithKey(master), late, 403)).code, 'permission_denied')
    // In this disposable database only, nextval survives rollback and witnesses the attempted debit.
    await owner.query(`
      CREATE SEQUENCE attempted_debit;
      GRANT USAGE ON SEQUENCE attempted_debit TO mf_thirty;
      CREATE FUNCTION observe_debit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM nextval('attempted_debit');
        RETURN NEW;
      END $$;
      CREATE TRIGGER observe_debit AFTER UPDATE OF physical_quantity ON stock_positions
        FOR EACH ROW WHEN (OLD.physical_quantity = 17 AND NEW.physical_quantity = 16)
        EXECUTE FUNCTION observe_debit()`)
    const lateKey = headersWithKey(teammate)
    const stale = await post(lateKey, late, 409)
    assert.equal(stale.code, 'version_stale')
    assert.equal((await owner.query('SELECT is_called FROM attempted_debit')).rows[0].is_called, true)
    await checkDebit(receipt, input, authorId, operationId)
    assert.deepEqual(await post(lateKey, late, 409), stale)
    await checkDebit(receipt, input, authorId, operationId)
    assert.equal((await db.query('SELECT 1 FROM physical_actions WHERE action_id=$1', [late.physicalActionId])).rowCount, 0)

    const rejected = headersWithKey(teammate)
    const conflict = { ...input, quantity: '4', remainingObserved: '16' }
    const changed = { ...input, physicalActionId: randomUUID(), quantity: '5', remainingObserved: '15' }
    const expected = []
    async function checkConflicts() {
      const variants = await db.query(`
        SELECT event_id, original, original_hash FROM event_variants ORDER BY original::jsonb#>>'{input,quantity}'`)
      for (const row of variants.rows) assert.deepEqual(row.original_hash, hashSecret(row.original))
      assert.deepEqual(variants.rows.map(row => ({ eventId: row.event_id, variant: JSON.parse(row.original) })),
        expected.map(input => ({ eventId, variant: { type: 'material_consumed', operationId,
          requestId: rejected['Idempotency-Key'], ...other, input } })))
      const audit = await owner.query(`
        SELECT actor_id, device_id, detail FROM security_audit WHERE action='material_consumption_conflict'
        ORDER BY detail->>'physicalActionId'`)
      assert.deepEqual(audit.rows, expected.map(body => body.physicalActionId).sort().map(physicalActionId => ({
        actor_id: other.authorId, device_id: other.deviceId, detail: { eventId, operationId, physicalActionId }
      })))
    }
    await checkConflicts()
    for (const body of [conflict, changed]) {
      const denial = await post(rejected, body, 409)
      assert.equal(denial.code, 'idempotency_mismatch')
      expected.push(body)
      await checkConflicts()
      assert.deepEqual(await post(rejected, body, 409), denial)
      await checkConflicts()
    }
    assert.deepEqual(await confirm(), confirmed)
    assert.equal(await original(confirmed.eventId), observed)
    const confirmations = await db.query(`
      SELECT event_id, author_id, device_id, status FROM server_events JOIN event_processing USING(event_id)
      WHERE kind='remaining_confirmed'`)
    assert.deepEqual(confirmations.rows, [{ event_id: confirmed.eventId, author_id: writer.authorId,
      device_id: writer.deviceId, status: 'applied' }])
    assert.equal(await original(eventId), saved)
    await checkDebit(receipt, input, authorId, operationId)
    console.log('T14 partial HTTPS: operator confirmation preserved, supervisor 403, stale reserve 409 twice, 17/15 kg')
    console.log('T02 HTTPS: lost 201, two replays, two authors, two variants and conflict audits, one debit, 17/15 kg')
    return receipt
  } finally {
    proxy.kill()
  }
}

async function checkReconciliation(debit, master, signers, chief, location, operator) {
  const signMeasurement = signers.get('test-supervisor')
  const signExpense = signers.get('test-operator')
  const { eventId, reservationId, versionId, startAuthorizationId, positionId, unit } = debit
  const send = async (headers, body, status = 200) => (await rest('POST', '/sync/events', status, headers, body)).body
  const employee = async headers => (await rest('GET', '/me', 200, headers)).body.employee.employeeId
  async function stock(available, events = 1) {
    const { body } = await rest('GET', '/inventory?locationId=' + location, 200, chief)
    const row = body.find(r => r.positionId === positionId)
    assert.deepEqual([row.physicalQuantity, row.reservedQuantity, row.availableQuantity], ['17', '15', available])
    await checkDebit(debit, debit, debit.authorId, debit.operationId, events)
  }
  await stock('2')
  const late = { versionId, reservationId, positionId, lotId: debit.lotId.toLowerCase(), handlingUnitId: debit.handlingUnitId,
    unit, quantity: '1', remainingObserved: '16', lossObserved: '0', expectedReservedRemaining: '15',
    physicalActionId: 'a' + randomUUID().slice(1), occurredAt: debit.occurredAt }
  const { body: phone } = await rest('POST', '/auth/offline-permit', 200, headersWithKey(operator), { bootMarker: '1' })
  const { physicalActionId, occurredAt, versionId: version, ...input } = late
  const expense = { envelopeVersion: 1, type: 'material_consumed', eventId: randomUUID(), dependencies: [eventId],
    versionId: version, startAuthorizationId, physicalActionId, files: [], authorId: phone.authorId, deviceId: phone.deviceId,
    occurredAt: phone.issuedAt, offlineProof: { anchorId: phone.permitId, signedPermit: phone.signedPermit,
      elapsedMillis: 0, bootMarker: '1' }, payload: { ...input, operationId: debit.operationId } }
  const signed = signExpense(expense)
  const contradiction = signExpense({ ...expense, eventId: randomUUID(), physicalActionId: physicalActionId.toUpperCase(),
    payload: { ...expense.payload, quantity: '4', remainingObserved: '13' } })
  const uncertain = signExpense({ ...expense, eventId: randomUUID(),
    offlineProof: { ...expense.offlineProof, bootMarker: '2' } })
  await send(operator, signed, 409)
  const { body: permit } = await rest('POST', '/auth/offline-permit', 200, headersWithKey(master), { bootMarker: '1' })
  const fact = { envelopeVersion: 1, type: 'reserve_reconciled', eventId: randomUUID(), dependencies: [eventId],
    versionId, startAuthorizationId, files: [], authorId: permit.authorId, deviceId: permit.deviceId,
    occurredAt: permit.issuedAt, offlineProof: { anchorId: permit.permitId, signedPermit: permit.signedPermit,
      elapsedMillis: 0, bootMarker: '1' },
    payload: { reservationId, stage: 'measured', physicalQuantity: '17', reservedRemaining: '15', unit,
      actualRemaining: '16', reason: 'Сверены расход и упаковка, повторное взвешивание' } }
  const measurement = signMeasurement(fact)
  if (clients) {
    await send(master, measurement)
    await send(operator, signed)
    async function variantFor(quantity) {
      const changed = signExpense({ ...expense, payload: { ...expense.payload, quantity, remainingObserved: String(17 - Number(quantity)) } })
      const mismatch = await send(operator, changed, 409)
      assert.equal(mismatch.code, 'idempotency_mismatch')
      return mismatch.conflictId
    }
    return { contradiction, uncertain, variant: variantFor }
  }
  await send(operator, measurement, 403)
  const membership = await owner.query('DELETE FROM employee_workshops WHERE employee_id=$1 RETURNING workshop_id', [fact.authorId])
  await send(master, measurement, 404)
  await owner.query('INSERT INTO employee_workshops (org_id,employee_id,workshop_id) VALUES ($1,$2,$3)',
    [permit.organizationId, fact.authorId, membership.rows[0].workshop_id])
  await send(master, { ...measurement, payload: { ...fact.payload, actualRemaining: '15' } }, 403)
  await send(master, signMeasurement({ ...fact, payload: { ...fact.payload, reservedRemaining: '18' } }), 409)
  await owner.query(`CREATE FUNCTION fail_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$;
    CREATE TRIGGER fail_reconciliation BEFORE INSERT ON security_audit FOR EACH ROW
      WHEN (NEW.action='reserve_reconciled') EXECUTE FUNCTION fail_reconciliation()`)
  await send(master, measurement, 503)
  await owner.query('DROP TRIGGER fail_reconciliation ON security_audit')
  assert.equal((await db.query('SELECT FROM server_events WHERE event_id=$1', [fact.eventId])).rowCount, 0)
  await stock('2')
  const applied = await send(master, measurement)
  assert.equal(applied.processingStatus, 'applied')
  assert.deepEqual(await send(master, measurement), applied)
  assert.deepEqual((await rest('GET', '/sync/events/' + fact.eventId, 200, master)).body, applied)
  await stock('0')
  const changed = signMeasurement({ ...fact, payload: { ...fact.payload, actualRemaining: '15' } })
  const conflict = await send(master, changed, 409)
  assert.ok(conflict.conflictId)
  assert.deepEqual(await send(master, changed, 409), conflict)
  const second = await send(master, signMeasurement({ ...fact, payload: { ...fact.payload, actualRemaining: '14' } }), 409)
  assert.ok(second.conflictId && second.conflictId !== conflict.conflictId)
  const ack = { envelopeVersion: 1, type: fact.type, eventId: randomUUID(), dependencies: [fact.eventId],
    versionId, startAuthorizationId, files: [], authorId: await employee(chief), occurredAt: new Date().toISOString(),
    payload: { ...fact.payload, stage: 'acknowledged', reason: 'Подтверждаю документ сверки' } }
  await send(master, ack, 403)
  const other = await secondShift(await firstShift(await seed(owner)))
  const foreign = other.chief
  await send(foreign, { ...ack, authorId: await employee(foreign) }, 404)
  await send(chief, { ...ack, payload: { ...ack.payload, actualRemaining: '15' } }, 409)
  const path = '/operations/' + debit.operationId + '/mixing-inputs/consume'
  assert.equal((await rest('POST', path, 409, headersWithKey(operator), late)).body.code, 'quality_restricted')
  const releaseCase = process.env.T14_RELEASE === '1'
  const held = releaseCase ? [{ reason: 'reserve_dispute' }] : [{ reason: 'isolation' }, { reason: 'reserve_dispute' }]
  if (!releaseCase) await owner.query(`INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'isolation')`,
    [permit.organizationId, positionId])
  const accepted = await send(chief, ack)
  assert.equal(accepted.processingStatus, 'applied')
  assert.deepEqual(await send(chief, ack), accepted)
  await send(chief, { ...ack, eventId: randomUUID() }, 409)
  await stock('0')
  assert.deepEqual((await db.query('SELECT reason FROM active_quality_holds WHERE position_id=$1 ORDER BY reason',
    [positionId])).rows, held)
  await send(master, signed, 403)
  const { body: outsider } = await rest('POST', '/auth/offline-permit', 200, headersWithKey(other.a), { bootMarker: '1' })
  await send(other.a, other.signers.get('test-operator')({ ...expense, authorId: outsider.authorId,
    deviceId: outsider.deviceId, occurredAt: outsider.issuedAt, offlineProof: { ...expense.offlineProof,
      anchorId: outsider.permitId, signedPermit: outsider.signedPermit } }), 404)
  await send(operator, { ...signed, physicalActionId: randomUUID() }, 403)
  for (const change of [{ expectedReservedRemaining: '18' }, { remainingObserved: '13' },
    { quantity: '16', remainingObserved: '1' }, { lotId: randomUUID() }]) {
    await send(operator, signExpense({ ...expense, payload: { ...expense.payload, ...change } }), 409)
  }
  await owner.query(`CREATE TRIGGER fail_expense BEFORE INSERT ON security_audit FOR EACH ROW
      WHEN (NEW.action='material_consumed_conflict') EXECUTE FUNCTION fail_reconciliation()`)
  await send(operator, signed, 503)
  await owner.query('DROP TRIGGER fail_expense ON security_audit')
  assert.equal((await db.query('SELECT FROM server_events WHERE event_id=$1', [expense.eventId])).rowCount, 0)
  await stock('0')
  const competing = signExpense({ ...expense, eventId: randomUUID() })
  const [receipt, rival, replay] = await Promise.all([signed, competing, signed].map(event => send(operator, event)))
  assert.deepEqual(replay, receipt)
  for (const result of [receipt, rival]) {
    assert.deepEqual([result.deliveryStatus, result.processingStatus, result.reasonCode, result.conflictId],
      ['received', 'conflict', 'version_stale', result.eventId])
    assert.deepEqual((await rest('GET', '/sync/events/' + result.eventId, 200, operator)).body, result)
  }
  assert.deepEqual([receipt.eventId, rival.eventId], [signed.eventId, competing.eventId])
  const variant = signExpense({ ...expense, payload: { ...expense.payload, quantity: '2', remainingObserved: '15' } })
  const mismatch = await send(operator, variant, 409)
  assert.equal(mismatch.code, 'idempotency_mismatch')
  assert.deepEqual(await send(operator, variant, 409), mismatch)
  assert.deepEqual((await db.query('SELECT id,original,original_hash FROM event_variants WHERE event_id=$1',
    [expense.eventId])).rows, [{ id: mismatch.conflictId, original: JSON.stringify(variant), original_hash: hashSecret(canonicalJson(variant)) }])
  assert.deepEqual(await send(operator, signed), receipt)
  assert.deepEqual((await rest('GET', '/sync/events/' + signed.eventId + '?original=sha256', 200, operator)).body,
    { ...receipt, originalSha256: hashSecret(canonicalJson(signed)).toString('hex') })
  const audits = await owner.query(`SELECT detail->>'measurementId' AS basis, count(*)::int AS n FROM security_audit
    WHERE action='material_consumed_conflict' GROUP BY 1`)
  assert.deepEqual(audits.rows, [{ basis: measurement.eventId, n: 2 }])
  const investigation = '/sync/investigations/' + ack.eventId
  await rest('GET', investigation, 403, master)
  await rest('GET', investigation, 404, foreign)
  const card = async () => (await rest('GET', investigation, 200, chief)).body
  const initial = await card()
  assert.equal(JSON.stringify(initial).includes('signedPermit'), false)
  assert.deepEqual(initial.documents.find(d => d.eventId === signed.eventId).variants.map(v => [v.id, v.quantity]), [[mismatch.conflictId, '2']])
  assert.deepEqual(initial.documents.map(d => d.eventId).sort(),
    [eventId, fact.eventId, ack.eventId, signed.eventId, competing.eventId].sort())
  const evidence = { measurementId: fact.eventId, drawId: eventId, physicalActionId, snapshot: initial.snapshot,
    checks: 'Сверены журнал, упаковка и подписанные варианты', qualityAndTraceability: releaseCase
      ? 'Подтверждена только учётная ошибка без влияния на качество и прослеживаемость' : 'Изоляция сохраняется до проверки',
    inclusion: process.env.T14_INCLUSION ?? 'physical_check_required' }
  const decision = { ...ack, type: 'conflict_reviewed', dependencies: [ack.eventId], eventId: randomUUID(),
    occurredAt: new Date().toISOString(), payload: { conflictId: signed.eventId, reservationId, evidence,
      reason: 'Расход поступил после контрольного взвешивания' } }
  await send(master, { ...decision, authorId: fact.authorId, deviceId: fact.deviceId }, 403)
  await send(foreign, { ...decision, authorId: await employee(foreign) }, 404)
  const change = fields => ({ ...decision, payload: { ...decision.payload, evidence: { ...evidence, ...fields } } })
  await send(chief, change({ checks: '  ' }), 400)
  for (const key of ['measurementId', 'drawId', 'physicalActionId']) await send(chief, change({ [key]: randomUUID() }), 409)
  await send(chief, { ...decision, payload: { ...decision.payload, conflictId: mismatch.conflictId } }, 409)
  const later = await send(operator, signExpense({ ...expense, eventId: competing.eventId,
    payload: variant.payload }), 409)
  await send(chief, decision, 409)
  const current = await card()
  assert.deepEqual(current.documents.find(d => d.eventId === competing.eventId).variants.map(v => v.id), [later.conflictId])
  evidence.snapshot = current.snapshot
  decision.occurredAt = new Date().toISOString()
  await owner.query('UPDATE reservations SET remaining=14 WHERE id=$1', [reservationId])
  await send(chief, decision, 409)
  await owner.query('UPDATE reservations SET remaining=15 WHERE id=$1', [reservationId])
  await owner.query(`CREATE TRIGGER fail_review BEFORE INSERT ON security_audit FOR EACH ROW
      WHEN (NEW.action='conflict_reviewed') EXECUTE FUNCTION fail_reconciliation()`)
  await send(chief, decision, 503)
  await owner.query('DROP TRIGGER fail_review ON security_audit')
  assert.equal((await db.query('SELECT FROM server_events WHERE event_id=$1', [decision.eventId])).rowCount, 0)
  const [review, retry] = await Promise.all([send(chief, decision), send(chief, decision)])
  assert.equal(review.processingStatus, 'applied')
  assert.deepEqual(retry, review)
  assert.deepEqual((await rest('GET', '/sync/events/' + decision.eventId, 200, chief)).body, review)
  const reviewed = await card()
  await send(chief, { ...decision, eventId: randomUUID(), occurredAt: new Date().toISOString(),
    payload: { ...decision.payload, conflictId: rival.eventId, evidence: { ...evidence, snapshot: reviewed.snapshot } } }, 409)
  assert.deepEqual(await send(chief, decision), review)
  assert.deepEqual(await send(operator, signed), receipt)
  assert.deepEqual(await send(operator, competing), rival)
  assert.deepEqual((await owner.query(`SELECT actor_id,detail->>'inclusion' AS inclusion FROM security_audit
    WHERE action='conflict_reviewed'`)).rows, [{ actor_id: decision.authorId, inclusion: evidence.inclusion }])
  assert.equal((await db.query('SELECT FROM physical_actions WHERE action_id=$1', [physicalActionId])).rowCount, 0)
  await stock('0', 3)
  assert.deepEqual((await db.query('SELECT reason FROM active_quality_holds WHERE position_id=$1 ORDER BY reason',
    [positionId])).rows, held)
  console.log('T14 HTTPS: chief investigation', evidence.inclusion, 'one review, both conflicts retained')
  assert.deepEqual(await send(master, measurement), applied)
  assert.deepEqual(await send(chief, ack), accepted)
  assert.equal((await db.query('SELECT FROM physical_actions WHERE action_id=$1', [physicalActionId])).rowCount, 0)
  assert.equal((await rest('POST', path, 409, headersWithKey(operator), late)).body.code, 'quality_restricted')
  await stock('0', 3)
  assert.deepEqual((await db.query('SELECT reason FROM active_quality_holds WHERE position_id=$1 ORDER BY reason',
    [positionId])).rows, held)
  console.log('T14 HTTPS: signed measurement, chief ACK, late signed conflicts, 17/15/0 kg, one debit')
  const originals = [measurement, ack, signed, competing, decision]
  const included = evidence.inclusion === 'included'
  const physicalAfter = included ? '16' : '15'
  const proposal = { reviewEventId: decision.eventId, conflictId: signed.eventId, reservationId,
    spec: { snapshot: reviewed.snapshot, ackId: ack.eventId, measurementId: fact.eventId, drawId: eventId,
      operationId: debit.operationId, positionId, inclusion: included ? 'included' : 'not_included', unit,
      physicalBefore: '17', measured: '16', difference: included ? '0' : '1', physicalAfter,
      reserveBefore: '15', reserveAfter: '14', consumedBefore: '3', quantity: '1', consumedAfter: '4' } }
  const adjustment = { ...decision, type: 'accounting_adjusted', eventId: randomUUID(), dependencies: [decision.eventId],
    physicalActionId, occurredAt: new Date().toISOString(), payload: { ...proposal, reason: 'Подтверждаю расчёт и привязку' } }
  const modify = spec => ({ ...adjustment, payload: { ...adjustment.payload, spec: { ...proposal.spec, ...spec } } })
  function release(basis) {
    return { ...ack, type: 'reserve_released', eventId: randomUUID(), dependencies: [adjustment.eventId],
      occurredAt: new Date().toISOString(), payload: { reservationId, reconciliationEventId: ack.eventId,
        conflictId: signed.eventId, snapshot: basis.snapshot, accountingOnly: true,
        sources: [...basis.documents.map(d => d.eventId), ...basis.confirmations],
        variants: basis.documents.flatMap(d => d.variants.map(v => v.id)),
        reason: 'Проверены все оригиналы и варианты, снимаю спор только со свободного количества' } }
  }
  await send(chief, release(reviewed), 409)
  if (evidence.inclusion === 'physical_check_required') {
    assert.equal(reviewed.proposal, null)
    await send(chief, adjustment, 409)
    await stock('0', 3)
  } else {
    assert.deepEqual(reviewed.proposal, proposal)
    await send(master, { ...adjustment, authorId: fact.authorId, deviceId: fact.deviceId }, 403)
    await send(foreign, { ...adjustment, authorId: await employee(foreign) }, 404)
    await send(chief, { ...adjustment, dependencies: [ack.eventId] }, 409)
    await send(chief, { ...adjustment, physicalActionId: randomUUID() }, 409)
    await send(chief, { ...adjustment, payload: { ...adjustment.payload, conflictId: rival.eventId } }, 409)
    for (const spec of [{ difference: '2' }, { quantity: '3' }, { reserveAfter: '0' }, { physicalAfter: '0' },
      { operationId: randomUUID() }, { snapshot: initial.snapshot }]) await send(chief, modify(spec), 409)
    await owner.query('UPDATE reservations SET remaining=14 WHERE id=$1', [reservationId])
    await send(chief, adjustment, 409)
    await owner.query('UPDATE reservations SET remaining=15 WHERE id=$1', [reservationId])
    await owner.query('UPDATE stock_positions SET physical_quantity=14 WHERE id=$1', [positionId])
    await send(chief, adjustment, 409)
    await owner.query('UPDATE stock_positions SET physical_quantity=17 WHERE id=$1', [positionId])
    await owner.query(`CREATE TRIGGER fail_adjust BEFORE INSERT ON security_audit FOR EACH ROW
      WHEN (NEW.action='accounting_adjusted') EXECUTE FUNCTION fail_reconciliation()`)
    await send(chief, adjustment, 503)
    await owner.query('DROP TRIGGER fail_adjust ON security_audit')
    await stock('0', 3)
    assert.equal((await db.query('SELECT FROM server_events WHERE event_id=$1', [adjustment.eventId])).rowCount, 0)
    if (process.env.T14_STALE) {
      await send(operator, signExpense({ ...expense, eventId: randomUUID() }))
      assert.equal((await card()).proposal, null)
      await send(chief, adjustment, 409)
      await stock('0', 4)
      console.log('T14 stale decision rejected after new signed evidence')
      return
    }
    const [, parallel] = await Promise.all([
      assert.rejects(send({ ...chief, 'x-test-drop': '1' }, adjustment), { code: 'ECONNRESET' }), send(chief, adjustment),
    ])
    const saved = (await rest('GET', '/sync/events/' + adjustment.eventId, 200, chief)).body
    assert.equal(saved.processingStatus, 'applied')
    assert.deepEqual(parallel, saved)
    assert.deepEqual(await Promise.all([send(chief, adjustment), send(chief, adjustment)]), [saved, saved])
    await send(chief, { ...adjustment, eventId: randomUUID() }, 409)
    await send(chief, { ...adjustment, eventId: randomUUID(), payload: { ...adjustment.payload, conflictId: rival.eventId } }, 409)
    const corrected = await card()
    const discharge = release(corrected)
    if (releaseCase) {
      await send(master, { ...discharge, authorId: fact.authorId, deviceId: fact.deviceId }, 403)
      await send(foreign, { ...discharge, authorId: await employee(foreign) }, 404)
      await send(chief, { ...discharge, dependencies: [decision.eventId] }, 409)
      for (const change of [{ conflictId: rival.eventId }, { snapshot: reviewed.snapshot }, { sources: [] }]) {
        await send(chief, { ...discharge, payload: { ...discharge.payload, ...change } }, 409)
      }
      const confirmPath = '/operations/' + debit.operationId + '/mixing-inputs/confirm-remaining'
      const observation = { consumptionEventId: eventId, versionId, handlingUnitId: debit.handlingUnitId,
        unit, actualRemaining: '13', remeasured: true, occurredAt: new Date().toISOString() }
      if (process.env.T14_NEW_FACT === 'confirmation') {
        const { rows: [prior] } = await db.query("SELECT original::jsonb->>'requestId' AS key FROM server_events WHERE event_id=$1",
          [corrected.confirmations[0]])
        const changed = await rest('POST', confirmPath, 409, { ...operator, 'Idempotency-Key': prior.key }, observation)
        assert.equal(changed.body.code, 'idempotency_mismatch')
        await send(chief, discharge, 409)
        assert.deepEqual((await card()).holds, held)
        console.log('T14 release rejected after confirmation variant')
        return
      }
      if (process.env.T14_NEW_FACT) {
        const added = signExpense({ ...expense, eventId: randomUUID() })
        assert.equal((await send(operator, added)).processingStatus, 'conflict')
        await send(chief, discharge, 409)
        await send(chief, release(await card()), 409)
        assert.deepEqual((await card()).holds, held)
        console.log('T14 release rejected after new evidence, even with refreshed snapshot')
        return
      }
      await send(chief, { ...discharge, occurredAt: decision.occurredAt }, 409)
      await send(chief, { ...discharge, payload: { ...discharge.payload, accountingOnly: false } }, 400)
      const expiry = (await owner.query('SELECT original_expires_at::text AS at FROM lots WHERE id=$1', [late.lotId])).rows[0].at
      await owner.query('UPDATE lots SET original_expires_at=now() WHERE id=$1', [late.lotId])
      await send(chief, discharge, 409)
      await owner.query('UPDATE lots SET original_expires_at=$2 WHERE id=$1', [late.lotId, expiry])
      await owner.query('UPDATE stock_positions SET physical_quantity=14 WHERE id=$1', [positionId])
      await send(chief, discharge, 409)
      await owner.query('UPDATE stock_positions SET physical_quantity=$2 WHERE id=$1', [positionId, physicalAfter])
      await owner.query('UPDATE reservations SET remaining=13 WHERE id=$1', [reservationId])
      await send(chief, discharge, 409)
      await owner.query('UPDATE reservations SET remaining=14 WHERE id=$1', [reservationId])
      await owner.query(`CREATE TRIGGER fail_release BEFORE INSERT ON security_audit FOR EACH ROW
        WHEN (NEW.action='reserve_released') EXECUTE FUNCTION fail_reconciliation()`)
      await send(chief, discharge, 503)
      await owner.query('DROP TRIGGER fail_release ON security_audit')
      assert.deepEqual(await card(), corrected)
      const [, released] = await Promise.all([
        assert.rejects(send({ ...chief, 'x-test-drop': '1' }, discharge), { code: 'ECONNRESET' }), send(chief, discharge),
      ])
      assert.equal(released.processingStatus, 'applied')
      assert.deepEqual((await rest('GET', '/sync/events/' + discharge.eventId, 200, chief)).body, released)
      await send(chief, release(await card()), 409)
      assert.deepEqual(await send(operator, signed), receipt)
      const free = (await rest('GET', '/inventory?locationId=' + location, 200, chief)).body.find(r => r.positionId === positionId)
      assert.deepEqual([free.physicalQuantity, free.reservedQuantity, free.availableQuantity], [physicalAfter, '14', included ? '2' : '1'])
      assert.deepEqual((await card()).restrictions, corrected.restrictions.filter(id => id !== fact.eventId))
      assert.deepEqual((await owner.query("SELECT actor_id FROM security_audit WHERE action='reserve_released'")).rows,
        [{ actor_id: decision.authorId }])
      if (included) {
        const fresh = await rest('POST', confirmPath, 201, headersWithKey(operator), observation)
        const reopened = await card()
        assert.ok(reopened.confirmations.includes(fresh.body.eventId))
        assert.deepEqual(reopened.holds, held)
      }
      originals.push(discharge)
      console.log('T14 reserve_released', free.availableQuantity, 'kg, active reserve 14')
    } else await send(chief, discharge, 409)
    if (!releaseCase || included) {
      const changed = await send(chief, modify({ difference: '2' }), 409)
      assert.equal(changed.code, 'idempotency_mismatch')
      assert.deepEqual(await send(chief, modify({ difference: '2' }), 409), changed)
      assert.deepEqual(await send(chief, adjustment), saved)
      assert.deepEqual((await card()).holds, held)
    }
    const delayed = signExpense({ ...expense, eventId: randomUUID(),
      physicalActionId: releaseCase && !included ? randomUUID() : physicalActionId })
    const retained = await send(operator, delayed)
    assert.deepEqual([retained.processingStatus, retained.conflictId], ['conflict', delayed.eventId])
    assert.deepEqual(await send(operator, delayed), retained)
    originals.push(adjustment, delayed)
    const posted = await card()
    assert.equal(posted.proposal, null)
    await send(chief, release(posted), 409)
    if (releaseCase) {
      assert.equal((await send(chief, discharge)).processingStatus, 'applied')
      assert.equal((await owner.query(`SELECT detail->>'priorReleaseId' AS prior FROM security_audit
        WHERE action='material_consumed_conflict' AND detail->>'eventId'=$1`, [delayed.eventId])).rows[0].prior, discharge.eventId)
    }
    assert.equal(posted.documents.find(d => d.eventId === delayed.eventId).status, 'conflict')
    await send(chief, { ...adjustment, eventId: randomUUID(), payload: { ...adjustment.payload, conflictId: delayed.eventId } }, 409)
    assert.deepEqual(await send(operator, signed), receipt)
    assert.deepEqual(await send(operator, competing), rival)
    const row = (await rest('GET', '/inventory?locationId=' + location, 200, chief)).body.find(r => r.positionId === positionId)
    assert.deepEqual([row.physicalQuantity, row.reservedQuantity, row.availableQuantity], [physicalAfter, '14', '0'])
    assert.deepEqual((await db.query(`SELECT action_id,late_event_id,quantity::text,reservation_id FROM stock_movements
      WHERE kind='accounting_adjusted'`)).rows, [{ action_id: physicalActionId, late_event_id: signed.eventId,
      quantity: included ? '-1' : '-2', reservation_id: reservationId }])
    const mix = await remainingCoverage(db, permit.organizationId, debit.operationId, versionId)
    assert.equal(mix.chargedMg, '4000000')
    assert.deepEqual(mix.drawEvents, [eventId, adjustment.eventId].sort())
    assert.deepEqual((await owner.query(`SELECT actor_id,detail->'spec' AS spec FROM security_audit
      WHERE action='accounting_adjusted'`)).rows, [{ actor_id: decision.authorId, spec: proposal.spec }])
    assert.deepEqual((await db.query('SELECT reason FROM active_quality_holds WHERE position_id=$1 ORDER BY reason',
      [positionId])).rows, held)
    console.log('T14 accounting_adjusted', evidence.inclusion, physicalAfter, 'kg, reserve 14, mix 4, free 0')
  }
  for (const event of originals) {
    const { rows } = await db.query('SELECT original,original_hash,author_id,device_id FROM server_events WHERE event_id=$1',
      [event.eventId])
    assert.deepEqual(rows, [{ original: JSON.stringify(event), original_hash: hashSecret(canonicalJson(event)),
      author_id: event.authorId, device_id: event.deviceId ?? null }])
  }
  const altered = change({ inclusion: evidence.inclusion === 'included' ? 'not_included' : 'included' })
  const rejected = await send(chief, altered, 409)
  assert.equal(rejected.code, 'idempotency_mismatch')
  assert.deepEqual(await send(chief, altered, 409), rejected)
  if (!reviewed.proposal) {
    await send(chief, adjustment, 409)
    assert.equal((await db.query("SELECT FROM stock_movements WHERE kind='accounting_adjusted'")).rowCount, 0)
  }
}

async function clientRoute(debit, master, signers, chief, operator, org, password, location, assignQuality, publishNext) {
  const inbox = async headers => (await rest('GET', '/sync/reconciliations', 200, headers)).body
  for (const access of [operator, master]) {
    const { records } = await inbox(access)
    assert.equal(records.length, 1)
    assert.equal(records[0].draw, debit.eventId)
    assert.equal(records[0].reservationId, debit.reservationId)
  }
  const delivery = clients === 'android'
    ? await androidRoute(org, password, chief, debit, (await inbox(operator)).records[0], publishNext)
    : await checkReconciliation(debit, master, signers, chief, location, operator)
  const variant = delivery?.variant
  if (clients !== 'android') await publishNext()
  await rest('GET', '/sync/reconciliations', 403, { cookie: chief.cookie })
  const list = await inbox(chief)
  assert.equal(list.records.length, 1)
  assert.equal(list.records[0].draw, debit.eventId)
  assert.equal(JSON.stringify(list).includes('signedPermit'), false)
  const { chiefRoute } = await import('./t14-web.mjs')
  const inclusion = process.env.T14_INCLUSION || 'included'
  const expected = await chiefRoute(origin, org, password, inclusion, variant)
  if (clients === 'android') {
    const { ack } = (await inbox(chief)).records[0]
    const card = async () => (await rest('GET', '/sync/investigations/' + ack, 200, chief)).body
    const posted = await card()
    await delivery.retry()
    assert.deepEqual(await card(), posted)
  }
  const { rows } = await db.query(`SELECT e.original,e.original_hash,p.status FROM server_events e JOIN event_processing p USING(event_id)
    WHERE e.org_id=$1 AND e.kind='material_consumed' AND e.dependency_id=$2`, [org, debit.eventId])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'conflict')
  assert.deepEqual(rows[0].original_hash, hashSecret(canonicalJson(JSON.parse(rows[0].original))))
  const { rows: [balance] } = await db.query(`SELECT r.quantity-r.remaining AS used FROM reservations r WHERE id=$1`, [debit.reservationId])
  const stock = (await rest('GET', '/inventory?lotId=' + debit.lotId, 200, chief)).body.find(r => r.positionId === debit.positionId)
  assert.deepEqual([stock.physicalQuantity, stock.reservedQuantity, balance.used, stock.availableQuantity].map(Number), expected)
  assert.equal((await owner.query("SELECT FROM security_audit WHERE org_id=$1 AND action='material_consumed_conflict'", [org])).rowCount, 1)
  const repeat = variant && inclusion === 'included' && process.env.T14_REPEAT === '1'
  if (repeat) {
    await repeatDispute(delivery, (await inbox(chief)).records[0].ack, chief, operator, master, org, password, assignQuality)
  }
  if (variant && inclusion !== 'physical_check_required') {
    await variant('3')
    const after = await rest('GET', '/inventory?lotId=' + debit.lotId, 200, chief)
    assert.equal(after.body.find(r => r.positionId === debit.positionId).availableQuantity, '0')
    assert.equal((await db.query("SELECT FROM stock_movements WHERE kind='accounting_adjusted'")).rowCount, 1)
    console.log('T14 new variant after release → blocked, one adjustment')
  }
  if (repeat) {
    const { contradiction } = delivery
    await rest('PATCH', '/employees/' + contradiction.authorId, 200, headersWithKey(chief), { blocked: true })
    await rest('POST', '/sync/events', 401, operator, contradiction)
    assert.equal((await db.query('SELECT author_id FROM server_events WHERE event_id=$1',
      [contradiction.eventId])).rows[0].author_id, contradiction.authorId)
  }
  console.log('T14', clients, '→ Chromium', inclusion, expected)
}

async function repeatDispute({ contradiction, uncertain }, ack, chief, operator, master, org, password, assignQuality) {
  const card = async () => (await rest('GET', '/sync/investigations/' + ack, 200, chief)).body
  const send = async (headers, body, status = 200) => (await rest('POST', '/sync/events', status, headers, body)).body
  const before = await card()
  assert.deepEqual(before.holds, [])
  const release = before.documents.find(d => d.type === 'reserve_released')
  const original = before.documents.find(d => d.type === 'conflict_reviewed')
  assert.notEqual(contradiction.physicalActionId, original.payload.evidence.physicalActionId)
  assert.equal(contradiction.physicalActionId.toLowerCase(), original.payload.evidence.physicalActionId)
  await send(master, contradiction, 403)
  await send(operator, { ...contradiction, occurredAt: new Date().toISOString() }, 403)
  assert.deepEqual(await card(), before)
  const [, receipt] = await Promise.all([
    assert.rejects(send({ ...operator, 'x-test-drop': '1' }, contradiction), { code: 'ECONNRESET' }),
    send(operator, contradiction),
  ])
  assert.deepEqual([receipt.processingStatus, receipt.conflictId], ['conflict', contradiction.eventId])
  assert.deepEqual((await rest('GET', '/sync/events/' + contradiction.eventId, 200, operator)).body, receipt)
  assert.deepEqual(await send(operator, contradiction), receipt)
  const reopened = await card()
  assert.deepEqual(reopened.repeatConflicts, [contradiction.eventId])
  assert.equal(reopened.priorReleaseId, release.eventId)
  await assignQuality()
  const { positionId, lotId } = contradiction.payload
  await owner.query("INSERT INTO quality_holds (org_id,position_id,reason) VALUES ($1,$2,'isolation')", [org, positionId])
  await owner.query('UPDATE lots SET original_expires_at=now() WHERE id=$1', [lotId])
  const adjustment = before.documents.find(d => d.type === 'accounting_adjusted')
  async function restricted(current) {
    const rejected = await send(chief, {
      envelopeVersion: 1, type: release.type, eventId: randomUUID(), dependencies: [adjustment.eventId],
      versionId: current.version, startAuthorizationId: current.start, files: [], authorId: release.authorId,
      occurredAt: new Date().toISOString(), payload: { ...release.payload, snapshot: current.snapshot,
        sources: [...current.documents.map(d => d.eventId), ...current.confirmations],
        variants: current.documents.flatMap(d => d.variants.map(v => v.id)) },
    }, 409)
    assert.equal(rejected.code, 'version_stale')
    assert.deepEqual(await card(), current)
    assert.deepEqual(current.holds.map(h => h.reason), ['incoming_pending', 'isolation', 'reserve_dispute'])
    assert.deepEqual(current.movements, before.movements)
    const inventory = (await rest('GET', '/inventory?lotId=' + lotId, 200, chief)).body
    const row = inventory.find(r => r.positionId === positionId)
    assert.deepEqual([row.physicalQuantity, row.reservedQuantity, row.availableQuantity, row.qualityReason],
      ['16', '14', '0', 'expired'])
  }
  await restricted(await card())
  const { repeatReview } = await import('./t14-web.mjs')
  const decision = await repeatReview(origin, org, password, contradiction.eventId, async () => {
    const saved = await send(operator, uncertain)
    assert.equal(saved.reasonCode, 'invalid_offline_proof')
    assert.deepEqual(await send(operator, uncertain), saved)
    const current = await card()
    for (const inclusion of ['included', 'not_included']) {
      const evidence = { ...original.payload.evidence, physicalActionId: contradiction.physicalActionId,
        snapshot: current.snapshot, inclusion }
      await send(chief, { envelopeVersion: 1, type: original.type, eventId: randomUUID(), dependencies: [ack],
        versionId: current.version, startAuthorizationId: current.start, files: [], authorId: original.authorId,
        occurredAt: new Date().toISOString(), payload: { ...original.payload, conflictId: contradiction.eventId, evidence } }, 409)
    }
  })
  assert.equal(decision.payload.evidence.physicalActionId, contradiction.physicalActionId)
  assert.deepEqual(await send(operator, contradiction), receipt)
  const saved = await send(chief, decision)
  assert.equal(saved.processingStatus, 'applied')
  assert.deepEqual((await rest('GET', '/sync/events/' + decision.eventId, 200, chief)).body, saved)
  const after = await card()
  assert.deepEqual(after.documents.filter(d => before.documents.some(old => old.eventId === d.eventId)), before.documents)
  await send(chief, { ...decision, eventId: randomUUID(), occurredAt: new Date().toISOString(),
    payload: { ...decision.payload, evidence: { ...decision.payload.evidence, snapshot: after.snapshot } } }, 409)
  assert.deepEqual(after.repeatConflicts, [uncertain.eventId])
  assert.deepEqual(after.movements, before.movements)
  assert.deepEqual([after.physical, after.reserved, after.proposal], ['16', '14', null])
  await restricted(after)
  for (const event of [contradiction, uncertain]) {
    const result = await db.query('SELECT original,original_hash,author_id FROM server_events WHERE event_id=$1', [event.eventId])
    assert.deepEqual(result.rows, [{ original: JSON.stringify(event), original_hash: hashSecret(canonicalJson(event)), author_id: event.authorId }])
  }
  const audit = await owner.query(`SELECT action,detail->>'priorReleaseId' AS prior FROM security_audit
    WHERE org_id=$1 AND action IN ('material_consumed_conflict','conflict_reviewed')
      AND detail->>'eventId' IN ($2,$3) ORDER BY action`, [org, contradiction.eventId, decision.eventId])
  assert.deepEqual(audit.rows, ['conflict_reviewed','material_consumed_conflict'].map(action => ({ action, prior: release.eventId })))
  console.log('T14 repeat: signed mixed-case UUID contradiction, uncertain time, chief physical check, unchanged ledger')
}

async function androidRoute(org, password, chief, debit, source, publishNext) {
  const { promisify } = await import('node:util')
  const { execFile } = await import('node:child_process')
  const device = randomUUID()
  const fixture = { origin: 'https://10.0.2.2:38473', org, password, device, author: debit.authorId,
    operationId: debit.operationId, versionId: debit.versionId, startId: debit.startAuthorizationId,
    option: source.stage + ' · ' + source.packageCode + ' · партия ' + source.lotNumber }
  async function instrument(phase) {
    const { stdout } = await promisify(execFile)('adb', ['shell', 'am', 'instrument', '-w', '-e', 'class',
      'ru.productionmf.v2.ServerFlowTest#signedReserveFlow', '-e', 'phase', phase,
      '-e', 'mfReserve', Buffer.from(JSON.stringify(fixture)).toString('base64'),
      'ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner'])
    assert.match(stdout, /OK \(1 test\)/)
    console.log('T14 instrumentation', phase)
    if (phase === 'retry') {
      const { stdout: checksum } = await promisify(execFile)('adb', ['shell', 'run-as', 'ru.productionmf.v2', 'cat', 'files/reserve.sha256'])
      const result = await db.query("SELECT original FROM server_events WHERE org_id=$1 AND device_id=$2 AND kind='material_consumed'", [org, device])
      assert.equal(hashSecret(result.rows[0].original).toString('hex'), checksum.trim())
    }
    if (phase === 'register') await rest('POST', '/devices/' + device + '/decision', 200, headersWithKey(chief),
      { status: 'approved', reason: 'Synthetic T14' })
    if (phase === 'lost' || phase === 'retry') assert.equal((await db.query(
      "SELECT FROM server_events WHERE org_id=$1 AND device_id=$2 AND kind='material_consumed'", [org, device])).rowCount, 1)
  }
  for (const phase of ['register', 'capture', 'master', 'lost']) await instrument(phase)
  assert.equal(expenseReplies.length, 1)
  const [lost] = expenseReplies
  assert.deepEqual([lost.processingStatus, lost.conflictId], ['conflict', lost.eventId])
  await publishNext()
  return { async retry() {
    await instrument('retry')
    assert.deepEqual(expenseReplies, [lost, lost])
    await rest('PATCH', '/employees/' + debit.authorId, 200, headersWithKey(chief), { role: 'supervisor' })
    await instrument('role')
    await rest('POST', '/devices/' + device + '/decision', 200, headersWithKey(chief),
      { status: 'revoked', reason: 'Synthetic T14' })
    await instrument('revoked')
    const challenge = await rest('POST', '/devices/' + device + '/challenge', 403, {}, {})
    assert.equal(challenge.body.code, 'device_not_approved')
    assert.deepEqual(expenseReplies, [lost, lost])
  } }
}
