import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'

async function withChief(origin, organizationId, password, run) {
  const browser = await chromium.launch({ env: { ...process.env, HOME: process.env.T14_HOME }, executablePath: process.env.CHROME_BIN || '/usr/bin/chromium', args: ['--no-proxy-server'] })
  try {
    const page = await browser.newPage()
    page.on('pageerror', e => console.error(e.message))
    const button = name => page.getByRole('button', { name, exact: true }).click()
    await page.goto(origin)
    for (const [field, value] of Object.entries({ organizationId, login: 'test-chief', password })) {
      await page.locator('input[name=' + field + ']').fill(value)
    }
    await button('Войти')
    await button('Сверки')
    await button('Обновить сверки')

    async function confirm(name, expectedStatus = 200) {
      await page.getByLabel('Основание').fill('Сверены оригиналы, журнал и остатки упаковки')
      await page.getByRole('checkbox').check()
      const response = page.waitForResponse(r => r.url().endsWith('/sync/events') && r.request().method() === 'POST')
      await button(name)
      const ack = await response
      assert.equal(ack.status(), expectedStatus, await ack.text())
      if (expectedStatus === 409) return assert.equal((await ack.json()).code, 'version_stale')
      assert.equal((await ack.json()).processingStatus, 'applied')
      return ack.request().postDataJSON()
    }
    return await run(page, button, confirm)
  } finally { await browser.close() }
}

export function repeatReview(origin, organizationId, password, conflict, changeEvidence) {
  return withChief(origin, organizationId, password, async (page, button, confirm) => {
    await page.getByRole('button', { name: /Карточка/ }).click()
    await page.getByText(/Спор открыт повторно/).waitFor()
    await page.getByText('Склад 16 · резерв 14 · доступно 0', { exact: true }).waitFor()
    for (const reason of ['incoming_pending', 'isolation']) {
      await page.getByText('Ограничение склада · ' + reason, { exact: true }).waitFor()
    }
    for (const status of [409, 200]) {
      await page.getByLabel('Поздний расход').selectOption(conflict)
      await page.getByLabel('Проверки и доказательства').fill('Подписаны 1 и 4 кг для одного действия')
      await page.getByLabel('Качество и прослеживаемость').fill('До повторного взвешивания влияние не исключено')
      await page.getByLabel('Вывод').selectOption('physical_check_required')
      if (status === 409) await changeEvidence()
      const decision = await confirm('Записать вывод', status)
      if (decision) {
        await page.getByText(/Подписаны 1 и 4 кг/).waitFor()
        return decision
      }
      await page.getByText('Время подписи не подтверждено').waitFor()
    }
  })
}

export function chiefRoute(origin, organizationId, password, inclusion, variant) {
  return withChief(origin, organizationId, password, async (page, button, confirm) => {
    await page.getByRole('button', { name: /Новый замер/ }).click()
    await page.getByText(/Исходный расход 3 kg/).waitFor()
    await confirm('Подтвердить документ')
    async function review() {
      await page.getByLabel('Поздний расход').selectOption({ index: 1 })
      await page.getByLabel('Проверки и доказательства').fill('Журнал и весы')
      await page.getByLabel('Качество и прослеживаемость').fill(inclusion === 'physical_check_required' ? 'Нужна проверка' : 'Влияние исключено')
      await page.getByLabel('Вывод').selectOption(inclusion)
    }
    await review()
    if (variant) {
      const id = await variant('2')
      await confirm('Записать вывод', 409)
      await page.getByText('Вариант ' + id, { exact: false }).waitFor()
      await review()
    }
    await confirm('Записать вывод')
    if (inclusion !== 'physical_check_required') {
      await confirm('Провести корректировку')
      await confirm('Снять блокировку спора')
      await page.getByText(/Решение сохранено/).waitFor()
    } else await page.getByText(/Дальнейшие действия/).waitFor()
    await page.reload()
    await button('Сверки')
    await button('Обновить сверки')
    await page.getByRole('button', { name: /Карточка/ }).click()
    const expected = inclusion === 'included' ? [16,14,4,2] : inclusion === 'not_included' ? [15,14,4,1] : [17,15,3,0]
    const [physical,reserved,,free] = expected
    await page.getByText('Склад ' + physical + ' · резерв ' + reserved + ' · доступно ' + free, { exact: true }).waitFor()
    assert.equal(await page.locator('.reconciliation form').count(), 0)
    return expected
  })
}
