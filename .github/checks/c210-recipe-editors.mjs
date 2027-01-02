import { canonicalJson, connect, hashSecret, required } from '../../server/dist/db.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export async function checkRecipeEditors(browser, fixture) {
  const page = await browser.newPage()
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await page.goto(fixture.origin)
  async function login(name) {
    await page.locator('[name=organizationId]').fill(fixture.organizationId)
    await page.locator('[name=login]').fill(name)
    await page.locator('[name=password]').fill(fixture.password)
    await click('Войти')
    await page.getByRole('button', { name: 'ПЗ', exact: true }).waitFor()
  }
  await login('queue-chief')

  const api = await office(page)
  const catalog = (await api('/items')).items
  const items = Array.from({ length: 9 }, (_, i) => catalog.find(item => item.sku === 'R' + i))
  const materials = [true, false, undefined, true, false, undefined].map((flag, i) => ({
    itemId: items[i].itemId, quantityPerBatch: '100', ...(flag === undefined ? {} : { preparationRequired: flag }),
  }))
  const root = '/production-orders'
  const cards = root + '/tech-cards'
  const cardId = randomUUID()
  const reason = 'Учебная рецептура'
  const otherSuspension = catalog.find(item => item.sku === 'S2').itemId
  const mixOutputs = [{ mixType: 'А', itemId: catalog.find(item => item.sku === 'S').itemId, qcRequired: false }]
  await click('Личные черновики ПЗ')
  await click('Новый черновик')
  await page.getByLabel('Способ создания').selectOption('experimental')
  await click('Добавить выход замеса')
  await page.getByLabel('Вид замеса', { exact: true }).fill('А')
  await page.getByLabel('Выходная суспензия').selectOption(mixOutputs[0].itemId)
  await page.getByLabel('Обязателен ОТК').selectOption('false')
  const savedDraft = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes('/drafts/'))
  await click('Сохранить черновик')
  assert.deepEqual((await (await savedDraft).json()).spec.orderPlan.requirements.mixOutputs, mixOutputs)
  await page.getByText('Подтверждённая ревизия 1').waitFor()
  const { versionId } = await api(cards, { cardId, code: 'TEST', reason, requirements: {
    mixOutputs, materials, stageDependencies: [], recipeBasis: { mass: '1', unit: 'kg' },
    applicability: { product: 'Изделие', format: 'Образец', resultKind: 'finished',
      itemId: catalog.find(item => item.sku === 'F').itemId },
    operations: [{ stage: 'Замес', critical: true, requirements: 'Учебная стадия' }],
    criteria: [{ field: 'Проба', unit: 'шт', comparison: 'equal', value: '1', method: 'Учебный метод' }],
  } })
  await api(cards + '/' + cardId + '/versions/' + versionId + '/decision', { action: 'publish', reason })
  const draftId = randomUUID()
  const { revision } = await api(root + '/drafts/' + draftId, { baseRevision: 0, spec: {
    title: 'Проверка', description: '', orderPlan: {
      source: { type: 'card', cardId, versionId }, result: { quantity: '1', unit: 'шт' },
      route: { mixing: true, batches: [{ mixType: 'А', count: 1, mass: '1', unit: 'kg' }] },
    },
  } }, 'PUT')
  const orderId = randomUUID()
  const order = await api(root, { draftId, draftRevision: revision, orderId, mixingStage: 'Замес', action: 'force_approve', reason })
  assert.equal(order.status, 'approved')
  assert.equal(order.currentVersionId, order.approvedVersionId)
  await click('Выйти')
  await login('queue-tech')
  assert.equal((await api('/auth/session')).role, 'technologist')
  const readCard = async () => (await api(cards)).cards.find(card => card.cardId === cardId)
  const readOrder = () => api(root + '/' + orderId)
  const [originalCard] = (await readCard()).versions
  const [originalOrder] = (await readOrder()).versions
  assert.equal(originalCard.versionId, versionId)
  assert.equal(originalOrder.versionId, order.approvedVersionId)
  assert.equal(originalOrder.cardVersionId, versionId)
  assert.deepEqual(originalCard.requirements.materials, materials)
  assert.deepEqual(originalOrder.snapshot.plan.requirements.materials, materials)
  for (const isCard of [true, false]) {
    await click(isCard ? 'Техкарты' : 'ПЗ')
    if (!isCard) await click(order.number + ' · Проверка')
    const testCard = page.locator('li').filter({ has: page.getByRole('heading', { name: 'TEST', exact: true }) })
    if (isCard) await testCard.getByText('Подготовить новую версию').click()
    else await click('Изменить требования')
    const rows = page.locator(isCard ? 'form.inline-form' : 'form.inline-form fieldset:has(legend:text-is("Рецептура"))')
    if (isCard) {
      await rows.getByLabel('Выходная суспензия').selectOption(otherSuspension)
      await rows.getByLabel('Обязателен ОТК').selectOption('true')
      await rows.getByLabel('Допуск расхождения массы').fill('По методике Т')
    } else {
      assert.equal(await page.getByLabel('Обязателен ОТК').count(), 0)
    }
    const quantity = rows.getByLabel(isCard ? 'Количество материала на базовую массу' : 'Норма материала')
    const choice = rows.getByRole('combobox', { name: isCard ? 'Номенклатура' : 'Материал', exact: true })
    for (let i = 0; i < 3; i++) {
      await quantity.nth(i).fill('101')
      await choice.nth(i + 3).selectOption(items[i + 6].itemId)
    }
    await page.getByLabel('Причина изменения').fill('Изменение рецептуры')
    const path = isCard ? cards + '/' + cardId : root + '/' + orderId
    const sent = page.waitForResponse(fixture.origin + '/api/v1' + path + '/versions')
    await click(isCard ? 'Сохранить черновик' : 'Сохранить версию')
    const response = await sent
    assert.equal(response.status(), 200)
    const body = response.request().postDataJSON()
    assert.equal(body.baseVersionId, isCard ? versionId : order.currentVersionId)
    const expected = [
      ...materials.slice(0, 3).map(row => ({ ...row, quantityPerBatch: '101' })),
      ...items.slice(6).map(item => ({ itemId: item.itemId, quantityPerBatch: '100' })),
    ]
    assert.deepEqual((isCard ? body : body.plan).requirements.materials, expected)
    const saved = isCard ? await readCard() : await readOrder()
    const [current, previous] = saved.versions
    assert.equal(saved.versions.length, 2)
    assert.equal(isCard ? saved.defaultPublishedVersionId : saved.approvedVersionId, previous.versionId)
    assert.equal(current.versionId, isCard ? saved.headVersionId : saved.currentVersionId)
    assert.deepEqual((isCard ? current : current.snapshot.plan).requirements.materials, expected)
    assert.deepEqual((isCard ? current : current.snapshot.plan).requirements.mixOutputs,
      isCard ? [{ ...mixOutputs[0], itemId: otherSuspension, qcRequired: true, toleranceText: 'По методике Т' }] : mixOutputs)
    assert.deepEqual(previous, isCard ? originalCard : originalOrder)
    if (isCard) {
      for (const [index, sku] of ['S2', 'S'].entries()) {
        const version = testCard.locator('li').filter({ has: page.locator('strong', { hasText: 'Версия ' + (2 - index) + ' ·' }) }).last()
        await version.locator('summary').click()
        await version.getByText('Суспензия Проба · ' + sku + ' · ОТК').waitFor()
      }
    }
  }
  await page.close()
  console.log('Chromium HTTPS: recipe editors preserve true/false/absent on unchanged items, clear replacements and retain both original versions')
}

