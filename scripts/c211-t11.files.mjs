import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = bytes => ({ base64: bytes.toString('base64') })

export function fileRecovery(app, caseId, orgId) {
  const files = '/incoming-quality/cases/' + caseId + '/files'
  const fileId = randomUUID()
  const file = files + '/' + fileId
  const first = file + '/parts/0'
  let lost = false
  app.addHook('onSend', async (req, reply, payload) => {
    if (!lost && req.method === 'PUT' && req.url === '/api/v1' + first && reply.statusCode === 200) {
      lost = true
      reply.hijack()
      reply.raw.destroy()
    }
    return payload
  })

  return async (api, { warehouse, authorId, qa, outsider }, snapshot, owner, backups) => {
    const before = await snapshot(owner)
    const { data: { partSize } } = await api('GET', files, 200, warehouse)
    const source = randomBytes(partSize + 37)
    const head = source.subarray(0, partSize)
    const tail = source.subarray(partSize)
    const manifest = { name: 'resume.bin', mediaType: 'application/octet-stream',
      sizeBytes: source.length, sha256: digest(source) }
    const pending = { ...manifest, fileId, authorId, source: 'supplier', verifiedAt: null }

    const badId = randomUUID()
    const control = randomBytes(source.length)
    const controlHash = digest(control)
    async function checkRows(id, parts, verifiedAt = null, db = owner) {
      const args = [orgId, id]
      const metadata = await db.query(`SELECT case_id, author_id, sha256, size_bytes::int AS size, verified_at
        FROM file_attachments WHERE org_id=$1 AND id=$2`, args)
      assert.deepEqual(metadata.rows, [{ case_id: caseId, author_id: authorId, sha256: id === badId ? controlHash : manifest.sha256,
        size: source.length, verified_at: verifiedAt && new Date(verifiedAt) }])
      const chunks = await db.query('SELECT part, contents FROM file_chunks WHERE org_id=$1 AND file_id=$2 ORDER BY part', args)
      assert.deepEqual(chunks.rows, parts.map((contents, part) => ({ part, contents })))
      const audit = await db.query(`SELECT actor_id, detail FROM security_audit
        WHERE org_id=$1 AND action='incoming_file_verified' AND detail->>'fileId'=$2`, args)
      assert.deepEqual(audit.rows, verifiedAt ? [{ actor_id: authorId, detail: { caseId, fileId: id } }] : [])
      const now = await snapshot(db)
      for (const table of Object.keys(before)) {
        if (['file_attachments', 'file_chunks', 'security_audit'].includes(table)) continue
        assert.deepEqual(now[table], before[table], table)
      }
    }

    // Independent negative control. An accepted index cannot be repaired by overwriting it.
    const bad = files + '/' + badId
    const correct = control.subarray(0, partSize)
    const end = control.subarray(partSize)
    const damaged = Buffer.from(correct)
    damaged[0] ^= 1
    const badManifest = { ...manifest, name: 'damaged.bin', sha256: controlHash }
    await api('PUT', bad, 200, warehouse, badManifest)
    await api('PUT', bad + '/parts/1', 200, warehouse, encode(end))
    assert.equal((await api('PUT', bad, 200, warehouse, badManifest)).data.nextPart, 0)
    await api('PUT', bad + '/parts/0', 200, warehouse, encode(damaged))
    await api('POST', bad + '/verify', 409, warehouse, {}, 'checksum_mismatch')
    await api('PUT', bad + '/parts/0', 409, warehouse, encode(correct), 'checksum_mismatch')
    await api('GET', bad + '/parts/0', 404, warehouse, undefined, 'not_found')
    await checkRows(badId, [damaged, end])

    await api('PUT', file, 200, warehouse, manifest)
    await assert.rejects(api('PUT', first, 200, warehouse, encode(head)), { code: 'ECONNRESET' })
    assert.ok(lost)
    await checkRows(fileId, [head])
    const partial = backups.capture()
    await api('GET', first, 404, warehouse, undefined, 'not_found')
    await api('PUT', file + '/parts/1', 403, qa, encode(tail), 'permission_denied')
    const listed = (await api('GET', files, 200, warehouse)).data.files
    assert.deepEqual(listed.filter(row => row.name === manifest.name), [pending])
    assert.deepEqual((await api('PUT', file, 200, warehouse, manifest)).data, { ...pending, nextPart: 1 })
    assert.deepEqual((await api('PUT', first, 200, warehouse, encode(head))).data, { part: 0, stored: true })
    await checkRows(fileId, [head])
    await api('PUT', file + '/parts/1', 200, warehouse, encode(tail))
    await api('GET', first, 404, qa, undefined, 'not_found')
    await checkRows(fileId, [head, tail])
    const { data: verified } = await api('POST', file + '/verify', 200, warehouse, {})
    assert.ok(verified.verifiedAt)
    assert.deepEqual(verified, { ...pending, verifiedAt: verified.verifiedAt })
    assert.deepEqual((await api('POST', file + '/verify', 200, warehouse, {})).data, verified)
    async function download(read) {
      const list = (await read('GET', files, 200, qa)).data.files
      assert.deepEqual(list.filter(row => row.fileId === fileId), [verified])
      await read('GET', '/auth/session', 200, outsider)
      await read('GET', first, 403, outsider, undefined, 'permission_denied')
      const chunks = []
      for (const index of [0, 1]) {
        const { data } = await read('GET', file + '/parts/' + index, 200, qa)
        chunks.push(Buffer.from(data.base64, 'base64'))
      }
      return Buffer.concat(chunks)
    }
    async function checkDownload(read) {
      const downloaded = await download(read)
      assert.equal(digest(downloaded), manifest.sha256)
      assert.deepEqual(downloaded, source)
    }
    await checkDownload(api)
    await checkRows(fileId, [head, tail], verified.verifiedAt)
    await checkRows(badId, [damaged, end])
    const after = await snapshot(owner)
    assert.equal(after.file_attachments.length, before.file_attachments.length + 2)
    assert.equal(after.file_chunks.length, before.file_chunks.length + 4)
    assert.equal(after.security_audit.length, before.security_audit.length + 1)
    const complete = backups.capture()
    backups.checkCorruption(complete)
    const old = await backups.restore(partial)
    await checkRows(fileId, [head], null, old.owner)
    await old.api('GET', first, 404, qa, undefined, 'not_found')
    const recovered = await backups.restore(complete)
    await checkRows(fileId, [head, tail], verified.verifiedAt, recovered.owner)
    await checkRows(badId, [damaged, end], null, recovered.owner)
    await recovered.api('GET', bad + '/parts/0', 404, qa, undefined, 'not_found')
    await checkDownload(recovered.api)
    // Damage only the disposable restored DB, leaving the verified manifest intact.
    const changed = await recovered.owner.query(`UPDATE file_chunks SET contents=set_byte(contents,0,get_byte(contents,0) # 1)
      WHERE org_id=$1 AND file_id=$2 AND part=0`, [orgId, fileId])
    assert.equal(changed.rowCount, 1)
    assert.notEqual(digest(await download(recovered.api)), manifest.sha256)
    await checkDownload(api)
    console.log('SYNTHETIC T13 PASS partial and complete restore, archive and byte corruption, author, access', fileId)
    console.log('SYNTHETIC T13 PASS corrupt first part refused at verify, lost PUT response, replay, SQL, access', fileId, authorId, manifest.sha256)
  }
}
