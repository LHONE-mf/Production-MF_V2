import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import type { AuthorizedActor, RouteAccess } from './identity/route-access.js'
import { audit, uuidPattern } from './db.js'

const partSize = 262_144
const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' })
const object = (properties: object) => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
})
type Case = { caseId: string }
type FileParams = { caseId: string; fileId: string }
type PartParams = FileParams & { part: string }
type Manifest = { name: string; mediaType: string; sizeBytes: number; sha256: string }
type StoredFile = Manifest & { fileId: string; authorId: string; source: string; verifiedAt: Date | null }
const columns = `id AS "fileId", name, media_type AS "mediaType", size_bytes::float8 AS "sizeBytes", sha256,
  author_id AS "authorId", source, verified_at AS "verifiedAt"`
const collection = '/incoming-quality/cases/:caseId/files'
const file = collection + '/:fileId'
const chunk = file + '/parts/:part'
const caseParams = object({ caseId: uuid })
const fileParams = object({ caseId: uuid, fileId: uuid })
const partParams = object({ caseId: uuid, fileId: uuid, part: { type: 'string', pattern: '^(0|[1-9][0-9]{0,9})$' } })

export function registerIncomingFiles(api: FastifyInstance, { withAccess, fail }: Pick<RouteAccess, 'withAccess' | 'fail'>,
  findCase: (tx: PoolClient, access: AuthorizedActor, id: string) => Promise<Case>,
) {
  const denied = () => fail(403, 'permission_denied', 'Недостаточно полномочий')
  const missing = () => fail(404, 'not_found', 'Оригинал не найден')
  const corrupt = () => fail(409, 'checksum_mismatch', 'Контрольная сумма или размер оригинала не совпадает.')
  function canRead(access: AuthorizedActor) {
    if (!['chief', 'qa', 'warehouse'].includes(access.role)) denied()
  }

  function canUpload(access: AuthorizedActor, revision: string | string[] | undefined) {
    // The profile can change after Android's critical pull, even within the same session.
    if (revision !== undefined && revision !== String(access.access_revision)) denied()
    if (!['qa', 'warehouse'].includes(access.role)) denied()
  }

  async function get(tx: PoolClient, access: AuthorizedActor, params: FileParams) {
    const { rows } = await tx.query<StoredFile>(`SELECT ${columns} FROM file_attachments
      WHERE org_id=$1 AND case_id=$2 AND id=$3 AND ($4::boolean OR source='supplier')`,
    [access.org_id, params.caseId, params.fileId, access.role !== 'warehouse'])
    return rows[0] ?? missing()
  }

  async function owned(tx: PoolClient, access: AuthorizedActor, params: FileParams, revision: string | string[] | undefined) {
    canUpload(access, revision)
    await findCase(tx, access, params.caseId)
    const stored = await get(tx, access, params)
    if (stored.authorId !== access.employee_id) return denied()
    return stored
  }

  api.get<{ Params: { caseId: string } }>(collection, { schema: { params: caseParams } }, request =>
    withAccess(request, 'read', 'inventory', async (tx, access) => {
      canRead(access)
      await findCase(tx, access, request.params.caseId)
      const { rows } = await tx.query(`SELECT ${columns} FROM file_attachments WHERE org_id=$1 AND case_id=$2
        AND ($3::boolean OR source='supplier') AND (verified_at IS NOT NULL OR author_id=$4) ORDER BY created_at,id`,
      [access.org_id, request.params.caseId, access.role !== 'warehouse', access.employee_id])
      return { files: rows, partSize }
    }))

  api.put<{ Params: FileParams; Body: Manifest }>(file, {
    schema: { params: fileParams, body: object({ name: text(255), mediaType: { type: 'string', maxLength: 120,
      pattern: '^[a-zA-Z0-9][a-zA-Z0-9.+-]*/[a-zA-Z0-9][a-zA-Z0-9.+-]*$' }, sizeBytes: { type: 'integer',
      minimum: 1, maximum: partSize * 2147483648 }, sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } }) },
  }, request => withAccess(request, 'write', 'inventory', async (tx, access) => {
    canUpload(access, request.headers['x-mf-upload-revision'])
    await findCase(tx, access, request.params.caseId)
    const { fileId, caseId } = request.params
    const { name, mediaType, sizeBytes, sha256 } = request.body
    await tx.query(`INSERT INTO file_attachments (org_id,id,case_id,author_id,source,name,media_type,size_bytes,sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [access.org_id, fileId, caseId, access.employee_id, access.role === 'qa' ? 'qa' : 'supplier', name, mediaType, sizeBytes, sha256])
    const stored = await get(tx, access, request.params)
    if (stored.authorId !== access.employee_id) return denied()
    if (stored.name !== name || stored.mediaType !== mediaType || stored.sizeBytes !== sizeBytes || stored.sha256 !== sha256) {
      return fail(409, 'idempotency_mismatch', 'UUID уже связан с другим оригиналом.')
    }
    // Sequential uploaders can skip only the contiguous prefix, even if later parts exist.
    const { rows } = await tx.query<{ next: number }>(`
      SELECT coalesce(min(idx) FILTER (WHERE part <> idx), count(*))::float8 AS next
      FROM (SELECT part, row_number() OVER (ORDER BY part) - 1 AS idx
            FROM file_chunks WHERE org_id=$1 AND file_id=$2) AS acknowledged`, [access.org_id, fileId])
    return { ...stored, nextPart: rows[0].next }
  }))

  api.put<{ Params: PartParams; Body: { base64: string } }>(chunk, {
    bodyLimit: 360_000, schema: { params: partParams,
      body: object({ base64: { type: 'string', minLength: 4, maxLength: 349_528, pattern: '^[A-Za-z0-9+/]+={0,2}$' } }) },
  }, request => withAccess(request, 'write', 'inventory', async (tx, access) => {
    const stored = await owned(tx, access, request.params, request.headers['x-mf-upload-revision'])
    const { fileId } = request.params
    const part = Number(request.params.part)
    const bytes = Buffer.from(request.body.base64, 'base64')
    const length = Math.min(partSize, stored.sizeBytes - part * partSize)
    if (length <= 0 || length !== bytes.length || bytes.toString('base64') !== request.body.base64) return corrupt()
    const args = [access.org_id, fileId, part]
    if (!stored.verifiedAt) {
      await tx.query('INSERT INTO file_chunks (org_id,file_id,part,contents) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [...args, bytes])
    }
    const storedPart = (await tx.query<{ contents: Buffer }>(
      'SELECT contents FROM file_chunks WHERE org_id=$1 AND file_id=$2 AND part=$3', args)).rows[0]
    if (!storedPart?.contents.equals(bytes)) return corrupt()
    return { part, stored: true }
  }))

  api.post<{ Params: FileParams }>(file + '/verify', { schema: { params: fileParams } }, request =>
    withAccess(request, 'write', 'inventory', async (tx, access) => {
      const stored = await owned(tx, access, request.params, request.headers['x-mf-upload-revision'])
      if (stored.verifiedAt) return stored
      const count = Math.ceil(stored.sizeBytes / partSize)
      const args = [access.org_id, request.params.fileId]
      const { rows } = await tx.query<{ count: number }>(
        'SELECT count(*)::float8 AS count FROM file_chunks WHERE org_id=$1 AND file_id=$2', args)
      if (rows[0].count !== count) return fail(409, 'file_required', 'Ожидаются части оригинала.')
      const hash = createHash('sha256')
      for (let start = 0; start < count; start += 16) {
        const batch = await tx.query<{ contents: Buffer }>(
          'SELECT contents FROM file_chunks WHERE org_id=$1 AND file_id=$2 AND part >= $3 ORDER BY part LIMIT 16',
          [...args, start])
        for (const row of batch.rows) hash.update(row.contents)
      }
      if (hash.digest('hex') !== stored.sha256) return corrupt()
      await tx.query('UPDATE file_attachments SET verified_at=clock_timestamp() WHERE org_id=$1 AND id=$2', args)
      await audit(tx, access.org_id, 'incoming_file_verified', { actor: access.employee_id, device: access.device_id,
        detail: { fileId: request.params.fileId, caseId: request.params.caseId } })
      return get(tx, access, request.params)
    }))

  api.get<{ Params: PartParams }>(chunk, { schema: { params: partParams } }, request =>
    withAccess(request, 'read', 'inventory', async (tx, access) => {
      canRead(access)
      await findCase(tx, access, request.params.caseId)
      const stored = await get(tx, access, request.params)
      if (!stored.verifiedAt) return missing()
      if (Number(request.params.part) > 2147483647) return missing()
      const { rows } = await tx.query<{ contents: Buffer }>('SELECT contents FROM file_chunks WHERE org_id=$1 AND file_id=$2 AND part=$3',
        [access.org_id, request.params.fileId, request.params.part])
      if (!rows[0]) return missing()
      return { base64: rows[0].contents.toString('base64') }
    }))
}
