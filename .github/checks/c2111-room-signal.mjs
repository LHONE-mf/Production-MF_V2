import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { checkServerIdentity } from 'node:tls'
import { WebSocket } from 'ws'
import { testDevice } from './c216-test-device.mjs'

const [, , file, certificate, receiptId] = process.argv
const output = process.argv[5] === 'output'
const fixture = JSON.parse(readFileSync(file, 'utf8'))
assert.equal(fixture.origin, 'https://10.0.2.2:3443')
assert.equal(process.env.WEB_ORIGIN, fixture.origin)
const tls = { ca: readFileSync(certificate), checkServerIdentity: (_, cert) => checkServerIdentity('10.0.2.2', cert) }
const origin = 'https://127.0.0.1:3443'
const { rest, chiefLogin, enroll } = testDevice(origin, tls)
const login = await enroll(fixture, await chiefLogin(fixture))
const headers = await login('queue-qa')
const ws = new WebSocket('wss://127.0.0.1:3443/api/v1/sync/signals', { ...tls, headers, handshakeTimeout: 5000 })
let identity
let previous = 0
async function snapshot(physical, isolated, available) {
  const { body } = await rest('GET', '/sync/critical', 200, headers)
  const { inventory, scopeRevision, profile } = body.changes[0].data
  assert.equal(profile.employee.role, 'qa')
  assert.equal(inventory.scopeRevision, scopeRevision)
  assert.ok(Date.parse(inventory.asOf) > previous)
  previous = Date.parse(inventory.asOf)
  const rows = inventory.positions.filter(p => output ? p.positionId === receiptId : p.roomReceipts.some(r => r.receiptId === receiptId))
  assert.equal(rows.length, 1)
  const [p] = rows
  const ids = [p.positionId, p.handlingUnitId, p.lotId, p.locationId, scopeRevision]
  identity ??= ids
  assert.deepEqual(ids, identity)
  const code = output ? 'web-pack' : 'R3-60'
  const held = output && isolated === '1'
  assert.deepEqual([p.packageCode, p.physicalQuantity, p.isolatedQuantity, p.availableQuantity,
    p.reservedQuantity, p.qualityState], [code, physical, isolated, available, '0', held ? 'restricted' : 'eligible'])
  if (output) assert.deepEqual([p.unit, p.qualityReason], ['kg', held ? 'output_damage' : null])
  console.log(code, p.positionId, physical, isolated, available)
}
try {
  await once(ws, 'open')
  const balances = output ? [['1', '0', '1'], ['1', '1', '0']] : [['58', '5', '53'], ['58', '8', '50'], ['55', '5', '50']]
  await snapshot(...balances.shift())
  for (const balance of balances) {
    const [frame, binary] = await once(ws, 'message', { signal: AbortSignal.timeout(105000) })
    assert.equal(binary, false)
    assert.equal(String(frame), 'critical')
    await snapshot(...balance)
  }
} finally {
  ws.terminate()
}
