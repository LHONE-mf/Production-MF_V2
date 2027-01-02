import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

const { org, officeOrigin, operation, qa, value, author } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
assert.equal(process.env.APP_ENV, 'test')
assert.equal(officeOrigin, 'https://10.0.2.2:3443')
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN,
  args: ['--host-resolver-rules=MAP 10.0.2.2 127.0.0.1', '--no-proxy-server'] })
try {
  const page = await browser.newPage()
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const login = async (login, password) => {
    await page.goto(officeOrigin)
    await page.locator('[name=organizationId]').fill(org)
    await page.locator('[name=login]').fill(login)
    await page.locator('[name=password]').fill(password)
    await click('Войти')
  }
  async function submit(name, suffix, status = 201) {
    const response = page.waitForResponse(officeOrigin + '/api/v1/operations/' + operation + suffix)
    page.once('dialog', dialog => dialog.accept())
    await click(name)
    const result = await response
    assert.equal(result.status(), status)
    return result.json()
  }
  await login('chief', 'Chief-Locally-Set')
  const review = page.waitForResponse(officeOrigin + '/api/v1/production-quality/density')
  await click('Исправления плотности')
  const { outputs: [row] } = await (await review).json()
  const { hash, body } = row.density.proposal
  assert.deepEqual([body.authorId, body.oldValue, body.newValue, body.reason], [author, '1.01', value, 'Ошибка переноса'])
  async function stock(available, reason) {
    const [item] = await page.evaluate(async lot => (await fetch('/api/v1/inventory?lotId=' + lot)).json(), row.source.outputLotId)
    assert.deepEqual([item.positionId, item.physicalQuantity, item.unit, item.availableQuantity, item.qualityReason],
      [row.positionId, '1000', 'g', available, reason])
  }
  await page.getByText('Плотность 1.01 → ' + value, { exact: false }).waitFor()
  await page.getByText('Причина · Ошибка переноса').waitFor()
  await stock('0', 'production_pending')
  const approval = await submit('Утвердить исправление', '/density')
  assert.deepEqual([approval.proposalId, approval.proposalHash], [body.eventId, hash])
  await stock('0', 'production_pending')
  await click('Выйти')
  await page.locator('[name=login]').waitFor()
  await login(qa, 'Synthetic-Transfer-Receipt')
  await click('Производственный контроль')
  await page.getByText('Факт ' + value, { exact: false }).waitFor()
  const negative = value === '0.777'
  await page.getByLabel('Основание решения').fill('Контроль плотности')
  const decide = async (choice, status) => {
    await page.getByLabel('Заключение').selectOption(choice)
    return submit('Проверить решение', '/production-quality', status)
  }
  if (negative) {
    assert.equal((await decide('positive', 409)).code, 'invalid_request')
    await stock('0', 'production_pending')
    await page.getByText('Критерий ОТК не выполнен', { exact: false }).waitFor()
    await click('Обновить выходы')
    await page.getByLabel('Основание решения').fill('Контроль плотности')
  }
  const conclusion = negative ? 'negative' : 'positive'
  const decision = await decide(conclusion, 201)
  assert.deepEqual([decision.densityApprovalId, decision.conclusion], [approval.eventId, conclusion])
  await stock(negative ? '0' : '1000', negative ? 'production_negative' : null)
  console.log('Chromium §24.3', conclusion, '1000 g, exact approval, separate QC')
} finally {
  await browser.close()
}
