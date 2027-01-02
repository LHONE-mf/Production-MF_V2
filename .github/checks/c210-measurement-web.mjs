import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { checkInitialOrder, checkRecipeEditors, checkSuspensionChoice, createReuseDraft, office } from './c210-recipe-editors.mjs'

const fixture = JSON.parse(readFileSync(process.argv[2], 'utf8'))
assert.equal(process.env.APP_ENV, 'test')
assert.match(fixture.origin, /^https:\/\/10\.0\.2\.2:\d+$/)
const browser = await chromium.launch({
  executablePath: process.argv[3],
  env: { HOME: process.env.HOME, PATH: process.env.PATH },
  args: ['--host-resolver-rules=MAP 10.0.2.2 127.0.0.1', '--no-proxy-server'],
})
async function loseReceipt(page, endpoint) {
  // Chromium performs the real TLS request. Lose only delivery of its first response to the app.
  await page.evaluate(url => {
    const send = window.fetch
    window.fetch = async (...args) => {
      const response = await send(...args)
      if (response.url !== url) return response
      window.fetch = send
      await response.arrayBuffer()
      throw new TypeError('Lost receipt')
    }
  }, endpoint)
  const attempts = []
  page.on('request', request => {
    if (request.url() === endpoint && request.method() !== 'GET') attempts.push([request.headers()['idempotency-key'], request.postData()])
  })
  return attempts
}

async function checkOutput(page, receipt, available) {
  // Independent read only. The close and disposition both go through the UI.
  const stock = await page.evaluate(async lot => (await fetch('/api/v1/inventory?lotId=' + lot)).json(), receipt.outputLotId)
  assert.equal(stock.length, 1)
  const [row] = stock
  assert.equal(row.lotId, receipt.outputLotId)
  assert.deepEqual([row.unit, row.availableQuantity, row.positionId], ['kg', available, receipt.positionId])
  assert.deepEqual([row.physicalQuantity, row.reservedQuantity, row.handlingUnitId], ['1', '0', receipt.handlingUnitId])
  return row
}

async function checkQuality(endpoint, receipt, viscosityId, conclusion) {
  const { page, button } = await openOrders('queue-qa')
  await page.getByText('Партия web-1', { exact: false }).waitFor()
  await page.getByText('QC-17 · max 1.3000 Па·с', { exact: false }).waitFor()
  await page.getByText('Факт 1.2500 Па·с', { exact: false }).waitFor()
  await page.getByText('Автор ' + fixture.first, { exact: false }).waitFor()
  await checkOutput(page, receipt, '0')
  await page.evaluate(() => {
    const channel = new BroadcastChannel('mf-session-changed')
    channel.postMessage(null)
    channel.close()
  })
  await page.getByText('Обновите список для проверки полномочий.').waitFor()
  assert.equal(await page.getByLabel('Заключение').count(), 0)
  const refreshed = page.waitForResponse(fixture.origin + '/api/v1/production-quality')
  await button('Обновить выходы').click()
  const { outputs } = await (await refreshed).json()
  assert.equal(outputs.length, 1)
  const [{ source, operationId, positionId, checks, holds }] = outputs
  assert.deepEqual(source, { versionId: receipt.versionId, closeEventId: receipt.eventId,
    resultEventId: receipt.resultEventId, outputLotId: receipt.outputLotId, handlingUnitId: receipt.handlingUnitId })
  assert.deepEqual([operationId, positionId, holds], [fixture.criticalOperation, receipt.positionId, ['production_pending']])
  assert.deepEqual(checks.map(row => [row.measurementId, row.authorId, row.value]), [[viscosityId, fixture.first, '1.2500']])
  const attempts = await loseReceipt(page, endpoint)
  assert.equal(await page.getByLabel('Заключение').inputValue(), '')
  await page.getByLabel('Заключение').selectOption(conclusion)
  await page.getByLabel('Основание решения').fill(conclusion === 'positive' ? 'QC-17 выполнен' : 'Учебное отклонение всего выпуска')
  page.once('dialog', dialog => dialog.dismiss())
  await button('Проверить решение').click()
  assert.equal(attempts.length, 0)
  page.once('dialog', dialog => dialog.accept())
  const first = page.waitForResponse(endpoint)
  await button('Проверить решение').click()
  await page.getByText('Нет квитанции ОТК.', { exact: false }).waitFor()
  assert.equal((await first).status(), 201)
  const ack = await (await first).json()
  assert.equal(ack.resultEventId, receipt.resultEventId)
  assert.deepEqual([ack.conclusion, ack.quantity, ack.unit, ack.positionId], [conclusion, '1', 'kg', receipt.positionId])
  assert.equal(await page.getByText('Решение подтверждено сервером', { exact: false }).count(), 0)
  await page.reload()
  await button('Производственный контроль').click()
  const replay = page.waitForResponse(endpoint)
  await button('Повторить исходное решение').click()
  assert.deepEqual(await (await replay).json(), ack)
  await page.getByText('Решение подтверждено сервером · ' + ack.eventId).waitFor()
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[0], attempts[1])
  const row = await checkOutput(page, receipt, conclusion === 'positive' ? '1' : '0')
  if (conclusion === 'negative') assert.deepEqual([row.qualityState, row.qualityReason], ['restricted', 'production_negative'])
  return page
}

