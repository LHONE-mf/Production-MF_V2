import { readFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { checkServerIdentity } from 'node:tls'

const [caFile, port] = process.argv.slice(2)
const ca = readFileSync(caFile)
let materialPostsReceived = 0
let queueReads = 0
let measurementReads = 0
const committed = Promise.withResolvers()
const leaveScreen = Promise.withResolvers()
const lostConsumption = new Set()
const attempts = { 'Проверка порядка': [], 'Отзыв участка': [], 'Запрос материалов': [], criticalContext: [], criticalCheck: [], criticalConfirm: [], measurement: [], consumption: [], remaining: [] }

// Only this isolated test listener can hold a receipt after the real server commits it.
createServer({ cert: readFileSync(process.env.TLS_CERT_FILE), key: readFileSync(process.env.TLS_KEY_FILE) }, async (incoming, outgoing) => {
  if (incoming.url === '/api/v1/__remaining_committed') {
    await committed.promise
    outgoing.end('{}')
    return
  }
  if (incoming.url === '/api/v1/__remaining_release') {
    leaveScreen.resolve()
    outgoing.end('{}')
    return
  }
  if (incoming.url === '/api/v1/__queue_probe') {
    outgoing.setHeader('Content-Type', 'application/json')
    outgoing.end(JSON.stringify({ ...attempts, materialPostsReceived, queueReads, measurementReads }))
    return
  }
  // Opening the form succeeds. Only the first pre-submit check is unavailable.
  if (incoming.method === 'GET' && incoming.url.endsWith('/measurements') && ++measurementReads === 2) {
    outgoing.writeHead(503, { 'Content-Type': 'application/json' })
    outgoing.end(JSON.stringify({ code: 'storage_unavailable', message: 'Сервис временно недоступен' }))
    return
  }
  const queueMove = incoming.method === 'PATCH' && /^\/api\/v1\/operations\/[a-f0-9-]+\/queue$/.test(incoming.url)
  const materialRequest = incoming.method === 'POST' &&
    /^\/api\/v1\/production-orders\/[a-f0-9-]+\/material-request$/.test(incoming.url)
  const critical = incoming.method === 'POST' && incoming.url.match(/^\/api\/v1\/operations\/[a-f0-9-]+\/critical-start(\/confirm)?(\?recover=true)?$/)
  const measurement = incoming.method === 'POST' && incoming.url.endsWith('/measurements')
  const consumption = incoming.method === 'POST' && incoming.url.endsWith('/mixing-inputs/consume')
  const remaining = incoming.method === 'POST' && incoming.url.endsWith('/mixing-inputs/confirm-remaining')
  if (materialRequest) materialPostsReceived += 1
  const capture = materialRequest || critical || measurement || consumption || remaining
  const chunks = []
  if (queueMove || capture) for await (const chunk of incoming) chunks.push(chunk)
  const body = queueMove || capture ? Buffer.concat(chunks) : null
  const reason = remaining ? 'remaining' : consumption ? 'consumption' : measurement ? 'measurement' : critical ? (critical[1] ? "criticalConfirm" : "criticalCheck") : materialRequest ? "Запрос материалов" : queueMove ? JSON.parse(body).reason : null
  const tracked = Object.hasOwn(attempts, reason) ? attempts[reason] : null
  if (queueMove) process.stdout.write(`Queue request: ${JSON.stringify(reason)}\n`)
  const upstream = request({ host: '127.0.0.1', port: Number(process.env.PORT), method: incoming.method,
    path: incoming.url, headers: incoming.headers, ca,
    checkServerIdentity: (_, cert) => checkServerIdentity('10.0.2.2', cert) }, response => {
    if (incoming.method === 'GET' && incoming.url.startsWith('/api/v1/operations?workshopId=') && response.statusCode === 200) {
      queueReads += 1
    }
    if (incoming.method === 'GET' && incoming.url.endsWith('/critical-start')) {
      attempts.criticalContext.push({ status: response.statusCode, path: incoming.url })
      process.stdout.write(`Queue receipt criticalContext: ${response.statusCode}\n`)
    }
    if (lostConsumption.has('preparation') && incoming.method === 'GET') {
      if (incoming.url.startsWith('/api/v1/sync/regular?cursor=') && response.statusCode === 409) {
        process.stdout.write('T09 regular 409\n')
      }
      if (incoming.url === '/api/v1/sync/snapshot') process.stdout.write(`T09 snapshot ${response.statusCode}\n`)
    }
    if (tracked === null) {
      outgoing.writeHead(response.statusCode, response.headers)
      response.pipe(outgoing)
      return
    }
    const reply = []
    response.on('data', chunk => reply.push(chunk))
    response.on('end', async () => {
      process.stdout.write(`Queue receipt ${reason}: ${response.statusCode}\n`)
      const receipt = Buffer.concat(reply)
      tracked.push({ key: incoming.headers['idempotency-key'], revision: incoming.headers['x-queue-revision'],
        path: incoming.url, body: body.toString(), status: response.statusCode, waiting: !outgoing.destroyed, ...(capture && { receipt: receipt.toString() }) })
      // Hold the real zero confirmation until the operator has left the queue.
      if (remaining && response.statusCode === 201 && tracked.length === 1 && !JSON.parse(body).remeasured) {
        committed.resolve()
        await leaveScreen.promise
      }
      // Drop the first committed reply for each mode, never the manual replay.
      const draw = consumption && JSON.parse(body)
      const mode = consumption && (draw.lossReason ? 'preparation' : Object.hasOwn(draw, 'expectedReservedRemaining') ? 'partial' : 'full')
      if (remaining && response.statusCode === 201 && JSON.parse(body).remeasured &&
          tracked.filter(entry => entry.key === incoming.headers['idempotency-key']).length === 1) {
        outgoing.destroy()
        return
      }
      if (((measurement && tracked.length === 2) || (consumption && !lostConsumption.has(mode))) && response.statusCode === 201) {
        if (consumption) lostConsumption.add(mode)
        outgoing.destroy()
        return
      }
      if (critical && tracked.length === 1 && response.statusCode === 200) {
        outgoing.destroy()
        return
      }
      if (tracked.length === 1 && response.statusCode === (materialRequest ? 201 : 200)) return
      outgoing.writeHead(response.statusCode, response.headers)
      outgoing.end(receipt)
    })
  })
  upstream.on('error', error => {
    if (queueMove) process.stderr.write(`Queue upstream: ${error.code}\n`)
    outgoing.destroy()
  })
  if (body) upstream.end(body)
  else incoming.pipe(upstream)
}).listen(Number(port), '127.0.0.1')