export async function office(page) {
  // Use the browser's authenticated HTTPS session for setup and independent reads.
  let csrf
  const api = (path, body, method = body ? 'POST' : 'GET') => page.evaluate(async ({ path, method, body, csrf }) => {
    const headers = { 'X-MF-Draft-Plan': '3' }
    if (csrf) headers['X-CSRF-Token'] = csrf
    if (body) Object.assign(headers, {
      'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID(),
    })
    const response = await fetch('/api/v1' + path, { method, headers, body: JSON.stringify(body), cache: 'no-store' })
    if (!response.ok) throw Error(path + ' ' + response.status + ' ' + (await response.json()).message)
    if (response.status !== 204) return response.json()
  }, { path, method, body, csrf })
  csrf = (await api('/auth/session')).csrfToken
  return api
}

export async function issueReuse(api, tech, draftId, baseRevision, spec, stage, workshopId, employeeId) {
  const root = '/production-orders'
  const saved = await api(root + '/drafts/' + draftId, { baseRevision, spec }, 'PUT')
  const orderId = randomUUID()
  const path = root + '/' + orderId
  const order = await api(root, { draftId, draftRevision: saved.revision, orderId, mixingStage: stage })
  const baseVersionId = order.currentVersionId
  const approved = await tech(path + '/decision', { baseVersionId, action: 'approve' })
  assert.deepEqual([approved.status, approved.approvedVersionId, approved.versions[0].snapshot.plan.route.selections],
    ['approved', baseVersionId, spec.orderPlan.route.selections])
  const operationId = randomUUID()
  await api(path + '/route', { baseVersionId, selectedInputs: [],
    operations: [{ operationId, stage, workshopId, predecessorIds: [] }] }, 'PUT')
  await api(path + '/operations/' + operationId + '/issue', { baseVersionId }, 'PUT')
  await api('/operations/' + operationId + '/assignment', { employeeId, reason: 'Учебный замес Б' })
  return { operationId, orderId, versionId: baseVersionId }
}