async function checkDisposition(conclusion) {
  const { endpoint, receipt, viscosityId, draftId } = JSON.parse(readFileSync(process.argv[5], 'utf8'))
  const qa = await checkQuality(endpoint, receipt, viscosityId, conclusion)
  const { page, button } = await openOrders()
  const root = '/production-orders'
  const path = root + '/drafts/' + draftId
  const inspect = await office(qa)
  await assert.rejects(inspect(path), /403 /)
  if (conclusion === 'positive') {
    const reuse = await checkSuspensionChoice(page, receipt, draftId)
    await checkOutput(qa, receipt, '1')
    writeFileSync(process.argv[6], JSON.stringify(reuse))
    return
  }

  const other = JSON.parse(readFileSync(process.argv[7], 'utf8'))
  const foreign = await signIn(other.login, { organizationId: other.organizationId, password: other.chiefPassword })
  await foreign.button('ПЗ').click()
  const outside = await office(foreign.page)
  assert.deepEqual(await outside('/inventory?lotId=' + receipt.outputLotId), [])
  const api = await office(page)
  await assert.rejects(api('/production-quality'), /403 /)
  await button('Личные черновики ПЗ').click()
  await button('Повторное использование').click()
  const blocked = 'Нет достаточного свободного выпуска с допуском. Проверьте остаток и ограничения ОТК'
  await button('Проверить полноту').click()
  await page.getByText(blocked, { exact: false }).waitFor()
  assert.equal(await page.getByRole('button', { name: /Выбрать .*web-pack/ }).count(), 0)

  // Replay the actual selection cached in the eligible sibling, against the same pending draft and lot IDs.
  const cached = JSON.parse(readFileSync(process.argv[6], 'utf8'))
  assert.deepEqual([cached.draftId, cached.positionId], [draftId, receipt.positionId])
  const { spec, revision } = await api(path)
  spec.orderPlan.route.selections = cached.selections
  const saved = await api(path, { baseRevision: revision, spec }, 'PUT')
  const orderId = randomUUID()
  const order = await api(root, { draftId, draftRevision: saved.revision, orderId, mixingStage: 'Замес' })
  assert.deepEqual(order.versions[0].snapshot.plan.route.selections, cached.selections)
  const tech = await office((await openOrders('queue-tech')).page)
  await assert.rejects(tech(root + '/' + orderId + '/decision', { baseVersionId: order.currentVersionId, action: 'approve' }),
    error => error.message.includes('409 ') && error.message.includes(blocked))
  assert.equal((await api(root + '/' + orderId)).status, 'submitted')
  await checkOutput(qa, receipt, '0')
  writeFileSync(process.argv[8], JSON.stringify({ spec, orderId, baseVersionId: order.currentVersionId }))
  console.log('T15 negative: restricted, foreign lot hidden, no choice, cached selection refused at approval 409')
}

async function recheckOutput() {
  const { receipt } = JSON.parse(readFileSync(process.argv[5], 'utf8'))
  const { spec, orderId, baseVersionId } = JSON.parse(readFileSync(process.argv[6], 'utf8'))
  const { page: qa } = await openOrders('queue-qa')
  const inspect = await office(qa)
  const tech = await office((await openOrders('queue-tech')).page)
  const { page } = await openOrders()
  const chief = await office(page)
  const path = '/production-quality/rechecks'
  const { outputs } = await inspect(path)
  assert.equal(outputs.length, 1)
  const [{ decisionId, positionId, packageCode, history }] = outputs
  assert.deepEqual([positionId, packageCode, history.length, history[0].body.conclusion],
    [receipt.positionId, 'web-pack', 1, 'negative'])
  let previousId = decisionId
  async function record(actor, action, fields = {}) {
    const ack = await actor(path, { decisionId, previousId, scope: 'full', action, reason: 'Сплошной QC-17', ...fields })
    assert.deepEqual([ack.previousId, ack.positionId], [previousId, positionId])
    previousId = ack.eventId
  }
  const draftId = randomUUID()
  const title = 'После повторного ОТК'
  delete spec.orderPlan.route.selections
  await chief('/production-orders/drafts/' + draftId, { baseRevision: 0, spec: { ...spec, title } }, 'PUT')
  const validate = () => chief('/production-orders/validate', { draftId, draftRevision: 1, mixingStage: 'Замес' })
  async function unavailable() {
    assert.equal((await checkOutput(qa, receipt, '0')).qualityReason, 'production_negative')
    assert.equal((await validate()).suspensionProposal, undefined)
    await assert.rejects(tech('/production-orders/' + orderId + '/decision', { baseVersionId, action: 'approve' }),
      /409 .*Нет достаточного свободного выпуска/)
  }
  for (const value of ['1.3500', '1.3000']) {
    await record(inspect, 'prepare')
    await record(chief, 'approve')
    await record(inspect, 'measure', { value, occurredAt: new Date().toISOString() })
    await unavailable()
    if (value === '1.3500') {
      await record(inspect, 'decide', { conclusion: 'negative' })
      await unavailable()
    }
  }
  await record(chief, 'decide', { conclusion: 'positive' })
  assert.equal((await checkOutput(qa, receipt, '1')).qualityState, 'eligible')
  assert.deepEqual((await validate()).suspensionProposal.choices.map(c => [c.positionId, c.packageCode]),
    [[positionId, packageCode]])
  const reuse = await checkSuspensionChoice((await openOrders()).page, receipt, draftId, title)
  writeFileSync(process.argv[7], JSON.stringify(reuse))
  console.log('T15 QC-17: repeated rejection, passing measurement still blocked, explicit decision → web-pack')
}

