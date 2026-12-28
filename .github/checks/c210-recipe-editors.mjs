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
    await click(isCard ? 'Подготовить новую версию' : 'Изменить требования')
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
        const version = page.locator('li').filter({ has: page.locator('strong', { hasText: 'Версия ' + (2 - index) + ' ·' }) }).last()
        await version.locator('summary').click()
        await version.getByText('Суспензия Проба · ' + sku + ' · ОТК').waitFor()
      }
    }
  }
  await page.close()
  console.log('Chromium HTTPS: recipe editors preserve true/false/absent on unchanged items, clear replacements and retain both original versions')
}

async function office(page) {
  // Use the browser's authenticated HTTPS session for setup and independent reads.
  let csrf
  const api = (path, body, method = body ? 'POST' : 'GET') => page.evaluate(async ({ path, method, body, csrf }) => {
    const headers = { 'X-MF-Draft-Plan': '3' }
    if (body) Object.assign(headers, {
      'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Idempotency-Key': crypto.randomUUID(),
    })
    const response = await fetch('/api/v1' + path, { method, headers, body: JSON.stringify(body), cache: 'no-store' })
    if (!response.ok) throw Error(path + ' ' + response.status + ' ' + (await response.json()).message)
    if (response.status !== 204) return response.json()
  }, { path, method, body, csrf })
  csrf = (await api('/auth/session')).csrfToken
  return api
}

export async function checkSuspensionChoice(page, receipt) {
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
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('Личные черновики ПЗ')
  await click(reason)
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
  return { draftId, positionId: receipt.positionId }
}
