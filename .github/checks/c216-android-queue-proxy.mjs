import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { checkServerIdentity } from 'node:tls'

const [caFile, port, receiptKeys] = process.argv.slice(2)
const followFile = process.argv[6]
const preparationOnly = process.argv[5] === '--preparation'
let loseInput = preparationOnly ? null : process.argv[5]
let loseDamage = true
let loseRestrictedScan = true
const outputKeys = []
const ca = readFileSync(caFile)
// Separate listener lifetime for the two-draft API 35 test. Never log cursors or envelopes.
const t13 = process.env.MF_T13 === '1'
let ackPhase = null
const pulls = []
const regularAcks = []
const ackArrived = Promise.withResolvers()
const forwardAck = Promise.withResolvers()

async function sendRegular(response, outgoing, path) {
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const packet = JSON.parse(bytes)
  pulls.push({ path, packet })
  outgoing.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes.length, Connection: 'close' })
  if (!ackPhase && pulls.length === 1) {
    // Flush one entire change and part of the second, retaining the actual full Content-Length.
    const second = bytes.indexOf(JSON.stringify(packet.changes[1]))
    if (second <= 0 || !bytes.subarray(0, second).includes(JSON.stringify(packet.changes[0]))) {
      throw new Error('Expected two ordered changes')
    }
    outgoing.write(bytes.subarray(0, second + 8), () => outgoing.socket.end())
    return
  }
  outgoing.end(bytes)
}

// Only armed by the isolated supplier upload. Record successful critical replies and request arrivals.
let priority
const heldPart = Promise.withResolvers()
let partReply

let materialPostsReceived = 0
let queueReads = 0
let measurementReads = 0
let submissionPosts = 0
let preparationPostsReceived = 0
const recoveryTrace = []
let preflight = null
const submissionCommitted = Promise.withResolvers()
const committed = Promise.withResolvers()
const leaveScreen = Promise.withResolvers()
const lostConsumption = new Set()
const attempts = { 'Проверка порядка': [], 'Отзыв участка': [], 'Запрос материалов': [], criticalContext: [], criticalCheck: [], criticalConfirm: [], measurement: [], consumption: [], followDraw: [], remaining: [], preparation: [], submission: [], closing: [], qc: [], density: [] }

