// Run on loopback HTTPS Test with synthetic warehouse accounts, a saved request and an available whole package.
// C218_RECEIPT_FIXTURE is JSON: {origin,certificate,browser,database,requestLabel,packageCode,
//   author:{organizationId,login,password}, colleague:{organizationId,login,password}, foreign:{organizationId,login,password}}.
// The database login only needs read access. Test setup must make the colleague a distinct warehouse employee.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'

const config = JSON.parse(process.env.C218_RECEIPT_FIXTURE ?? '{}')
const origin = new URL(config.origin)
const db = new URL(config.database)
assert.equal(origin.protocol, 'https:')
assert.equal(origin.hostname, '127.0.0.1')
assert.equal(db.hostname, '127.0.0.1')
assert.equal(config.author.organizationId, config.colleague.organizationId)
assert.notEqual(config.author.login, config.colleague.login)
assert.notEqual(config.author.organizationId, config.foreign.organizationId)
assert.ok(config.requestLabel && config.packageCode)
const ca = await readFile(config.certificate)
const environment = await new Promise((resolve, reject) => {
  get(new URL('/api/v1/environment', origin), { ca }, async response => {
    try { resolve(JSON.parse(Buffer.concat(await Array.fromAsync(response)).toString())) } catch (error) { reject(error) }
  }).on('error', reject)
})
assert.equal(environment.environment, 'test')

const database = new pg.Client(config.database)
await database.connect()
const { rows: [installation] } = await database.query('SELECT environment FROM app_installation')
assert.equal(installation.environment, 'test')
const pin = createHash('sha256').update(new X509Certificate(ca).publicKey.export({ format: 'der', type: 'spki' })).digest('base64')
const profile = await mkdtemp(join(tmpdir(), 'mf-warehouse-receipt-'))
const browser = spawn(config.browser, ['--headless', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
  '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--ignore-certificate-errors-spki-list=' + pin, 'about:blank'], { stdio: 'ignore' })