async function approveReuse() {
  const cached = JSON.parse(readFileSync(process.argv[5], 'utf8'))
  const other = JSON.parse(readFileSync(process.argv[6], 'utf8'))
  const foreign = await signIn(other.login, { organizationId: other.organizationId, password: other.chiefPassword })
  await foreign.button('ПЗ').click()
  const outside = await office(foreign.page)
  const api = await office((await openOrders()).page)
  const tech = await office((await openOrders('queue-tech')).page)
  const root = '/production-orders'
  const { spec, revision } = await api(root + '/drafts/' + cached.draftId)
  spec.orderPlan.route.selections = cached.selections
  async function issue(draftId, baseRevision) {
    const saved = await api(root + '/drafts/' + draftId, { baseRevision, spec }, 'PUT')
    const orderId = randomUUID()
    const path = root + '/' + orderId
    const stage = 'Замес'
    const order = await api(root, { draftId, draftRevision: saved.revision, orderId, mixingStage: stage })
    const baseVersionId = order.currentVersionId
    const approved = await tech(path + '/decision', { baseVersionId, action: 'approve' })
    assert.deepEqual([approved.status, approved.approvedVersionId, approved.versions[0].snapshot.plan.route.selections],
      ['approved', baseVersionId, cached.selections])
    const operationId = randomUUID()
    await api(path + '/route', { baseVersionId, selectedInputs: [],
      operations: [{ operationId, stage, workshopId: fixture.source, predecessorIds: [] }] }, 'PUT')
    await api(path + '/operations/' + operationId + '/issue', { baseVersionId }, 'PUT')
    await api('/operations/' + operationId + '/assignment', { employeeId: fixture.first, reason: 'Учебный замес Б' })
    return { operationId, orderId, versionId: baseVersionId }
  }
  const target = await issue(cached.draftId, revision)
  const competing = await issue(randomUUID(), 0)
  await assert.rejects(outside(root + '/' + target.orderId), /404 /)
  const start = '/operations/' + target.operationId + '/critical-start'
  const body = { versionId: target.versionId, requestedQuantity: '1', unit: 'kg' }
  for (const actor of [tech, outside]) await assert.rejects(actor(start, body), /403 /)
  writeFileSync(process.argv[7], JSON.stringify({ target, competing }))
}

async function signIn(login, { organizationId, password } = fixture) {
  const page = await browser.newPage()
  const button = name => page.getByRole('button', { name, exact: true })
  await page.goto(fixture.origin)
  await page.locator('[name=organizationId]').fill(organizationId)
  await page.locator('[name=login]').fill(login)
  await page.locator('[name=password]').fill(password)
  await button('Войти').click()
  return { page, button }
}

async function approveDevice(deviceId, other) {
  const path = '/devices/' + deviceId + '/decision'
  const decision = { status: 'approved', reason: 'Synthetic operator queue' }
  const qa = await openOrders('queue-qa')
  const foreign = await signIn(other.login, { organizationId: other.organizationId, password: other.chiefPassword })
  await foreign.button('Устройства').click()
  for (const { page } of [qa, foreign]) {
    const api = await office(page)
    await assert.rejects(api(path, decision), error => error.message.includes(path + ' 403 '))
    await page.close()
  }

  const { page, button } = await signIn('queue-chief')
  await button('Устройства').click()
  const row = page.getByRole('listitem').filter({ has: page.getByText(deviceId, { exact: true }) })
  await row.getByText('Ожидает одобрения', { exact: true }).waitFor()
  await row.getByRole('button', { name: 'Одобрить', exact: true }).click()
  await row.getByLabel('Причина').fill(decision.reason)
  const response = page.waitForResponse(fixture.origin + '/api/v1' + path)
  await row.getByRole('button', { name: 'Подтвердить одобрение' }).click()
  const result = await response
  assert.equal(result.request().method(), 'POST')
  assert.deepEqual(result.request().postDataJSON(), decision)
  assert.equal(result.status(), 200)
  assert.deepEqual(await result.json(), { deviceId, status: 'approved', approvalEpoch: 1 })
  await page.getByText('Устройство одобрено', { exact: true }).waitFor()
  await row.getByText('Одобрено', { exact: true }).waitFor()
  writeFileSync(process.argv[7], result.request().headers()['idempotency-key'])
}

async function openOrders(login = 'queue-chief') {
  const { page, button } = await signIn(login)
  await button(login === 'queue-qa' ? 'Производственный контроль' : 'ПЗ').click()
  return { page, button }
}

