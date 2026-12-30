import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'

export async function chiefRoute(origin, organizationId, password, inclusion) {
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
    await page.getByRole('button', { name: /Новый замер/ }).click()
    async function confirm(name) {
      await page.getByLabel('Основание').fill('Сверены оригиналы, журнал и остатки упаковки')
      await page.getByRole('checkbox').check()
      const response = page.waitForResponse(r => r.url().endsWith('/sync/events') && r.request().method() === 'POST')
      await button(name)
      const ack = await response
      assert.equal(ack.status(), 200, await ack.text())
      assert.equal((await ack.json()).processingStatus, 'applied')
    }
    await confirm('Подтвердить документ')
    await page.getByLabel('Поздний расход').selectOption({ index: 1 })
    await page.getByLabel('Проверки и доказательства').fill('Журнал и весы')
    await page.getByLabel('Качество и прослеживаемость').fill(inclusion === 'physical_check_required' ? 'Нужна проверка' : 'Влияние исключено')
    await page.getByLabel('Вывод').selectOption(inclusion)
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
  } finally { await browser.close() }
}