export async function createReuseDraft(page, receipt) {
  const api = await office(page)
  const root = '/production-orders'
  const cardId = randomUUID()
  const reason = 'Повторное использование'
  const { versionId } = await api(root + '/tech-cards', { cardId, code: 'REUSE', reason, requirements: {
    applicability: { product: 'Проба', resultKind: 'intermediate', format: 'Образец', itemId: receipt.itemId },
    operations: [{ stage: 'Замес', critical: true, requirements: reason }], stageDependencies: [],
    recipeBasis: { mass: '1', unit: 'kg' },
    materials: [{ itemId: receipt.itemId, quantityPerBatch: '1', preparationRequired: false }],
    mixOutputs: [{ mixType: 'Б', itemId: receipt.itemId, qcRequired: false }],
    criteria: [{ field: 'Проба', unit: 'шт', comparison: 'equal', value: '1', method: 'Учебный метод' }],
  } })
  await api(root + '/tech-cards/' + cardId + '/versions/' + versionId + '/decision', { action: 'publish', reason })
  const draftId = randomUUID()
  const path = root + '/drafts/' + draftId
  await api(path, { baseRevision: 0, spec: { title: reason, description: '', orderPlan: {
    source: { type: 'card', cardId, versionId }, result: { quantity: '1', unit: 'kg' },
    route: { mixing: true, batches: [{ mixType: 'Б', count: 1, mass: '1', unit: 'kg' }] },
  } } }, 'PUT')
  return draftId
}

export async function checkSuspensionChoice(page, receipt, draftId, title = 'Повторное использование') {
  const api = await office(page)
  const path = '/production-orders/drafts/' + draftId
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('Личные черновики ПЗ')
  await click(title)
  await click('Проверить полноту')
  await page.getByText('Стадии по требованиям · Замес').waitFor()
  await page.getByRole('button', { name: /Выбрать 1 kg .*web-1.*web-pack.*Android mix.*свободно 1 kg/ }).click()
  const saved = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith(path))
  await click('Сохранить черновик')
  assert.equal((await saved).status(), 200)
  const draft = await api(path)
  assert.deepEqual(draft.spec.orderPlan.route.selections, [{ positionId: receipt.positionId, quantity: '1', unit: 'kg' }])
  await page.getByText('Подтверждённая ревизия 2').waitFor()
  await click('Проверить полноту')
  await page.getByText('План прошёл проверку полноты.').waitFor()
  // Android independently chooses the package on the same personal draft.
  await click('Снять выбор суспензии')
  await click('Сохранить черновик')
  await page.getByText('Подтверждённая ревизия 3').waitFor()
  return { draftId, positionId: receipt.positionId, selections: draft.spec.orderPlan.route.selections }
}