async function checkShortfall(dispatch, phase) {
  const { orderId, number, versionId, operationId, itemId } = dispatch
  const { page, button } = await openOrders()
  const pending = page.waitForResponse(fixture.origin + '/api/v1/production-orders/' + orderId + '/raw-material-shortfall')
  await button('ПЗ-' + number + ' · Проверка').click()
  const response = await pending
  assert.equal(response.status(), 200)
  const { materials, ...context } = await response.json()
  assert.deepEqual(context, { orderId, versionId, operationId, workshopId: fixture.source })
  assert.equal(materials.length, 6)
  // Dispatch alone gives no credit. Receipt changes the shortfall, never the approved demand.
  const [creditedQuantity, shortfallQuantity] = phase === 'sent' ? ['0', '103'] : ['53', '50']
  assert.deepEqual(materials.filter(row => row.itemId === itemId),
    [{ itemId, unit: 'г', quantity: '103', creditedQuantity, shortfallQuantity }])
  const panel = page.getByRole('region', { name: 'Исходная потребность' })
  const row = panel.getByRole('listitem').filter({ hasText: 'Сырьё 3 · 103 г' })
  await row.getByText('Зачтено: ' + creditedQuantity + ' г · Предварительный дефицит: ' + shortfallQuantity + ' г',
    { exact: true }).waitFor()
  console.log('Chromium HTTPS R3-60', phase, 'demand 103 g, credit', creditedQuantity, 'g, shortfall', shortfallQuantity, 'g')
}

