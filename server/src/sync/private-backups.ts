import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, lockOrganization, transaction, uuidPattern } from '../db.js'
import type { Environment } from '../db.js'
import type { RouteAccess } from '../identity/route-access.js'
import { eventSchema, orderDraftEnvelope, supportsEventVersion } from './sync-event.js'
import type { Event } from './sync-event.js'

type FileRef = { fileId: string; sizeBytes: number; sha256: string; mediaType: string; required: boolean }
type BackupInput = {
  formatVersion?: 1; sourceDeviceId: string; events: Event[]; originals?: string[]
  queue: { eventId: string; state: string }[]; files: FileRef[]; manifestSha256: string
}
type Archive = Omit<BackupInput, 'formatVersion' | 'originals'> & { formatVersion: 1; originals: string[] }
type BackupRow = {
  id: string; source_device_id: string; format_version: number; status: 'pending_files' | 'verified'
  manifest_hash: Buffer; nonce: Buffer; tag: Buffer; ciphertext: Buffer; accepted_at: Date
}
type Ticket = { org: string; owner: string; device: string; epoch: string; id: string }
type Accept<T> = (tx: PoolClient, org: string, event: Event, revision: string, original: string) => Promise<T>
const uuid = { type: 'string', pattern: uuidPattern }
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' }
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '^[^\\u0000]*$' })
const count = 25
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const list = (items: object, minItems = 0) => ({ type: 'array', items, minItems, maxItems: count })
const path = '/sync/private-backups/:backupId'

export function manifestHash(data: Pick<Archive, 'sourceDeviceId' | 'originals' | 'queue' | 'files'>) {
  return hashSecret([
    'mf-private-backup-v1', data.sourceDeviceId, data.originals.length,
    ...data.originals.flatMap((original, i) => [data.queue[i].eventId, data.queue[i].state, hashSecret(original).toString('hex')]),
    data.files.length, ...data.files.flatMap(file => [file.fileId, file.sizeBytes, file.sha256, file.mediaType, file.required ? '1' : '0']),
  ].join('\0'))
}

export type PrivateBackupOptions = Pick<RouteAccess, 'withAccess' | 'fail'> & {
  db: Pool; environment: Environment; instanceId: string; backupKey: Buffer;
  mac: (purpose: string, data: string) => Buffer;
}