async function publishSourceCard(page, api, openOrders, requirements) {
  const path = '/production-orders/tech-cards'
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const post = url => page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === 'POST')
  const { applicability, operations: [stage], recipeBasis, mixOutputs: [output] } = requirements
  await click('Техкарты')
  await click('Новая техкарта')
  const form = page.locator('form.inline-form')
  const choice = name => form.getByRole('combobox', { name, exact: true })
  const field = name => form.getByLabel(name, { exact: true })
  await field('Код техкарты').fill('T15')
  await field('Изделие').fill(applicability.product)
  await field('Формат').fill(applicability.format)
  await choice('Тип результата').selectOption(applicability.resultKind)
  await choice('Позиция результата').selectOption(applicability.itemId)
  await click('Добавить операцию')
  await field('Стадия').fill(stage.stage)
  await field('Требования').fill(stage.requirements)
  await field('Критический старт').check()
  await click('Подтвердить отсутствие зависимостей')
  await field('Базовая масса рецептуры').fill(recipeBasis.mass)
  await choice('Единица базовой массы').selectOption(recipeBasis.unit)
  await click('Добавить выход замеса')
  await field('Вид замеса').fill(output.mixType)
  await choice('Выходная суспензия').selectOption(output.itemId)
  await choice('Обязателен ОТК').selectOption('true')
  for (const [label, rows] of [['Целевые параметры', requirements.targets], ['Критерии качества', requirements.criteria]]) {
    const group = form.getByRole('group', { name: label, exact: true })
    for (const row of rows) {
      await group.getByText('Добавить строку').click()
      const inputs = group.locator('.plan-row').last()
      await inputs.getByLabel('Показатель', { exact: true }).fill(row.field)
      await inputs.getByLabel('Значение').fill(row.value)
      await inputs.getByLabel('Единица').fill(row.unit)
      await inputs.getByLabel('Код показателя замеса').selectOption(row.mixingIndicator)
      if (row.method) {
        await inputs.getByLabel('Метод проверки').fill(row.method)
        await inputs.getByLabel('Правило сравнения').selectOption(row.comparison)
      }
    }
  }
  for (const [index, material] of requirements.materials.entries()) {
    await click('Добавить материал')
    await choice('Номенклатура').nth(index).selectOption(material.itemId)
    const preparation = choice('Обязательна подготовка').nth(index)
    assert.equal(await preparation.inputValue(), '')
    await preparation.selectOption('false')
    await field('Количество материала на базовую массу').nth(index).fill(material.quantityPerBatch)
  }
  const reason = 'Учебный замес'
  await field('Причина изменения').fill(reason)
  const saving = post(path)
  await click('Сохранить черновик')
  const saved = await saving
  assert.equal(saved.status(), 201)
  const { cardId, versionId, status } = await saved.json()
  assert.equal(status, 'draft')
  const body = { cardId, code: 'T15', reason, requirements }
  assert.deepEqual(saved.request().postDataJSON(), body)
  const read = async () => (await api(path)).cards.find(card => card.cardId === cardId)
  const draft = await read()
  const [source] = draft.versions
  assert.deepEqual([draft.code, draft.headVersionId, draft.defaultPublishedVersionId], ['T15', versionId, null])
  assert.deepEqual(draft.versions, [{ versionId, version: 1, baseVersionId: null, status, reason, requirements,
    authorId: source.authorId, at: source.at, decisions: [] }])
  const decision = path + '/' + cardId + '/versions/' + versionId + '/decision'
  const publish = { action: 'publish', reason }
  const qa = await openOrders('queue-qa')
  const forbidden = await office(qa.page)
  for (const [url, data] of [[path], [path, body], [decision, publish]]) {
    await assert.rejects(forbidden(url, data), error => error.message.includes(url + ' 403 '))
  }
  await qa.page.close()
  const card = page.locator('li').filter({ has: page.getByRole('heading', { name: 'T15', exact: true }) })
  await card.getByText('Версия 1 · Черновик').waitFor()
  await card.locator('summary').click()
  await card.getByText('Позиция результата · F', { exact: true }).waitFor()
  await card.getByText('Критерий · Вязкость · viscosity · Не больше 1.3000 Па·с · QC-17').waitFor()
  assert.equal(await card.getByText('Подготовка: не нужна').count(), 2)
  await card.getByRole('button', { name: 'Утвердить', exact: true }).click()
  await card.getByLabel('Основание').fill(reason)
  const publishing = post(decision)
  await card.getByRole('button', { name: 'Подтвердить', exact: true }).click()
  const published = await publishing
  assert.equal(published.status(), 204)
  assert.deepEqual(published.request().postDataJSON(), publish)
  await card.getByText('Версия 1 · Утверждена').waitFor()
  await card.getByText('По умолчанию для нового ПЗ').waitFor()
  const result = await read()
  const [entry] = result.versions[0].decisions
  assert.deepEqual(result, { ...draft, defaultPublishedVersionId: versionId, versions: [{ ...source, status: 'published',
    decisions: [{ status: 'published', reason, severity: null, authorId: source.authorId, at: entry.at }] }] })
  return result
}