async function checkJournal() {
  const { page, button } = await openOrders()
  await button('ПЗ-3 · Учебное ПЗ').click()
  const response = page.waitForResponse(fixture.origin + '/api/v1/operations/' + fixture.criticalOperation + '/measurements')
  await button('Показать измерения').click()
  assert.equal((await response).status(), 200)
  const panel = page.getByRole('region', { name: 'Промежуточные измерения' })
  await panel.getByText('Операция не закрыта', { exact: true }).waitFor()
  const row = panel.getByRole('listitem').filter({ hasText: 'Проба — 0.0100 test' })
  await row.getByText('Автор ' + fixture.first).waitFor()
  assert.equal(await row.locator('strong').innerText(), 'Проба — 0.0100 test')
  console.log('Chromium HTTPS: chief sees Android 0.0100 test and the assigned author on the same open operation')
  await row.getByText('Без привязки к показателю', { exact: true }).waitFor()
  const endpoint = (await response).url()
  const refresh = () => button('Обновить измерения').click()
  async function showResponse(json) {
    await page.route(endpoint, route => route.fulfill({ json }), { times: 1 })
    await refresh()
  }
  const data = await (await response).json()
  if (process.argv[4] === 'close') {
    const handoff = JSON.parse(readFileSync(process.argv[6], 'utf8'))
    assert.equal(data.versionId, fixture.initialVersion)
    assert.deepEqual([handoff.operationId, handoff.versionId, handoff.authorId, handoff.snapshot],
      [fixture.criticalOperation, data.versionId, fixture.first, handoff.payload.snapshot])
    assert.equal(data.latestSubmission.stale, false)
    assert.equal(handoff.readings.length, 5)
    assert.equal(handoff.latestDrawIds.length, 2)
    assert.deepEqual(data.submissionReview, { eventId: handoff.eventId, currentReadings: handoff.readings,
      matchesSubmittedReadings: true, matchesSubmittedDraws: true })
    assert.deepEqual(data.consumptionReview.latestDraws, handoff.latestDrawIds.map(consumptionEventId =>
      ({ consumptionEventId, remainingConfirmed: true })))
    await panel.getByText('До допуска ОТК остаток недоступен.').waitFor()
    await panel.getByText('Версия ПЗ ' + data.versionId).waitFor()
    await panel.getByText('Масса минус закладки ' + data.balance.differenceMg + ' мг').waitFor()
    await panel.getByLabel('Место прихода').selectOption({ label: 'Android mix' })
    await panel.getByLabel('Номер партии').fill('web-1')
    await panel.getByLabel('Код упаковки').fill('web-pack')
    await panel.getByLabel('Вид упаковки').fill('Бак')
    const reviewed = page.waitForResponse(endpoint.replace(/measurements$/, 'close-review'))
    await refresh()
    assert.equal((await reviewed).status(), 200)
    assert.equal(await panel.getByLabel('Код упаковки').inputValue(), 'web-pack')
    const close = endpoint.replace(/measurements$/, 'close')
    const attempts = await loseReceipt(page, close)
    const first = page.waitForResponse(close)
    page.once('dialog', dialog => dialog.accept())
    await button('Закрыть замес').click()
    await panel.getByText('Нет квитанции.', { exact: false }).waitFor()
    assert.equal((await first).status(), 201)
    const receipt = await (await first).json()
    assert.equal(attempts.length, 1)
    await page.reload()
    await button('ПЗ').click()
    await button('ПЗ-3 · Учебное ПЗ').click()
    await page.getByText('Замес закрыт', { exact: true }).waitFor()
    assert.equal(await button('Выдать участку').count(), 0)
    await button('Показать измерения').click()
    await panel.getByText('Операция закрыта', { exact: true }).waitFor()
    const replay = page.waitForResponse(close)
    await button('Повторить исходное закрытие').click()
    assert.equal((await replay).status(), 201)
    assert.deepEqual(await (await replay).json(), receipt)
    await page.getByText('Приход подтверждён сервером · ' + receipt.movementId).waitFor()
    await panel.getByText('Операция закрыта', { exact: true }).waitFor()
    assert.equal(attempts.length, 2)
    assert.deepEqual(attempts[1], attempts[0])
    assert.equal(receipt.submissionEventId, data.latestSubmission.eventId)
    assert.equal(await button('Закрыть замес').count(), 0)
    assert.equal(await button('Производственный контроль').count(), 0)
    assert.deepEqual([receipt.operationId, receipt.versionId, receipt.startAuthorizationId, receipt.submissionEventId],
      [handoff.operationId, handoff.versionId, handoff.startAuthorizationId, handoff.eventId])
    const draftId = await createReuseDraft(page, receipt)
    writeFileSync(process.argv[5], JSON.stringify({ receipt, draftId, viscosityId: data.latestMeasurementIds.viscosity,
      endpoint: endpoint.replace(/measurements$/, 'production-quality') }))
    return
  }
  const { missingConsumptionItemIds, latestDraws } = data.consumptionReview
  for (const id of missingConsumptionItemIds) await panel.getByText('Нет расхода по компоненту ' + id).waitFor()
  for (const { consumptionEventId, remainingConfirmed } of latestDraws ?? []) {
    const status = remainingConfirmed ? 'Остаток подтверждён' : 'Остаток не подтверждён'
    await panel.getByText(status + ' · расход ' + consumptionEventId).waitFor()
  }
  if (['extraDraw', 'reconfirm', 'newReading'].includes(process.argv[4])) {
    const [phase, file, previous, extra] = process.argv.slice(4)
    const submitted = JSON.parse(readFileSync(file, 'utf8'))
    const pending = phase === 'extraDraw'
    const changed = phase === 'newReading'
    const refreshed = page.waitForResponse(endpoint)
    await refresh()
    const result = await refreshed
    assert.equal(result.status(), 200)
    const journal = await result.json()
    assert.deepEqual(journal, data)
    assert.deepEqual(journal.reviewGaps, pending ? ['remaining_confirmations'] : [])
    assert.ok(submitted.latestDrawIds.includes(previous))
    assert.ok(!submitted.latestDrawIds.includes(extra))
    assert.deepEqual(journal.consumptionReview, { missingConsumptionItemIds: [],
      latestDraws: submitted.latestDrawIds.map(id => id === previous
        ? { consumptionEventId: extra, remainingConfirmed: !pending }
        : { consumptionEventId: id, remainingConfirmed: true }) })
    const { eventId, currentReadings, matchesSubmittedReadings, matchesSubmittedDraws } = journal.submissionReview
    assert.equal(eventId, submitted.eventId)
    await panel.getByText('Проверка устарела. Оператор должен повторно передать весь замес.').waitFor()
    assert.equal(matchesSubmittedReadings, !changed)
    assert.equal(matchesSubmittedDraws, false)
    assert.equal(currentReadings.length, 5)
    if (changed) {
      const history = journal.measurements.filter(m => m.mixingIndicator === 'viscosity')
      assert.deepEqual(history.map(m => [m.value, m.unit, m.parameter, m.authorId, m.corrections]),
        ['1.1000', '1.2500', '1.3500'].map(value => [value, 'Па·с', 'Проба', fixture.first, []]))
      const ids = history.map(m => m.measurementId)
      assert.equal(new Set(ids).size, 3)
      assert.equal(journal.latestMeasurementIds.viscosity, ids[2])
      const other = submitted.readings.filter(r => r.measurementId !== ids[1])
      assert.equal(other.length, 4)
      assert.deepEqual(currentReadings, [...other, { measurementId: ids[2], correctionId: null }])
    } else assert.deepEqual(currentReadings, submitted.readings)
    await panel.getByText('Расход изменился после передачи.').waitFor()
    await panel.getByText(changed ? 'Замеры изменились.' : 'Замеры совпадают.').waitFor()
    await panel.locator('dd').filter({ hasText: changed ? '1.3500 Па·с' : '1.2500 Па·с' }).waitFor()
    const status = pending ? 'Остаток не подтверждён' : 'Остаток подтверждён'
    await panel.getByText(status + ' · расход ' + extra).waitFor()
    assert.equal(await panel.getByText('Расход совпадает.').count(), 0)
    assert.equal(await panel.getByText('Остаток подтверждён · расход ' + previous).count(), 0)
    await panel.getByText('Проверка устарела. Повторно передайте весь замес', { exact: true }).waitFor()
    assert.equal(await button('Закрыть замес').count(), 0)
    console.log('Chromium HTTPS', phase, { matchesSubmittedReadings, matchesSubmittedDraws, remainingConfirmed: !pending })
    return
  }
  if (process.argv[4] === 'submitted') {
    assert.equal(latestDraws.length, 2)
    await panel.getByText('Передача актуальна на момент чтения.').waitFor()
    await panel.getByText('Масса минус закладки ' + data.balance.differenceMg + ' мг').waitFor()
    assert.equal(data.submissionReview.matchesSubmittedReadings, true)
    assert.equal(data.submissionReview.matchesSubmittedDraws, true)
    await panel.getByText('Замеры совпадают.').waitFor()
    await panel.getByText('Расход совпадает.').waitFor()
    console.log('Chromium HTTPS: restored submission matches both readings and draws')

    async function blocked() {
      await panel.getByText('Закрытие недоступно. Обновите журнал.').waitFor()
      assert.equal(await button('Закрыть замес').count(), 0)
    }
    // Keep the five readings from the real response. Only replace draw facts in the browser.
    const extra = randomUUID()
    for (const confirmed of [false, true]) {
      await showResponse({ ...data, reviewGaps: confirmed ? [] : ['remaining_confirmations'],
        consumptionReview: { missingConsumptionItemIds: [], latestDraws: [
          latestDraws[0], { consumptionEventId: extra, remainingConfirmed: confirmed },
        ] },
        submissionReview: { ...data.submissionReview, matchesSubmittedDraws: false } })
      const status = confirmed ? 'Остаток подтверждён' : 'Остаток не подтверждён'
      await panel.getByText(status + ' · расход ' + extra).waitFor()
      await panel.getByText('Расход изменился после передачи.').waitFor()
      await blocked()
      assert.equal(await panel.getByText('Замеры совпадают.').count(), 1)
      assert.equal(await panel.getByText('Расход совпадает.').count(), 0)
    }
    await showResponse({ ...data, consumptionReview: { missingConsumptionItemIds: [] },
      reviewGaps: ['ambiguous_consumption'], submissionReview: { ...data.submissionReview, matchesSubmittedDraws: null } })
    await panel.getByText('Нельзя однозначно сравнить расход.').waitFor()
    await blocked()
    for (const value of [undefined, 'false']) {
      await showResponse({ ...data, consumptionReview: undefined,
        submissionReview: { ...data.submissionReview, matchesSubmittedDraws: value } })
      await panel.getByText('Нет сведений о сверке расхода.').waitFor()
      await panel.getByText('Нет сведений по отдельным расходам.').waitFor()
      await blocked()
    }
    await panel.getByRole('button', { name: 'Скрыть', exact: true }).click()
    await button('Показать измерения').click()
    await panel.getByText('Расход совпадает.').waitFor()
    console.log('Chromium projections: same readings, changed draw before and after confirmation, null, legacy and reopen')
    return
  }
  await panel.getByText('Вязкость, Плотность, Тонкость помола, Доля сухого остатка', { exact: false }).waitFor()
  assert.equal(await panel.locator('dd').count(), 0)

  const missingFact = panel.getByText('По одному или нескольким компонентам нет записи о расходе.', { exact: true })
  const recorded = panel.getByText('По каждому компоненту есть запись о расходе. Она может быть частичной.', { exact: true })
  const unknown = panel.getByText('Наличие записей о расходе по компонентам неизвестно.', { exact: true })
  const phase = process.argv[4]
  if (phase) {
    assert.ok(phase === 'first' || phase === 'partial')
    const partial = phase === 'partial'
    assert.equal(missingConsumptionItemIds.length, partial ? 0 : 1)
    assert.equal(latestDraws.length, partial ? 2 : 1)
    assert.equal(data.hasMissingConsumptionFact, !partial)
    await (partial ? recorded : missingFact).waitFor()
    assert.equal(await (partial ? missingFact : recorded).count(), 0)
    assert.deepEqual(data.reviewGaps, ['mixing_indicators', 'suspension_mass', ...(partial ? ['remaining_confirmations'] : [])])
    if (partial) await panel.getByText('Подтверждены не все остатки.').waitFor()
    await panel.getByText('Не хватает обязательных замеров.').waitFor()
    await panel.getByText('Нет замера массы суспензии.').waitFor()
    assert.equal(data.measurements.length, 2)
    await panel.getByRole('listitem').filter({ hasText: 'Проба — -2.500 test' }).getByText('Автор ' + fixture.first).waitFor()
    console.log(`Chromium HTTPS: ${phase} draw, hasMissingConsumptionFact=${data.hasMissingConsumptionFact}, open with both observations`)
    return
  }
  for (const reason of ['Не хватает обязательных замеров.', 'Нет замера массы суспензии.', 'Нет проведённого расхода.']) {
    await panel.getByText(reason, { exact: true }).waitFor()
  }
  console.log('Chromium HTTPS: chief sees three server review gaps before consumption')

  assert.equal(data.hasMissingConsumptionFact, true)
  await missingFact.waitFor()
  console.log('Chromium HTTPS: chief sees hasMissingConsumptionFact=true from the journal GET')

  // Browser-only responses after checking the real Android observation above.
  const original = data.measurements.find(item => item.value === '0.0100')
  const viscosity = { ...original, measurementId: randomUUID(), parameter: 'Проба А', mixingIndicator: 'viscosity' }
  const density = { ...viscosity, measurementId: randomUUID(), mixingIndicator: 'density', value: '1.2040' }
  const renamed = { ...viscosity, measurementId: randomUUID(), parameter: 'Проба Б', value: '0.0120',
    corrections: [{ correctionId: randomUUID(), oldValue: '0.0110', newValue: '0.0120',
      reason: 'Опечатка', authorId: original.authorId, occurredAt: original.occurredAt }] }
  const projected = { ...data, consumptionReview: undefined, measurements: [original, viscosity, density, renamed],
    latestMeasurementIds: { viscosity: renamed.measurementId, density: density.measurementId },
    missingMixingIndicators: ['grind_fineness', 'dry_solids_fraction'] }
  await showResponse({ ...data, hasMissingConsumptionFact: false })
  await unknown.waitFor()
  await panel.getByText('Нет проведённого расхода.', { exact: true }).waitFor()
  assert.equal(await recorded.count(), 0)
  await showResponse({ ...data, latestMeasurementIds: undefined, missingMixingIndicators: undefined })
  await panel.getByText('Сводка по показателям недоступна.').waitFor()
  await row.waitFor()
  await showResponse({ ...data, latestMeasurementIds: {}, missingMixingIndicators: [] })
  await panel.getByText('Привязка показателей не подтверждена.').waitFor()
  await showResponse(projected)
  await panel.getByText('Тонкость помола, Доля сухого остатка').waitFor()
  assert.deepEqual(await panel.locator('dt').allTextContents(), ['Вязкость', 'Плотность'])
  const values = await panel.locator('dd').allTextContents()
  assert.ok(values[0].includes('Проба Б — 0.0120 test · Автор ' + original.authorId))
  assert.ok(values[1].includes('Проба А — 1.2040 test'))
  assert.equal(await panel.getByRole('listitem').count(), 4)
  await panel.getByText('Исправление 0.0110 → 0.0120 test · Опечатка').waitFor()

  async function holdRefresh() {
    const held = Promise.withResolvers()
    await page.route(endpoint, route => held.resolve(route), { times: 1 })
    await refresh()
    return held.promise
  }
  const grind = { ...original, measurementId: randomUUID(), mixingIndicator: 'grind_fineness' }
  const solids = { ...original, measurementId: randomUUID(), mixingIndicator: 'dry_solids_fraction' }
  const mass = { ...original, measurementId: randomUUID(), measurementPurpose: 'suspension_mass', lotId: null, unit: 'kg' }
  const complete = { ...projected, measurements: [...projected.measurements, grind, solids, mass],
    latestMeasurementIds: { ...projected.latestMeasurementIds, grind_fineness: grind.measurementId,
      dry_solids_fraction: solids.measurementId },
    missingMixingIndicators: [], suspensionMassMeasurementId: mass.measurementId, reviewGaps: [], hasMissingConsumptionFact: false }
  const empty = panel.getByText('Нет пропусков в трёх группах данных')
  await showResponse({ ...complete, hasMissingConsumptionFact: true })
  await empty.waitFor()
  await missingFact.waitFor()
  await showResponse(complete)
  await recorded.waitFor()
  assert.match(await empty.innerText(), /Это не разрешает закрытие замеса/)
  await panel.getByText('Операция не закрыта', { exact: true }).waitFor()

  for (const value of [undefined, null, 'false', 0]) {
    await recorded.waitFor()
    await showResponse({ ...complete, hasMissingConsumptionFact: value })
    await unknown.waitFor()
    assert.equal(await recorded.count(), 0)
    assert.equal(await empty.count(), 1)
    assert.equal(await panel.getByRole('listitem').count(), 7)
    await panel.getByText('Исправление 0.0110 → 0.0120 test · Опечатка').waitFor()
    await showResponse(complete)
  }
  await recorded.waitFor()
  console.log('Chromium: partial consumption label, unknown on legacy or non-boolean fields, independent review and history')

  const combined = { ...mass, parameter: 'Контрольная проба', mixingIndicator: 'grind_fineness' }
  await showResponse({ ...complete, measurements: [...projected.measurements, solids, combined],
    latestMeasurementIds: { ...complete.latestMeasurementIds, grind_fineness: combined.measurementId } })
  const history = panel.getByRole('listitem').filter({ hasText: 'Контрольная проба' })
  await history.getByText('Автор ' + combined.authorId).waitFor()
  assert.equal(await empty.count(), 0)
  assert.equal(await panel.getByText('Сводка проверки недоступна.', { exact: true }).count(), 1)
  assert.equal(await panel.getByRole('listitem').count(), 6)
  await panel.getByText('Исправление 0.0110 → 0.0120 test · Опечатка').waitFor()
  await showResponse(complete)
  await empty.waitFor()
  assert.equal(await panel.getByRole('listitem').count(), 7)
  console.log('Chromium: conflicting measurement purposes hide only the review, separate readings restore it')

  const failed = await holdRefresh()
  await panel.getByText('Загрузка измерений…').waitFor()
  assert.equal(await recorded.count(), 0)
  assert.equal(await empty.count(), 0)
  await failed.fulfill({ status: 503, json: {} })
  await panel.getByRole('alert').waitFor()
  assert.equal(await recorded.count(), 0)
  assert.equal(await empty.count(), 0)

  for (const invalid of [{ reviewGaps: undefined }, { reviewGaps: '[]' }, { reviewGaps: ['unknown'] },
    { reviewGaps: ['no_consumption', 'no_consumption'] }, { reviewGaps: ['no_consumption', 'remaining_confirmations'] }, { suspensionMassMeasurementId: randomUUID() }]) {
    await showResponse({ ...complete, reviewGaps: ['remaining_confirmations'] })
    await panel.getByText('Подтверждены не все остатки.').waitFor()
    await showResponse({ ...complete, ...invalid })
    await panel.getByText('Сводка проверки недоступна.').waitFor()
    assert.equal(await empty.count(), 0)
  }
  await showResponse({ ...complete, missingMixingIndicators: '[]' })
  await panel.getByText('Не удалось прочитать журнал замеса.').waitFor()
  assert.equal(await empty.count(), 0)
  await showResponse({ ...complete, reviewGaps: ['ambiguous_consumption'] })
  await panel.getByText('Не удалось однозначно определить последний расход.').waitFor()
  console.log('Chromium: scoped empty review, loading, failure, legacy and invalid summaries, incomplete and ambiguous consumption')
  const previous = await holdRefresh()
  await button('ПЗ-2 · Учебное ПЗ').click()
  await panel.waitFor({ state: 'detached' })
  await previous.fulfill({ json: complete })
  await button('ПЗ-3 · Учебное ПЗ').click()
  await button('Показать измерения').click()
  await row.waitFor()
  assert.equal(await panel.locator('dd').count(), 0)
  await missingFact.waitFor()
  assert.equal(await recorded.count(), 0)
  const pending = await holdRefresh()
  await page.context().clearCookies()
  await pending.fulfill({ json: complete })
  await panel.getByText('Доступ к измерениям потерян. Проверьте сеанс.').waitFor()
  assert.equal(await panel.locator('li, dd').count(), 0)
  assert.equal(await recorded.count(), 0)
  assert.equal(await missingFact.count(), 0)
  assert.equal(await empty.count(), 0)
  console.log('Chromium: coded summary, legacy history, delayed operation and expired session')
}

