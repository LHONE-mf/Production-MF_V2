import assert from 'node:assert/strict'
import type { LightMyRequestResponse } from 'fastify'

// JSON whitespace preserves the synthetic device signature while varying the exact wire size.
export async function checkInboundLimit(signed: string, submit: (payload: string) => Promise<LightMyRequestResponse>) {
  const limit = 48 * 1024
  const exact = signed + ' '.repeat(limit - Buffer.byteLength(signed))
  assert.equal(Buffer.byteLength(exact), limit)
  const rejected = await submit(exact + ' ')
  assert.equal(rejected.statusCode, 413)
  assert.equal(rejected.json().code, 'invalid_request')
  return exact
}
