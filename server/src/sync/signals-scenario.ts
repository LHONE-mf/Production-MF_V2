import { randomUUID } from 'node:crypto'
import type { Response } from '../orders/warehouse-request-scenario.js'
import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { WebSocket } from 'ws'

type Headers = Record<string, string>

async function checkSignals(origin: string | undefined, directory: string | undefined, mobile: Headers, others: Headers[],
  change: () => Promise<void>, check: { logout: () => Promise<void> } | { critical: () => Promise<void> } | { resolved: () => Promise<boolean> }) {
  if (!directory) return change()
  assert.ok(origin)
  const ca = await readFile(join(directory, 'cert.pem'))
  const url = origin.replace(/^https:/, 'wss:') + '/api/v1/sync/signals'
  const connect = (headers: Headers, trusted = true) => new WebSocket(url, {
    headers, ca: trusted ? ca : undefined, handshakeTimeout: 5000,
  })
  const opened = (ws: WebSocket) => once(ws, 'open')
  const denied = async (headers: Headers, code: number) =>
    assert.rejects(opened(connect(headers)), new RegExp('Unexpected server response: ' + code))
  await assert.rejects(opened(connect(mobile, false)), /self.signed|certificate/i)
  await denied({}, 401)
  await denied({ ...mobile, origin }, 401)
  const socket = connect(mobile)
  const neighbours = others.map(headers => connect(headers))
  const leaked: string[] = []
  for (const neighbour of neighbours) neighbour.on('message', data => leaked.push(String(data)))
  try {
    await Promise.all([opened(socket), ...neighbours.map(opened)])
    await denied(mobile, 409)
    const timeout = AbortSignal.timeout(15000)
    const frames = on(socket, 'message', { signal: timeout })
    await change()
    for await (const [frame, binary] of frames) {
      assert.equal(binary, false)
      assert.equal(String(frame), 'resolved' in check ? 'receipt' : 'critical')
      // The sweep commits each receipt separately. One frame can cover either or both.
      if (!('resolved' in check) || await check.resolved()) break
    }
    if ('critical' in check) await check.critical()
    if ('logout' in check) {
      const closed = once(socket, 'close', { signal: timeout })
      await check.logout()
      await closed
      await denied(mobile, 401)
    }
    for (const neighbour of neighbours) assert.equal(neighbour.readyState, WebSocket.OPEN)
    assert.deepEqual(leaked, [])
  } finally {
    socket.terminate()
    for (const neighbour of neighbours) neighbour.terminate()
  }
}

export function verifySignals(origin: string | undefined,
  request: (method: 'GET' | 'POST' | 'PATCH', path: string, access?: Headers, body?: object) => Promise<Response>,
  chief: Headers) {
  const critical = async (actor: { author: string; access: Headers }, others: Headers[]) => {
    const tls = process.env.C218_TEST_TLS_DIR
    if (!tls) return
    assert.ok(origin)
    const read = async () => {
      const result = await request('GET', '/sync/critical', actor.access)
      assert.equal(result.statusCode, 200)
      return result.json().changes[0]
    }
    const before = await read()
    const update = async (workshopIds: string[]) => {
      const result = await request('PATCH', '/employees/' + actor.author,
        { ...chief, 'idempotency-key': randomUUID() }, { workshopIds })
      assert.equal(result.statusCode, 200)
    }
    await checkSignals(origin, tls, actor.access, others, () => update([]), { logout: async () => {
      const after = await read()
      assert.equal(after.id, actor.author)
      assert.ok(after.data.scopeRevision > before.data.scopeRevision)
      assert.deepEqual(after.data.profile.employee.workshopIds, [])
      assert.equal((await request('POST', '/auth/logout', actor.access, {})).statusCode, 204)
    } })
    await update(before.data.profile.employee.workshopIds)
    assert.equal((await request('GET', '/sync/critical', actor.access)).statusCode, 401)
    console.log('A5.8 WSS: critical only, own HTTPS revision, isolated employee and organization, closed on logout')
  }
  return {
    verifySignals: critical,
    verifyAssignments: async (previous: Headers, next: Headers, others: Headers[], operation: string,
      change: () => Promise<void>) => {
      async function read(actor: Headers, cursor = '') {
        const response = await request('GET', '/sync/critical' + cursor, actor)
        assert.equal(response.statusCode, 200, response.body)
        const pkg = response.json()
        return { ids: pkg.changes[0].data.assignmentIds as string[] | undefined, cursor: '?cursor=' + encodeURIComponent(pkg.cursor) }
      }
      const before = await read(previous)
      assert.ok(before.ids?.includes(operation))
      const replacement = await read(next)
      assert.deepEqual(replacement.ids, [])
      const verify = async () => {
        assert.deepEqual((await read(previous, before.cursor)).ids, before.ids?.filter(id => id !== operation))
        assert.deepEqual((await read(next, replacement.cursor)).ids, [operation])
        for (const other of others) assert.ok(!(await read(other)).ids?.includes(operation))
        console.log('A5.8 personal assignment moved via critical HTTPS, outside peers silent')
      }
      await checkSignals(origin, process.env.C218_TEST_TLS_DIR, previous, others, change, { critical: verify })
      if (!process.env.C218_TEST_TLS_DIR) await verify()
    },
    verifyQuality: async (actor: Headers, others: Headers[], position: string, before: string | null, after: string | null,
      change: () => Promise<void>) => {
      const read = async (headers: Headers) => {
        const response = await request('GET', '/sync/critical', headers)
        assert.equal(response.statusCode, 200, response.body)
        const inventory = response.json().changes[0].data.inventory
        return inventory?.positions.find((row: { positionId: string }) => row.positionId === position)
      }
      const initial = await read(actor)
      assert.equal(initial.qualityReason, before)
      const verify = async () => {
        const current = await read(actor)
        assert.deepEqual([current.qualityReason, current.qualityState, current.availableQuantity], after === null
          ? [null, 'eligible', initial.physicalQuantity] : [after, 'restricted', '0'])
        assert.equal(current.physicalQuantity, initial.physicalQuantity)
        assert.equal(current.reservedQuantity, initial.reservedQuantity)
        for (const other of others) assert.equal(await read(other), undefined)
        console.log('A5.8 scoped critical GET, unchanged stock and reserve:', before, '→', after)
      }
      await checkSignals(origin, process.env.C218_TEST_TLS_DIR, actor, others, change, { critical: verify })
      if (!process.env.C218_TEST_TLS_DIR) await verify()
    },
    verifyReceiptSignal: (actor: Headers, others: Headers[], change: () => Promise<void>, resolved: () => Promise<boolean>) =>
      checkSignals(origin, process.env.C218_TEST_TLS_DIR, actor, others, change, { resolved }),
  }
}