try {
  if (['positive', 'negative'].includes(process.argv[4])) {
    await checkDisposition(process.argv[4])
  } else if (process.argv[4] === 'recheck') {
    await recheckOutput()
  } else if (process.argv[4] === 'approve-reuse') {
    await approveReuse()
  } else if (process.argv[4] === 'initial') {
    const ids = await checkInitialOrder(openOrders, fixture)
    fixture.inputItems = fixture.initialCard.materials.map(row => row.itemId)
    delete fixture.initialCard
    writeFileSync(process.argv[2], JSON.stringify({ ...fixture, ...ids }))
  } else if (process.argv[4] === 'approve-device') {
    await approveDevice(process.argv[5], JSON.parse(readFileSync(process.argv[6], 'utf8')))
  } else if (process.argv[4] === 'inputs') {
    const { dispatchInputs } = await import('./c2111-dispatch.mjs')
    const inputs = await dispatchInputs(browser, fixture, loseReceipt, JSON.parse(readFileSync(process.argv[5], 'utf8')))
    writeFileSync(process.argv[2], JSON.stringify({ ...fixture, inputs }))
  } else if (process.argv[4] === 'dispatch') {
    const { checkDispatch } = await import('./c2111-dispatch.mjs')
    writeFileSync(process.argv[5], JSON.stringify(await checkDispatch(browser, fixture)))
  } else if (process.argv[4] === 'damage') {
    const { page, button } = await signIn('queue-chief')
    await button('Входной контроль').click()
    await button('Обновить повреждения').click()
    const row = page.locator('article').filter({ hasText: 'Прокол после получения' })
    await row.getByText('R3-60 · Android mix · 3 г').waitFor()
    await row.getByLabel('Основание списания').fill('Утрата пригодности')
    await row.getByRole('button', { name: 'Утвердить списание 3 г' }).click()
    await row.getByText('Списано · Утрата пригодности', { exact: false }).waitFor()
    await button('Утвердить списание 5 г').waitFor()
    await button('Склад').click()
    const position = page.locator('li').filter({ hasText: 'R3-60 · Android mix' })
    await position.getByText('Физически 55 · Зарезервировано 0 · Доступно 50 г').waitFor()
    await position.getByText('Принято в комнату 58 г').click()
    await position.getByText(/Передача [a-f0-9-]{36}\s*Приёмка [a-f0-9-]{36}/).waitFor()
  } else if (process.argv[4] === 'repick') {
    const { checkAfterReceipt } = await import('./c2111-dispatch.mjs')
    await checkAfterReceipt(browser, fixture, JSON.parse(readFileSync(process.argv[5], 'utf8')))
  } else if (['sent', 'received'].includes(process.argv[4])) {
    await checkShortfall(JSON.parse(readFileSync(process.argv[5], 'utf8')), process.argv[4])
  } else await checkJournal()
  if (!process.argv[4]) await checkRecipeEditors(browser, fixture)
} finally {
  await browser.close()
}
