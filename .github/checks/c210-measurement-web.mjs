import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

const fixture = JSON.parse(readFileSync(process.argv[2], 'utf8'))
assert.equal(process.env.APP_ENV, 'test')
assert.match(fixture.origin, /^https:\/\/10\.0\.2\.2:\d+$/)
const browser = await chromium.launch({
  executablePath: process.argv[3],
  env: { HOME: process.env.HOME, PATH: process.env.PATH },
  args: ['--host-resolver-rules=MAP 10.0.2.2 127.0.0.1', '--no-proxy-server'],
})
try {
  const page = await browser.newPage()
  const button = name => page.getByRole('button', { name, exact: true })
  await page.goto(fixture.origin)
  await page.locator('[name=organizationId]').fill(fixture.organizationId)
  await page.locator('[name=login]').fill('queue-chief')
  await page.locator('[name=password]').fill(fixture.password)
  await button('Войти').click()
  await button('ПЗ').click()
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
} finally {
  await browser.close()
}