export async function checkInitialOrder(openOrders, fixture) {
  const { page, button } = await openOrders()
  const api = await office(page)
  const root = '/production-orders'
  const { applicability, ...requirements } = fixture.initialCard
  const sourceCard = await publishSourceCard(page, api, openOrders, fixture.initialCard)
  const { cardId, defaultPublishedVersionId: versionId } = sourceCard
  await button('Личные черновики ПЗ').click()
  await button('Новый черновик').click()
  await page.getByLabel('Название', { exact: true }).fill('Учебное ПЗ')
  await page.getByLabel('Способ создания').selectOption('card')
  await page.getByLabel('Действующая техкарта').selectOption(cardId)
  await page.getByRole('combobox', { name: 'Версия', exact: true }).selectOption(versionId)
  await page.getByLabel('Количество', { exact: true }).fill('1')
  await page.getByLabel('Единица', { exact: true }).fill('шт')
  await page.getByLabel('Приоритет').selectOption('high')
  await page.getByLabel('Применимость замеса').selectOption('true')
  await page.getByRole('group', { name: 'Замесы', exact: true }).getByText('Добавить строку').click()
  await page.getByLabel('Вид замеса из требований').fill('А')
  await page.getByLabel('Число замесов').fill('1')
  await page.getByLabel('Масса одного замеса').fill('1')
  await page.getByLabel('Единица массы').fill('kg')
  const saving = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/drafts/'))
  await button('Сохранить черновик').click()
  const saved = await saving
  const draft = await saved.json()
  await page.getByText('Подтверждённая ревизия 1').waitFor()
  const tech = await openOrders('queue-tech')
  const denied = await tech.page.evaluate(async id => (await fetch('/api/v1/production-orders/drafts/' + id,
    { headers: { 'X-MF-Draft-Plan': '3' } })).status, draft.draftId)
  assert.equal(denied, 403)
  let technologist
  const db = connect(required('DATABASE_URL'))
  try {
    const { rows } = await db.query(`SELECT e.original,e.original_hash,e.author_id,t.id AS tech
      FROM server_events e JOIN event_processing p USING(event_id)
      JOIN employees c ON (c.org_id,c.id)=(e.org_id,e.author_id)
      JOIN employees t ON t.org_id=e.org_id AND t.login='queue-tech' AND t.role='technologist'
      WHERE e.org_id=$1 AND e.draft_id=$2 AND e.device_id IS NULL AND e.kind='draft_saved'
        AND c.login='queue-chief' AND c.role='chief' AND p.status='applied'
        AND NOT EXISTS (SELECT FROM reservations WHERE org_id=$1)
        AND NOT EXISTS (SELECT FROM production_orders WHERE org_id=$1 AND draft_id=$2)`,
    [fixture.organizationId, draft.draftId])
    assert.equal(rows.length, 1)
    const event = JSON.parse(rows[0].original)
    assert.equal(rows[0].author_id, draft.ownerId)
    assert.deepEqual(rows[0].original_hash, hashSecret(canonicalJson(event)))
    assert.deepEqual([event.envelopeVersion, event.authorId, event.eventId, draft.revision],
      [3, draft.ownerId, saved.request().headers()['idempotency-key'], 1])
    assert.deepEqual(event.payload, { draftId: draft.draftId, baseRevision: 0, spec: draft.spec })
    assert.deepEqual(draft.spec.orderPlan.source, { type: 'card', cardId, versionId })
    technologist = rows[0].tech
  } finally {
    await db.end()
  }
  await button('Проверить полноту').click()
  await page.getByText('План прошёл проверку полноты.').waitFor()
  const creating = page.waitForResponse(r => r.url().endsWith(root) && r.request().method() === 'POST')
  await button('Направить технологу').click()
  const created = await creating
  assert.equal(created.status(), 201)
  const submitted = await created.json()
  assert.equal(submitted.orderId, created.request().postDataJSON().orderId)
  assert.equal(submitted.versions.length, 1)
  assert.equal(submitted.approvedVersionId, null)
  const { orderId, currentVersionId: base } = submitted
  assert.deepEqual([submitted.number, submitted.status, submitted.createdBy], ['ПЗ-3', 'submitted', draft.ownerId])
  const path = root + '/' + orderId
  const title = 'ПЗ-3 · Учебное ПЗ'
  await tech.button('Обновить ПЗ').click()
  await tech.button(title).click()
  await tech.button('Изменить требования').click()
  await tech.page.getByLabel('Стадия замеса').selectOption(fixture.criticalStage)
  await tech.page.getByLabel('Причина изменения').fill('Указана стадия замеса')
  const editing = tech.page.waitForResponse(r => r.url().endsWith(path + '/versions'))
  await tech.button('Сохранить версию').click()
  const edited = await (await editing).json()
  await tech.button('Утвердить').click()
  const deciding = tech.page.waitForResponse(r => r.url().endsWith(path + '/decision'))
  await tech.button('Подтвердить решение').click()
  const approved = await (await deciding).json()
  const version = approved.approvedVersionId
  assert.notEqual(version, base)
  assert.equal(approved.orderId, orderId)
  assert.deepEqual([approved.status, approved.currentVersionId, version], ['approved', edited.currentVersionId, edited.currentVersionId])
  assert.deepEqual(approved.versions.slice(1), submitted.versions)
  const [current, original] = approved.versions
  assert.deepEqual([current.authorId, current.version, original.version, current.snapshot.plan.result.itemId],
    [technologist, 2, 1, applicability.itemId])
  assert.deepEqual([original.versionId, original.authorId, current.baseVersionId, current.cardVersionId],
    [base, draft.ownerId, base, versionId])
  assert.equal(sourceCard.versions[0].authorId, draft.ownerId)
  assert.equal(original.cardVersionId, versionId)
  assert.deepEqual(original.snapshot.plan.requirements, requirements)
  assert.deepEqual(current.snapshot.plan.requirements, requirements)
  assert.deepEqual((await api(root + '/tech-cards')).cards.find(card => card.cardId === cardId), sourceCard)
  assert.deepEqual(current.snapshot.plan.route, { mixing: true, mixingStage: fixture.criticalStage,
    batches: [{ mixType: 'А', count: 1, mass: '1', unit: 'kg' }] })
  assert.deepEqual(approved.decisions.map(d => [d.action, d.authorId, d.versionId]),
    [['submit', draft.ownerId, base], ['approve', current.authorId, version]])
  await button('Обновить ПЗ').click()
  await button(title).click()
  await page.getByLabel(fixture.criticalStage).selectOption(fixture.source)
  await button('Подтвердить маршрут').click()
  await button('Выдать участку').click()
  await page.getByText('Выдано участку', { exact: true }).waitFor()
  const { routeConfirmation } = await api(path)
  assert.equal(routeConfirmation.versionId, version)
  assert.equal(routeConfirmation.operations.length, 1)
  const { operationId, workshopId } = routeConfirmation.mixingOperation
  assert.equal(workshopId, fixture.source)
  const assignmentKey = await assignMix(page, tech.page, fixture, {
    orderId, versionId: version, operationId, workshopId, stage: fixture.criticalStage,
  }, draft.ownerId)
  return { cardId, cardVersionId: versionId, initialDraft: draft.draftId, initialOrder: orderId, initialVersion: version, criticalOperation: operationId, assignmentKey }
}

