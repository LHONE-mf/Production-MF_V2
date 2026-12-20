import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { connect, migrate } from '../../server/dist/db.js'

const state = process.argv[2]
assert.match(state, /^\/tmp\/mf-tab\.[a-zA-Z0-9]{8}$/)
const origin = 'https://10.0.2.2:38473'
const url = user => 'postgres://' + user + '@localhost/postgres?host=' + state
const owner = connect(url('fixture'))
const db = connect(url('mf_tab'))
const signingSecret = randomBytes(48)
async function start(root) {
  const { buildApp } = await import(root + '/server/dist/app.js')
  const app = await buildApp({
    db, environment: 'test', webOrigin: origin, signingSecret, webRoot: root + '/web/dist',
    https: { key: readFileSync(state + '/key'), cert: readFileSync(state + '/cert'), minVersion: 'TLSv1.2' },
  })
  await app.listen({ host: '127.0.0.1', port: 38473 })
  return app
}

let app, browser
try {
  await owner.query('CREATE ROLE mf_tab LOGIN')
  await migrate(owner, 'test', 'mf_tab')
  assert.deepEqual((await db.query(`
    SELECT current_user FROM pg_roles WHERE rolname=current_user AND NOT
    (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)
  `)).rows, [{ current_user: 'mf_tab' }])
  const fixture = JSON.parse(execFileSync('node', ['.github/checks/c216-android-queue-fixture.mjs'], {
    env: { ...process.env, WEB_ORIGIN: origin, MIGRATION_DATABASE_URL: url('fixture') },
  }))
  app = await start(state + '/old')
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || '/usr/bin/chromium',
    args: ['--host-resolver-rules=MAP 10.0.2.2 127.0.0.1', '--no-proxy-server'],
  })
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

  // Use the browser's authenticated HTTPS session for setup and independent reads.
  let csrf
  const api = (path, body) => page.evaluate(async ({ path, body, csrf }) => {
    const method = body ? 'POST' : 'GET'
    const headers = { 'X-MF-Draft-Plan': '3' }
    if (body) Object.assign(headers, {
      'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Idempotency-Key': crypto.randomUUID(),
    })
    const response = await fetch('/api/v1' + path, { method, headers, body: JSON.stringify(body), cache: 'no-store' })
    if (!response.ok) throw Error(path + ' ' + response.status + ' ' + (await response.json()).message)
    if (response.status !== 204) return response.json()
  }, { path, body, csrf })
  csrf = (await api('/auth/session')).csrfToken
  const catalog = (await api('/items')).items
  const item = sku => catalog.find(row => row.sku === sku).itemId
  const materials = [{ itemId: item('R0'), quantityPerBatch: '100', preparationRequired: true }]
  const cards = '/production-orders/tech-cards'
  const cardId = randomUUID()
  const reason = 'Учебная рецептура'
  const { versionId } = await api(cards, { cardId, code: 'TEST', reason, requirements: {
    materials, stageDependencies: [], recipeBasis: { mass: '1', unit: 'kg' },
    applicability: { product: 'Изделие', format: 'Образец', resultKind: 'finished',
      itemId: item('F') },
    operations: [{ stage: 'Замес', critical: true, requirements: 'Учебная стадия' }],
    criteria: [{ field: 'Проба', unit: 'шт', comparison: 'equal', value: '1', method: 'Учебный метод' }],
  } })
  await api(cards + '/' + cardId + '/versions/' + versionId + '/decision', { action: 'publish', reason })
  await click('Выйти')
  await login('queue-tech')
  assert.equal((await api('/auth/session')).role, 'technologist')
  const readCard = async () => (await api(cards)).cards.find(card => card.cardId === cardId)
  const original = await readCard()
  assert.equal(original.defaultPublishedVersionId, versionId)
  assert.equal(original.versions.length, 1)
  assert.deepEqual(original.versions[0].requirements.materials, materials)
  await click('Техкарты')
  await click('Подготовить новую версию')
  const choice = page.locator('form.inline-form').getByRole('combobox', { name: 'Номенклатура', exact: true })
  assert.equal(await choice.inputValue(), item('R0'))
  const editor = await choice.elementHandle()

  // Replace the listener, keeping the open document, session and database.
  await app.close()
  app = await start(process.cwd())
  await choice.selectOption(item('R1'))
  await page.getByLabel('Причина изменения').fill('Замена материала')
  assert.ok(await editor.evaluate(el => el.isConnected))
  const versionsUrl = origin + '/api/v1' + cards + '/' + cardId + '/versions'
  const sent = page.waitForResponse(versionsUrl)
  await click('Сохранить черновик')
  const response = await sent
  const body = response.request().postDataJSON()
  assert.equal(response.request().method(), 'POST')
  assert.equal(body.baseVersionId, versionId)
  assert.equal(Object.hasOwn(body, 'preparationChanges'), false)
  assert.deepEqual(body.requirements.materials, [{ itemId: item('R1'), quantityPerBatch: '100', preparationRequired: true }])
  assert.equal(response.status(), 400)
  const message = 'Явно подтвердите изменение подготовки материала'
  assert.deepEqual(await response.json(), { code: 'invalid_request', message })
  await page.getByText(message, { exact: true }).waitFor()
  assert.deepEqual(await readCard(), original)
  console.log('Legacy tab HTTPS / restricted PG: R0 -> R1 with true, 400 invalid_request, published card and history unchanged')

  // Correct the rejected edit in the same legacy form. Only the norm changes.
  await choice.selectOption(item('R0'))
  await page.getByLabel('Количество материала на базовую массу').fill('101')
  const revisionReason = 'Уточнение нормы'
  await page.getByLabel('Причина изменения').fill(revisionReason)
  assert.ok(await editor.evaluate(el => el.isConnected))
  const saving = page.waitForResponse(versionsUrl)
  await click('Сохранить черновик')
  const saved = await saving
  const revision = saved.request().postDataJSON()
  const expected = [{ itemId: item('R0'), quantityPerBatch: '101', preparationRequired: true }]
  assert.equal(saved.request().method(), 'POST')
  assert.equal(revision.baseVersionId, versionId)
  assert.equal(Object.hasOwn(revision, 'preparationChanges'), false)
  assert.deepEqual(revision.requirements.materials, expected)
  assert.equal(saved.status(), 200)
  const receipt = await saved.json()
  assert.equal(receipt.status, 'draft')
  const card = await readCard()
  assert.equal(card.versions.length, 2)
  const [draft, published] = card.versions
  assert.deepEqual(published, original.versions[0])
  assert.equal(card.defaultPublishedVersionId, versionId)
  assert.equal(card.headVersionId, receipt.versionId)
  assert.equal(draft.versionId, receipt.versionId)
  assert.equal(draft.version, published.version + 1)
  assert.equal(draft.baseVersionId, versionId)
  assert.equal(draft.status, 'draft')
  assert.equal(draft.reason, revisionReason)
  assert.deepEqual(draft.requirements.materials, expected)
  const author = await db.query(
    "SELECT id FROM employees WHERE org_id=$1 AND login='queue-tech' AND role='technologist'", [fixture.organizationId])
  assert.deepEqual(author.rows, [{ id: draft.authorId }])
  console.log('Same legacy tab: R0 norm 100 -> 101, true preserved, one technologist draft, published history unchanged')
} finally {
  await browser?.close()
  await app?.close()
  await db.end()
  await owner.end()
}
