import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

// Real forms with isolated responses. Inspect submitted JSON without saving to the live journal fixture.
export async function checkRecipeEditors(browser, origin) {
  const page = await browser.newPage()
  const items = Array.from({ length: 9 }, (_, i) =>
    ({ itemId: randomUUID(), sku: 'R' + i, name: 'Сырьё ' + i, kind: 'raw', unit: 'г' }))
  const materials = [true, false, undefined, true, false, undefined].map((flag, i) => ({
    itemId: items[i].itemId, quantityPerBatch: '100', ...(flag === undefined ? {} : { preparationRequired: flag }),
  }))
  const requirements = { materials, stageDependencies: [] }
  const versionId = randomUUID()
  const card = { cardId: randomUUID(), headVersionId: versionId, code: 'TEST',
    versions: [{ versionId, version: 1, status: 'published', requirements, decisions: [] }] }
  const order = { orderId: randomUUID(), number: 'ПЗ-1', title: 'Проверка', status: 'submitted', decisions: [],
    currentVersionId: versionId, versions: [{ versionId, version: 1, cardVersionId: versionId,
      snapshot: { title: 'Проверка', description: '', proposedItems: [], plan: { requirements } } }] }
  const root = '/production-orders'
  const cards = root + '/tech-cards'
  const responses = new Map([
    ['/auth/session', { role: 'technologist', status: 'active', csrfToken: 'test' }],
    ['/environment', { environment: 'test' }], ['/items', { items }],
    [cards, { cards: [card] }], [root, { orders: [order] }], [root + '/' + order.orderId, order],
  ])
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname.slice('/api/v1'.length)
    if (path.endsWith('/versions')) return route.fulfill({ json: order })
    return responses.has(path) ? route.fulfill({ json: responses.get(path) }) : route.abort()
  })
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await page.goto(origin)
  for (const isCard of [true, false]) {
    await click(isCard ? 'Техкарты' : 'ПЗ')
    if (!isCard) await click('ПЗ-1 · Проверка')
    await click(isCard ? 'Подготовить новую версию' : 'Изменить требования')
    const rows = page.locator(isCard ? 'form.inline-form' : 'form.inline-form fieldset:has(legend:text-is("Рецептура"))')
    const quantity = rows.getByLabel(isCard ? 'Количество материала на базовую массу' : 'Норма материала')
    const choice = rows.getByRole('combobox', { name: isCard ? 'Номенклатура' : 'Материал', exact: true })
    for (let i = 0; i < 3; i++) {
      await quantity.nth(i).fill('101')
      await choice.nth(i + 3).selectOption(items[i + 6].itemId)
    }
    await page.getByLabel('Причина изменения').fill('Изменение рецептуры')
    const path = isCard ? cards + '/' + card.cardId : root + '/' + order.orderId
    const sent = page.waitForRequest(origin + '/api/v1' + path + '/versions')
    await click(isCard ? 'Сохранить черновик' : 'Сохранить версию')
    const body = (await sent).postDataJSON()
    assert.equal(body.baseVersionId, versionId)
    assert.deepEqual((isCard ? body : body.plan).requirements.materials, [
      ...materials.slice(0, 3).map(row => ({ ...row, quantityPerBatch: '101' })),
      ...items.slice(6).map(item => ({ itemId: item.itemId, quantityPerBatch: '100' })),
    ])
  }
  await page.close()
  console.log('Chromium prepared responses: both recipe editors preserve true/false/absent only on unchanged items')
}