async function assignMix(page, techPage, fixture, operation, authorId) {
  const path = '/operations/' + operation.operationId + '/assignment'
  const body = { employeeId: fixture.first, reason: 'Учебный критический замес' }
  const tech = await office(techPage)
  await assert.rejects(tech(path, body), error => error.message.includes(path + ' 403 '))

  const queue = page.getByRole('region', { name: 'Очередь участка' })
  const row = queue.getByRole('listitem').filter({ hasText: operation.stage }).filter({ hasText: 'ПЗ-3' })
  const open = row.getByRole('button', { name: 'Открыть назначение' })
  await open.click()
  assert.equal(await queue.getByRole('combobox', { name: 'Участок', exact: true }).inputValue(), fixture.source)
  const form = queue.getByRole('form', { name: 'Первичное назначение' })
  const operator = form.getByRole('combobox', { name: 'Оператор', exact: true })
  await operator.selectOption(fixture.first)
  assert.equal(await operator.locator('option:checked').textContent(), 'Учебный оператор А')
  await form.getByLabel('Причина назначения').fill(body.reason)
  const sent = page.waitForResponse(r => r.url() === fixture.origin + '/api/v1' + path && r.request().method() === 'POST')
  await form.getByRole('button', { name: 'Подтвердить назначение' }).click()
  const response = await sent
  assert.equal(response.status(), 200)
  assert.deepEqual(response.request().postDataJSON(), body)
  const { assignment, ...receipt } = await response.json()
  assert.deepEqual(receipt, { ...operation, status: 'planned' })
  assert.ok(assignment.assignedAt)
  assert.deepEqual(assignment, { ...body, authorId, assignedAt: assignment.assignedAt })
  await form.getByText('Назначение подтверждено сервером.').waitFor()
  await form.getByRole('button', { name: 'Закрыть назначение' }).click()
  const read = page.waitForResponse(fixture.origin + '/api/v1' + path)
  await open.click()
  assert.deepEqual(await (await read).json(), { employeeId: fixture.first, revision: 1 })
  await queue.getByText('Текущий исполнитель: Учебный оператор А').waitFor()
  return response.request().headers()['idempotency-key']
}