// Only this isolated test listener can hold a receipt after the real server commits it.
createServer({ cert: readFileSync(process.env.TLS_CERT_FILE), key: readFileSync(process.env.TLS_KEY_FILE) }, async (incoming, outgoing) => {
  if (incoming.url === '/api/v1/__priority/start') {
    priority = []
    outgoing.end('{}')
    return
  }
  if (incoming.url === '/api/v1/__priority/held') {
    await heldPart.promise
    outgoing.end('{}')
    return
  }
  if (incoming.url === '/api/v1/__priority/end') {
    outgoing.end(JSON.stringify({ order: priority.join(',') }))
    priority = undefined
    return
  }
  const file = priority && incoming.url.match(/\/files\/[a-f0-9-]+(?:\/parts\/(\d+)|\/(verify))?$/)
  if (file) priority.push(file[1] ?? file[2] ?? 'manifest')
  if (priority && incoming.url === '/api/v1/sync/events') priority.push('event')
  if (t13 && incoming.method === 'POST' && /^\/api\/v1\/__ack_phase\/(request|response|retry|next)$/.test(incoming.url)) {
    ackPhase = incoming.url.split('/').at(-1)
    pulls.length = regularAcks.length = 0
    outgoing.end('{}')
    return
  }
  if (t13 && incoming.url === '/api/v1/__pull_ack') {
    await ackArrived.promise
    outgoing.end('{}')
    return
  }
  if (t13 && incoming.url === '/api/v1/__pull_probe') {
    if (incoming.method === 'POST') forwardAck.resolve()
    outgoing.end(JSON.stringify({ pulls, regularAcks }))
    return
  }
  if (incoming.url === '/api/v1/__submission_committed') {
    const held = await submissionCommitted.promise
    outgoing.end(JSON.stringify({ held: !held.destroyed && !held.headersSent }))
    return
  }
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
  if (incoming.url === '/api/v1/__preparation_preflight') {
    preflight = []
    outgoing.end('{}')
    return
  }
  if (incoming.url === '/api/v1/__queue_probe') {
    outgoing.setHeader('Content-Type', 'application/json')
    outgoing.end(JSON.stringify({ ...attempts, outputKeys, preflight, recoveryTrace, submissionPosts, preparationPostsReceived, materialPostsReceived, queueReads, measurementReads }))
    return
  }
  // Opening the form succeeds. Only the first pre-submit check is unavailable.
  if (incoming.method === 'GET' && incoming.url.endsWith('/measurements') && ++measurementReads === 2 && !preparationOnly) {
    outgoing.writeHead(503, { 'Content-Type': 'application/json' })
    outgoing.end(JSON.stringify({ code: 'storage_unavailable', message: 'Сервис временно недоступен' }))
    return
  }
  // Observe the key generated by the actual button without changing the forwarded request.
  const transfer = incoming.url.match(/^\/api\/v1\/inventory\/warehouse-transfers\/([a-f0-9-]+)\/receipts$/)
  if (receiptKeys && transfer && incoming.method === 'POST') {
    appendFileSync(receiptKeys, transfer[1] + ' ' + incoming.headers['idempotency-key'] + '\n')
  }
  const outputDamage = incoming.url === '/api/v1/inventory/output-damage' && incoming.method === 'POST'
  if (outputDamage) outputKeys.push(incoming.headers['idempotency-key'])
  const queueMove = incoming.method === 'PATCH' && /^\/api\/v1\/operations\/[a-f0-9-]+\/queue$/.test(incoming.url)
  const materialPath = /^\/api\/v1\/production-orders\/[a-f0-9-]+\/material-request$/.test(incoming.url)
  const materialRequest = incoming.method === 'POST' && materialPath
  const stage = materialPath ? 'request' : incoming.url.startsWith('/api/v1/operations?workshopId=') ? 'queue'
    : incoming.url === '/api/v1/environment' ? 'environment' : incoming.url === '/api/v1/me' ? 'profile' : null
  if (stage) {
    const trace = status => console.log('Material form', stage, incoming.method, status, new Date().toISOString())
    trace('start')
    outgoing.once('close', () => trace(outgoing.writableFinished ? outgoing.statusCode : 'aborted'))
  }
  const critical = incoming.method === 'POST' && incoming.url.match(/^\/api\/v1\/operations\/[a-f0-9-]+\/critical-start(\/confirm)?(\?recover=true)?$/)
  const measurement = incoming.method === 'POST' && incoming.url.endsWith('/measurements')
  const consumption = incoming.method === 'POST' && incoming.url.endsWith('/mixing-inputs/consume')
  const remaining = incoming.method === 'POST' && incoming.url.endsWith('/mixing-inputs/confirm-remaining')
  const preparation = incoming.method === 'POST' && incoming.url.endsWith('/mixing-preparations')
  if (preparation) {
    preparationPostsReceived++
    preflight?.push('POST')
  }
  const batchRead = incoming.method === 'GET' && incoming.url.endsWith('/mixing-preparations')
  if (batchRead && preflight?.length === 0) {
    preflight.push('batch 503')
    outgoing.writeHead(503, { 'Content-Type': 'application/json' })
    outgoing.end(JSON.stringify({ code: 'storage_unavailable', message: 'Проверка подготовки временно недоступна' }))
    return
  }
  const density = incoming.method === 'POST' && incoming.url.endsWith('/density')
  const qc = incoming.method === 'POST' && incoming.url.endsWith('/production-quality')
  const closing = incoming.method === 'POST' && incoming.url.endsWith('/close')
  const submission = incoming.method === 'POST' && incoming.url.endsWith('/mixing-submissions')
  if (submission) submissionPosts += 1
  if (materialRequest) materialPostsReceived += 1
  const ack = t13 && incoming.method === 'POST' && incoming.url === '/api/v1/sync/ack'
  const capture = density || qc || closing || ack || materialRequest || critical || measurement || consumption || remaining || preparation || submission
  const chunks = []
  if (queueMove || capture) for await (const chunk of incoming) chunks.push(chunk)
  const body = queueMove || capture ? Buffer.concat(chunks) : null
  const syncAck = ack ? JSON.parse(body) : null
  if (syncAck?.stream === 'regular') {
    regularAcks.push(syncAck)
    if (ackPhase === 'request' && regularAcks.length === 1) {
      syncAck.dropped = 'request'
      outgoing.destroy()
      return
    }
    if (!ackPhase && pulls.length === 2) {
      ackArrived.resolve()
      await forwardAck.promise
    }
  }
  const reason = density ? 'density' : qc ? 'qc' : closing ? 'closing' : preparation ? 'preparation' : submission ? 'submission' : remaining ? 'remaining' : consumption ? 'consumption' : measurement ? 'measurement' : critical ? (critical[1] ? "criticalConfirm" : "criticalCheck") : materialRequest ? "Запрос материалов" : queueMove ? JSON.parse(body).reason : null
  // The next mix runs on a restored branch. Keep its receipts out of the source mix's probe.
  const followDraw = consumption && followFile && existsSync(followFile) &&
    incoming.url === `/api/v1/operations/${JSON.parse(readFileSync(followFile, 'utf8')).competing.operationId}/mixing-inputs/consume`
  const tracked = followDraw ? attempts.followDraw : Object.hasOwn(attempts, reason) ? attempts[reason] : null
  if (queueMove) process.stdout.write(`Queue request: ${JSON.stringify(reason)}\n`)
  // This proxy outlives the source server. Use fresh upstream sockets for the restored
  // submission and its two preflight reads. Record stages only, never tokens or originals.
  const recovery = attempts.submission.length >= 2 && attempts.submission.length < 5 &&
    (submission ? 'POST' : incoming.url === '/api/v1/environment' ? 'environment'
      : incoming.url.endsWith('/measurements') && incoming.method === 'GET' ? 'journal' : null)
  if (recovery) recoveryTrace.push(recovery)
  const preparationCheck = preflight && (preparation || batchRead ||
    incoming.url.endsWith('/mixing-inputs') || incoming.url === '/api/v1/environment')
  const upstream = request({ host: '127.0.0.1', port: Number(process.env.PORT), method: incoming.method,
    ...((recovery || preparationCheck) && { agent: false }),
    path: incoming.url, headers: incoming.headers, ca,
    checkServerIdentity: (_, cert) => checkServerIdentity('10.0.2.2', cert) }, response => {
    if (recovery) recoveryTrace.push(recovery + ' ' + response.statusCode)
    const enrollment = incoming.url === '/api/v1/devices' && incoming.method === 'POST'
    if (loseInput && (incoming.url.split('?')[0] === '/api/v1/sync/critical' || incoming.url === '/api/v1/auth/offline-permit')) {
      const stage = incoming.method === 'GET' ? 'critical' : 'permit'
      process.stdout.write(`T15 HTTP ${new Date().toISOString()} ${incoming.method} ${stage} ${response.statusCode}\n`)
    }
    if (transfer || measurement || enrollment || incoming.url === '/api/v1/inventory/warehouse-transfers') {
      const target = transfer?.[1] ?? (measurement ? 'measurement' : enrollment ? 'device' : 'transfers')
      const lost = transfer && transfer[1] === loseInput && response.statusCode === 200
      process.stdout.write(`T15 HTTP ${new Date().toISOString()} ${incoming.method} ${target} ${response.statusCode}${lost ? ' dropped' : ''}\n`)
    }
    if (priority && incoming.url === '/api/v1/sync/critical' && response.statusCode === 200) {
      priority.push('critical')
    }
    // Check overlap at the committed event response, before Room writes and regular pull.
    if (partReply && incoming.url === '/api/v1/sync/events' && response.statusCode === 200) {
      priority.push(!partReply.destroyed && !partReply.headersSent ? 'drop' : 'expired')
      partReply.destroy()
      partReply = undefined
    }
    if (file?.[1] === '0' && response.statusCode === 200) {
      response.resume()
      partReply = outgoing
      heldPart.resolve()
      return
    }
    if (t13 && incoming.method === 'GET' && incoming.url.startsWith('/api/v1/sync/regular') && response.statusCode === 200) {
      void sendRegular(response, outgoing, incoming.url)
      return
    }
    if (syncAck?.stream === 'regular') {
      syncAck.status = response.statusCode
      if (ackPhase === 'response' && regularAcks.length === 1 && response.statusCode === 204) {
        syncAck.dropped = 'response'
        response.resume()
        outgoing.destroy()
        return
      }
    }
    if (batchRead) preflight?.push(`batch ${response.statusCode}`)
    if (incoming.method === 'GET' && incoming.url.endsWith('/mixing-inputs')) preflight?.push(`inputs ${response.statusCode}`)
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
    if (loseRestrictedScan && incoming.url === '/api/v1/inventory/output-damage?packageCode=web-pack' &&
        incoming.method === 'GET' && response.statusCode === 404) {
      loseRestrictedScan = false
      console.log('T15 restricted scan 404 dropped')
      response.resume()
      outgoing.destroy()
      return
    }
    if (outputDamage && outputKeys.length === 1 && response.statusCode === 200) {
      console.log('T15 output damage 200 dropped')
      response.resume()
      outgoing.destroy()
      return
    }
    if (receiptKeys && incoming.url === "/api/v1/inventory/received-damage" && incoming.method === "POST" && response.statusCode === 200) {
      process.stdout.write(`T15 HTTP ${new Date().toISOString()} POST damage 200${loseDamage ? ' dropped' : ''}\n`)
      appendFileSync(receiptKeys, "damage " + incoming.headers["idempotency-key"] + "\n")
      if (loseDamage) {
        loseDamage = false
        response.resume()
        outgoing.destroy()
        return
      }
    }
    if (loseInput && transfer?.[1] === loseInput && incoming.method === 'POST' && response.statusCode === 200) {
      loseInput = null
      response.resume()
      process.stdout.write('T15 input receipt 200 dropped\n')
      outgoing.destroy()
      return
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
      if (submission && response.statusCode === 201) {
        const successes = tracked.filter(entry => entry.status === 201).length
        if (successes === 1) {
          // No headers or body reach the app before the host stops its process.
          submissionCommitted.resolve(outgoing)
          return
        }
        if (successes === 2) {
          recoveryTrace.push('drop 201')
          outgoing.destroy()
          return
        }
        if (successes === 3) {
          // Keep the real receipt in the trace. Substitute only the ID on the wire.
          const wrong = { ...JSON.parse(receipt), eventId: tracked[0].key }
          outgoing.writeHead(201, { 'Content-Type': 'application/json' })
          outgoing.end(JSON.stringify(wrong))
          return
        }
      }
      if ((density || qc || closing) && tracked.length === 1 && response.statusCode === 201) {
        outgoing.destroy()
        return
      }
      // The queue and preparationInput exercise the first lost replies on android-route.
      // The three independent fixtures start after those losses in the combined run.
      const first = tracked.length === 1 && !(preparationOnly && (critical || preparation))
      if (preparation && first && response.statusCode === 201) {
        outgoing.destroy()
        return
      }
      // Drop the first committed reply for each consumption mode.
      const draw = consumption && JSON.parse(body)
      const mode = followDraw ? 'follow' : consumption && (draw.lossReason ? 'preparation' : Object.hasOwn(draw, 'expectedReservedRemaining') ? 'partial' : 'full')
      if (remaining && response.statusCode === 201 && JSON.parse(body).remeasured &&
          tracked.filter(entry => entry.key === incoming.headers['idempotency-key']).length === 1) {
        outgoing.destroy()
        return
      }
      const lostReading = measurement && (tracked.length === 2 ||
        (JSON.parse(body).mixingIndicator === 'viscosity' && submissionPosts > 0 && !JSON.parse(receipt).replayed))
      if ((lostReading || (consumption && !lostConsumption.has(mode))) && response.statusCode === 201) {
        if (consumption) lostConsumption.add(mode)
        outgoing.destroy()
        return
      }
      if (critical && first && response.statusCode === 200) {
        outgoing.destroy()
        return
      }
      if (first && response.statusCode === (materialRequest ? 201 : 200)) return
      outgoing.writeHead(response.statusCode, response.headers)
      outgoing.end(receipt)
    })
  })
  upstream.on('error', error => {
    if (recovery) recoveryTrace.push(recovery + ' ' + error.code)
    if (preparationCheck) preflight.push('upstream ' + error.code)
    if (queueMove) process.stderr.write(`Queue upstream: ${error.code}\n`)
    outgoing.destroy()
  })
  if (body) upstream.end(body)
  else incoming.pipe(upstream)
}).listen(Number(port), '127.0.0.1', function () { process.send?.(this.address().port) })