export function registerPrivateBackups(
  api: FastifyInstance, options: PrivateBackupOptions,
  checkOrigin: (tx: PoolClient, event: Event, org: string, allowRevoked?: boolean) => Promise<string>,
) {
  const { db, withAccess, fail, backupKey, instanceId, environment, mac } = options
  const missing = () => fail(404, 'not_found', 'Копия не найдена')
  const denied = () => fail(403, 'permission_denied', 'Требуется личный вход на одобренном Android')
  const canBackup = (role: string) => role === 'chief' || role === 'warehouse'
  const broken = () => fail(400, 'checksum_mismatch', 'Манифест или оригинал не прошёл проверку')
  const params = object({ backupId: uuid })
  const queue = object({ eventId: uuid, state: text(50) })
  const file = object({ fileId: uuid, sizeBytes: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    sha256, mediaType: text(150), required: { type: 'boolean' } })
  const body = object({ formatVersion: { const: 1 }, sourceDeviceId: uuid, events: list(eventSchema, 1),
    originals: list(text(49_152), 1), queue: list(queue, 1), files: list(file), manifestSha256: sha256 },
  ['sourceDeviceId', 'events', 'queue', 'files', 'manifestSha256'])

  const aad = (org: string, owner: string, row: Pick<BackupRow, 'id' | 'source_device_id' | 'format_version' | 'manifest_hash' | 'status'>) =>
    Buffer.from(JSON.stringify([environment, instanceId, org, owner, row.id, row.source_device_id,
      row.format_version, row.manifest_hash.toString('hex'), row.status]))
  const receipt = (row: BackupRow) => ({
    backupId: row.id, formatVersion: row.format_version, manifestSha256: row.manifest_hash.toString('hex'),
    status: row.status, acceptedAt: row.accepted_at,
  })
  async function lookup(tx: PoolClient, org: string, owner: string, id: string) {
    const row = (await tx.query<BackupRow>(`
      SELECT * FROM private_device_backups WHERE org_id=$1 AND owner_id=$2 AND id=$3`, [org, owner, id])).rows[0]
    return row ?? missing()
  }
  function open(row: BackupRow, org: string, owner: string): Archive {
    try {
      const cipher = createDecipheriv('aes-256-gcm', backupKey, row.nonce)
      cipher.setAAD(aad(org, owner, row))
      cipher.setAuthTag(row.tag)
      const data = JSON.parse(Buffer.concat([cipher.update(row.ciphertext), cipher.final()]).toString('utf8')) as Archive
      if (data.formatVersion !== row.format_version || data.sourceDeviceId !== row.source_device_id ||
          data.manifestSha256 !== row.manifest_hash.toString('hex') ||
          !manifestHash(data).equals(row.manifest_hash)) throw new Error('manifest')
      return data
    } catch {
      return fail(503, 'checksum_mismatch', 'Целостность серверной копии не подтверждена')
    }
  }
  function ticket(claims: Ticket) {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
    return payload + '.' + mac('restored-delivery', payload).toString('base64url')
  }

  api.put<{ Params: { backupId: string }; Body: BackupInput }>(path, {
    bodyLimit: 3 * 1024 * 1024, config: { rateLimit: { max: 180, timeWindow: '1 minute' } },
    schema: { params, body },
  }, request => withAccess(request, 'write', 'active', async (tx, access) => {
    if (!canBackup(access.role)) return denied()
    const input = request.body
    const deviceId = access.device_id ?? denied()
    if (input.sourceDeviceId !== deviceId) return denied()
    const originals = input.originals ?? input.events.map(event => JSON.stringify(event))
    const archive: Archive = { ...input, formatVersion: 1, originals }
    if (originals.length !== input.events.length || input.queue.length !== originals.length ||
        new Set(input.queue.map(item => item.eventId)).size !== originals.length ||
        new Set(input.files.map(item => item.fileId)).size !== input.files.length) return broken()
    const fingerprint = manifestHash(archive)
    if (fingerprint.toString('hex') !== input.manifestSha256) return broken()
    const org = access.org_id
    const owner = access.employee_id
    for (const [i, event] of input.events.entries()) {
      if (event.authorId !== owner || event.deviceId !== deviceId || !supportsEventVersion(event)) return denied()
      if (input.queue[i].eventId !== event.eventId || Buffer.byteLength(originals[i]) > 49_152) return broken()
      let parsed: unknown
      try { parsed = JSON.parse(originals[i]) } catch { return broken() }
      if (canonicalJson(parsed) !== canonicalJson(event)) return broken()
      await checkOrigin(tx, event, org)
    }
    const header = { id: request.params.backupId.toLowerCase(), source_device_id: deviceId,
      format_version: 1, status: input.files.length ? 'pending_files' : 'verified', manifest_hash: fingerprint } as const
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', backupKey, nonce)
    cipher.setAAD(aad(org, owner, header))
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(archive)), cipher.final()])
    const { rows } = await tx.query<BackupRow>(`
      INSERT INTO private_device_backups
        (org_id,owner_id,id,source_device_id,format_version,status,manifest_hash,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING *`,
    [org, owner, header.id, deviceId, 1, header.status, fingerprint, nonce, cipher.getAuthTag(), encrypted])
    if (rows[0]) {
      await audit(tx, org, 'private_backup_' + header.status, { actor: owner, device: deviceId, detail: { backupId: header.id } })
      return receipt(rows[0])
    }
    const previous = await lookup(tx, org, owner, header.id)
    if (!previous.manifest_hash.equals(fingerprint)) {
      return fail(409, 'idempotency_mismatch', 'Этот UUID относится к другому манифесту')
    }
    open(previous, org, owner)
    return receipt(previous)
  }))

  api.get<{ Querystring: { after?: string } }>('/sync/private-backups', {
    schema: { querystring: object({ after: uuid }, []) },
  }, request => withAccess(request, 'read', 'active', async (tx, access) => {
    if (!access.device_id || !canBackup(access.role)) return denied()
    const { rows } = await tx.query<BackupRow>(`
      SELECT id,status,accepted_at,manifest_hash,format_version FROM private_device_backups
      WHERE org_id=$1 AND owner_id=$2 AND ($3::uuid IS NULL OR id>$3)
      ORDER BY id LIMIT 51`, [access.org_id, access.employee_id, request.query.after ?? null])
    const items = rows.slice(0, 50).map(receipt)
    return { items, next: rows.length > 50 ? items[49].backupId : null }
  }))

  api.get<{ Params: { backupId: string } }>(path, { schema: { params } }, request =>
    withAccess(request, 'read', 'active', async (tx, access) => {
      if (!canBackup(access.role)) return denied()
      const device = access.device_id ?? denied()
      const row = await lookup(tx, access.org_id, access.employee_id, request.params.backupId)
      if (row.status !== 'verified') return fail(409, 'file_required', 'Копия ожидает обязательных файлов')
      const data = open(row, access.org_id, access.employee_id)
      if (request.headers['x-mf-draft-plan'] !== '3' && data.events.some(event => event.envelopeVersion === orderDraftEnvelope)) {
        return fail(426, 'incompatible_version', 'Обновите приложение для восстановления плана ПЗ')
      }
      return { ...data, deliveryTicket: ticket({ org: access.org_id, owner: access.employee_id, device,
        epoch: access.approval_epoch!, id: row.id }) }
    }))

  return async function restoredDelivery<T>(
    request: FastifyRequest, token: string, event: Event, original: string, receive: Accept<T>,
  ): Promise<{ org: string; result: T }> {
    const [encoded, signature, extra] = token.split('.')
    if (!encoded || !signature || extra !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(mac('restored-delivery', encoded).toString('base64url')))) return denied()
    const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Ticket
    if (claims.owner !== event.authorId) return denied()
    const proof = request.headers['x-restored-device-proof']
    if (typeof proof !== 'string' || proof.length > 120) return denied()
    return transaction(db, async tx => {
      await lockOrganization(tx, claims.org)
      const { rows } = await tx.query<{ public_key: Buffer }>(`
        SELECT public_key FROM devices WHERE org_id=$1 AND id=$2 AND approval_epoch=$3 AND status='approved'`,
      [claims.org, claims.device, claims.epoch])
      if (!rows[0]) return fail(403, 'device_not_approved', 'Устройство восстановления не одобрено')
      const signed = Buffer.from(proof, 'base64')
      if (signed.toString('base64') !== proof || !verify('sha256', Buffer.from(['mf-restore-v1', token, event.eventId, hashSecret(original).toString('hex')].join('\0')),
        { key: rows[0].public_key, type: 'spki', format: 'der' }, signed)) return denied()
      const row = await lookup(tx, claims.org, claims.owner, claims.id)
      if (row.status !== 'verified') return denied()
      const archive = open(row, claims.org, claims.owner)
      if (!archive.originals.includes(original)) return denied()
      const revision = await checkOrigin(tx, event, claims.org, true)
      return { org: claims.org, result: await receive(tx, claims.org, event, revision, original) }
    })
  }
}
