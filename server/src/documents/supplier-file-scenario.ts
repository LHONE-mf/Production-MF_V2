import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hashSecret } from '../db.js'

type Headers = Record<string, string>

export async function checkSupplierFile<Response>(
  request: (method: 'GET' | 'PUT' | 'POST', path: string, data: object | undefined, headers: Headers) => Promise<Response>,
  expect: (response: Response, status: number, code?: string) => unknown,
  warehouse: Headers, qa: Headers, otherChief: Headers, whId: string, caseId: string,
) {
  const fileId = randomUUID()
  const filePath = '/incoming-quality/cases/' + caseId + '/files/' + fileId
  const bytes = Buffer.from('синтетический документ')
  const recovery = process.env.C13_TEST_DIR
  if (recovery) await writeFile(join(recovery, 'source', 'test.txt'), bytes, { flag: 'wx' })
  const manifest = { name: 'test.txt', mediaType: 'text/plain', sizeBytes: bytes.length, sha256: hashSecret(bytes.toString()).toString('hex') }
  async function checkPrefix(nextPart: number) {
    const saved = expect(await request('PUT', filePath, manifest, warehouse), 200)
    assert.deepEqual(saved, { ...manifest, verifiedAt: null, fileId, authorId: whId, source: 'supplier', nextPart })
  }
  const stale = { ...warehouse, 'x-mf-upload-revision': '9007199254740991' }
  expect(await request('PUT', filePath, manifest, stale), 403, 'permission_denied')
  await checkPrefix(0)
  expect(await request('POST', filePath + '/verify', {}, warehouse), 409, 'file_required')
  expect(await request('GET', filePath + '/parts/0', undefined, qa), 404)
  const part = { base64: bytes.toString('base64') }
  expect(await request('PUT', filePath + '/parts/0', part, stale), 403, 'permission_denied')
  await checkPrefix(0)
  expect(await request('PUT', filePath + '/parts/0', part, warehouse), 200)
  expect(await request('PUT', filePath + '/parts/0', part, warehouse), 200)
  await checkPrefix(1)
  expect(await request('POST', filePath + '/verify', {}, stale), 403, 'permission_denied')
  await checkPrefix(1)
  const verified = expect(await request('POST', filePath + '/verify', {}, warehouse), 200)
  assert.ok(verified && typeof verified === 'object' && 'verifiedAt' in verified && verified.verifiedAt)
  assert.deepEqual(verified, { ...manifest, verifiedAt: verified.verifiedAt, fileId, authorId: whId, source: 'supplier' })
  assert.deepEqual(expect(await request('GET', filePath + '/parts/0', undefined, qa), 200), part)
  expect(await request('GET', filePath + '/parts/0', undefined, otherChief), 404)

  async function recordLink(organizationId: string, otherOrg: string, reportId: string) {
    if (recovery) await writeFile(join(recovery, 'expected.json'), JSON.stringify({
      organizationId, otherOrg, caseId, verified, reportId,
    }), { flag: 'wx' })
  }
  return { fileId, recordLink }
}