let ws
try {
  async function poll(probe, label) {
    for (let attempt = 0; attempt < 150; attempt++) {
      const value = await probe()
      if (value) return value
      await delay(100)
    }
    throw new Error('Timed out: ' + label)
  }
  const port = await poll(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null), 'browser port')
  const pages = await fetch('http://127.0.0.1:' + port.split('\n')[0] + '/json/list').then(response => response.json())
  ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let sequence = 0
  let sent = 0
  let pageLoads = 0
  const waiting = new Map()
  const paused = []
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.method === 'Page.loadEventFired') pageLoads++
    if (message.method === 'Network.requestWillBeSent') {
      const { url, method } = message.params.request
      if (method === 'POST' && url.endsWith('/dispatches')) sent++
    }
    if (message.method === 'Fetch.requestPaused') paused.push(message.params)
    const pending = waiting.get(message.id)
    if (pending) {
      waiting.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message))
      else pending.resolve(message.result)
    }
  })
  function command(method, params = {}) {
    return new Promise((resolve, reject) => {
      waiting.set(++sequence, { resolve, reject })
      ws.send(JSON.stringify({ id: sequence, method, params }))
    })
  }
  async function evaluate(expression) {
    const result = await command('Runtime.evaluate', { expression, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const form = 'document.querySelector(\'[name="organizationId"]\')?.form'
  async function login(account) {
    await poll(() => evaluate('Boolean(' + form + ')'), 'login form')
    await evaluate('(()=>{const f=' + form + ';for(const [k,v] of Object.entries(' + JSON.stringify(account)
      + '))f.elements[k].value=v;f.requestSubmit()})()')
  }
  const card = '[...document.querySelectorAll("details")].find(d=>d.querySelector("summary")?.textContent.includes('
    + JSON.stringify(config.requestLabel) + '))'
  async function button(label, root = 'document') {
    const find = '[...(' + root + ').querySelectorAll("button")].find(b=>b.textContent.trim()===' + JSON.stringify(label) + ')'
    await poll(() => evaluate('Boolean((' + find + ') && !(' + find + ').disabled)'), label)
    await evaluate('(' + find + ').click()')
  }
  const cardVisible = () => poll(() => evaluate('Boolean(' + card + ')'), 'request card')
  const contains = text => evaluate('document.body.innerText.includes(' + JSON.stringify(text) + ')')
  const receiptVisible = () => evaluate('Boolean((' + card + ')?.open && [...(' + card + ').querySelectorAll("[role=status]")]'
    + '.some(p=>p.textContent.includes("Отправлено на участок")&&p.textContent.includes(' + JSON.stringify(config.packageCode) + ')))')
  const toggle = () => evaluate('(' + card + ').querySelector("summary").click()')
  const intercept = () => command('Fetch.enable', { patterns: [{ urlPattern: '*/dispatches', requestStage: 'Response' }] })
  async function nextPaused(method) {
    return poll(() => {
      const index = paused.findIndex(row => row.request.method === method && row.responseStatusCode)
      return index >= 0 ? paused.splice(index, 1)[0] : null
    }, method + ' response interception')
  }
  async function verifyLedger(receipt) {
    const { rows: [result] } = await database.query(
      "SELECT count(DISTINCT t.id)::int AS transfers,count(m.id)::int AS movements FROM transfers t " +
      "JOIN stock_positions p ON (p.org_id,p.id)=(t.org_id,t.source_position_id) " +
      "LEFT JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(t.org_id,t.id,t.source_position_id) " +
      "AND m.kind='warehouse_dispatch' WHERE (t.org_id,t.operation_id,p.handling_unit_id)=($1,$2,$3)",
      [config.author.organizationId, receipt.operationId, receipt.transfers[0].handlingUnitId],
    )
    assert.deepEqual(result, { transfers: 1, movements: 1 })
  }

  await command('Network.enable')
  await command('Page.enable')
  await command('Page.navigate', { url: origin.origin })
  await login(config.author)
  await cardVisible()
  await toggle()
  await button('Подобрать упаковки', card)
  const togglePackage = '[...(' + card + ').querySelectorAll("label")].find(label=>label.textContent.trim().startsWith('
    + JSON.stringify(config.packageCode) + '))?.querySelector("input")'
  await poll(() => evaluate('Boolean(' + togglePackage + ')'), 'available package')
  await evaluate('(' + togglePackage + ').click()')
  await intercept()
  await button('Подтвердить отправку', card)
  const lost = await nextPaused('POST')
  assert.equal(lost.responseStatusCode, 201)
  const { body, base64Encoded } = await command('Fetch.getResponseBody', { requestId: lost.requestId })
  const receipt = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString() : body)
  assert.equal(receipt.transfers.length, 1)
  assert.equal(receipt.transfers[0].packageCode, config.packageCode)
  await verifyLedger(receipt)
  await command('Fetch.failRequest', { requestId: lost.requestId, errorReason: 'Failed' })
  await command('Fetch.disable')
  await poll(() => contains('Ответ об отправке не получен'), 'lost response state')
  await toggle()
  await toggle()
  await poll(receiptVisible, 'receipt after reopening')
  const previousLoad = pageLoads
  await command('Page.reload', { ignoreCache: true })
  await poll(() => pageLoads > previousLoad, 'new document')
  await cardVisible()
  await intercept()
  await toggle()
  const restored = await nextPaused('GET')
  const restoredBody = await command('Fetch.getResponseBody', { requestId: restored.requestId })
  const restoredJson = JSON.parse(restoredBody.base64Encoded ? Buffer.from(restoredBody.body, 'base64').toString() : restoredBody.body)
  assert.deepEqual(restoredJson, { receipts: [receipt] })
  await command('Fetch.continueResponse', { requestId: restored.requestId })
  await command('Fetch.disable')
  await poll(receiptVisible, 'receipt after page reload')
  assert.equal(sent, 1)

  const changed = await command('Runtime.evaluate', {
    expression: 'fetch("/api/v1/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify('
      + JSON.stringify(config.author) + ')}).then(r=>r.status)', awaitPromise: true, returnByValue: true,
  })
  assert.equal(changed.result.value, 200)
  await intercept()
  await toggle()
  await toggle()
  const stale = await nextPaused('GET')
  assert.equal(stale.responseStatusCode, 403)
  await command('Fetch.continueResponse', { requestId: stale.requestId })
  await command('Fetch.disable')
  await poll(() => contains('Не удалось прочитать квитанции'), 'stale document refused')
  assert.equal(await receiptVisible(), false)
  const beforeRenewal = pageLoads
  await command('Page.reload', { ignoreCache: true })
  await poll(() => pageLoads > beforeRenewal, 'renewed session document')
  await cardVisible()

  await intercept()
  await toggle()
  const previous = await nextPaused('GET')
  assert.equal(previous.responseStatusCode, 200)
  await button('Выйти')
  await command('Fetch.continueResponse', { requestId: previous.requestId }).catch(() => {})
  await command('Fetch.disable')
  await login(config.colleague)
  await cardVisible()
  await intercept()
  await toggle()
  const colleague = await nextPaused('GET')
  const colleagueBody = await command('Fetch.getResponseBody', { requestId: colleague.requestId })
  assert.deepEqual(JSON.parse(colleagueBody.base64Encoded ? Buffer.from(colleagueBody.body, 'base64').toString() : colleagueBody.body),
    { receipts: [] })
  await command('Fetch.continueResponse', { requestId: colleague.requestId })
  await command('Fetch.disable')
  assert.equal(await receiptVisible(), false)
  await button('Выйти')
  await login(config.foreign)
  await poll(() => contains('Запросов материалов пока нет.'), 'isolated organization')
  assert.equal(sent, 1)
  await verifyLedger(receipt)
  console.log('201 recorded before response loss; original receipt recovered after reopen and reload; stale session, colleague and foreign organization isolated; one POST, one transfer, one movement.')
} finally {
  ws?.close()
  browser.kill()
  await database.end()
  await rm(profile, { recursive: true, force: true, maxRetries: 2 })
}
