import { createHmac, createPublicKey, hkdfSync, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import type { ServerOptions } from 'node:https'
import { join } from 'node:path'
import Fastify from 'fastify'
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import type { Pool, PoolClient } from 'pg'
import {
  audit, hashPassword, hashSecret, installation, lockOrganization, maxPassword,
  minPassword, randomSecret, roles, transaction, uuidPattern, verifyPassword,
} from './db.js'
import type { Environment } from './db.js'
import { registerDraftSync } from './drafts.js'
import { registerCatalog } from './catalog.js'
import { registerIncomingQuality } from './incoming-quality.js'
import { registerInventory } from './inventory.js'
import { registerTechCards } from './tech-cards.js'

type Role = typeof roles[number]
type DeviceStatus = 'pending' | 'approved' | 'revoked'
type Employee = { employeeId: string; name: string; role: Role; workshopIds: string[] }
type Device = { deviceId: string; status: DeviceStatus; approvalEpoch: number }
type Access = {
  org_id: string; employee_id: string; role: Role; must_change_password: boolean;
  device_id: string | null; id: string; secret: string;
  access_revision: string; approval_epoch: string | null;
}
type Credentials = { organizationId: string; login: string; password: string }
type Login = Credentials & { deviceId?: string; challengeId?: string; deviceSignature?: string }
type EmployeeCreate = { name: string; login: string; role: Role; workshopIds: string[]; temporaryPassword: string }
type EmployeeUpdate = { role?: Role; workshopIds?: string[]; blocked?: boolean }
type DeviceRegistration = { organizationId: string; deviceId: string; publicKey: string }
type DeviceDecision = { status: 'approved' | 'revoked'; reason: string }
type Outcome = { status: number; body?: unknown }

class ApiError extends Error {
  constructor(public statusCode: number, public code: string, message: string, public detail?: object) {
    super(message)
  }
}

function fail(status: number, code: string, message: string, detail?: object): never {
  throw new ApiError(status, code, message, detail)
}

const invalid = (message: string): never => fail(400, 'invalid_request', message)
const denied = (): never => fail(403, 'permission_denied', 'Недостаточно полномочий')
const unauthenticated = (): never => fail(401, 'authentication_required', 'Требуется личный вход')
const notApproved = (): never => fail(403, 'device_not_approved', 'Требуется одобрение устройства')
const notFound = (): never => fail(404, 'not_found', 'Запись не найдена')

const sessionCookie = 'mf_session'
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const inventoryWebRoles = new Set(['warehouse', 'qa'])
const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'strict' } as const
const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength })
const nonBlank = (maxLength: number) => ({ ...text(maxLength), pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' })
const password = text(maxPassword, minPassword)
const login = nonBlank(64)
const role = { type: 'string', enum: roles }
const workshopIds = { type: 'array', items: uuid, uniqueItems: true, maxItems: 100 }
const object = (properties: object, required: string[] = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const deviceParams = object({ deviceId: uuid })
const employeeParams = object({ employeeId: uuid })
const limited = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } })

const employeeColumns = `e.id AS "employeeId", e.name, e.role,
  ARRAY(SELECT ew.workshop_id FROM employee_workshops ew
    WHERE ew.org_id=e.org_id AND ew.employee_id=e.id ORDER BY ew.workshop_id) AS "workshopIds"`
const deviceColumns = 'id AS "deviceId", status, approval_epoch::integer AS "approvalEpoch"'

async function employee(db: PoolClient, org: string, id: string) {
  const result = await db.query<Employee & { blocked: boolean }>(`
    SELECT ${employeeColumns}, e.blocked_at IS NOT NULL AS blocked FROM employees e WHERE e.org_id=$1 AND e.id=$2`, [org, id])
  return result.rows[0] ?? notFound()
}

async function workshops(db: PoolClient, access: Pick<Access, 'org_id' | 'employee_id'> & { role: string }) {
  const filter = access.role === 'chief' ? '' : `
    AND EXISTS (SELECT 1 FROM employee_workshops ew
      WHERE ew.org_id=w.org_id AND ew.workshop_id=w.id AND ew.employee_id=$2)`
  return (await db.query<{ workshopId: string; code: string }>(
    `SELECT w.id AS "workshopId", w.code FROM workshops w WHERE w.org_id=$1 ${filter} ORDER BY w.code, w.id`,
    access.role === 'chief' ? [access.org_id] : [access.org_id, access.employee_id],
  )).rows
}

async function ownProfile(tx: PoolClient, access: Pick<Access, 'org_id' | 'employee_id'> & { role: string }) {
  const { employeeId, name, role, workshopIds } = await employee(tx, access.org_id, access.employee_id)
  const assigned = (await workshops(tx, access)).filter(workshop => workshopIds.includes(workshop.workshopId))
  return { employee: { employeeId, name, role, workshopIds }, workshops: assigned }
}

async function setWorkshops(db: PoolClient, org: string, id: string, ids: string[]) {
  const found = await db.query('SELECT id FROM workshops WHERE org_id=$1 AND id=ANY($2::uuid[])', [org, ids])
  if (found.rowCount !== ids.length) invalid('Выберите участки своей организации')
  await db.query('DELETE FROM employee_workshops WHERE org_id=$1 AND employee_id=$2', [org, id])
  await db.query(`
    INSERT INTO employee_workshops (org_id,employee_id,workshop_id)
    SELECT $1,$2,unnest($3::uuid[])`, [org, id, ids])
}

async function revokeEmployee(db: PoolClient, org: string, id: string) {
  await db.query('UPDATE sessions SET revoked_at=now() WHERE org_id=$1 AND employee_id=$2 AND revoked_at IS NULL', [org, id])
}

function canonicalWorkshopIds(ids: string[]) {
  const normalized = ids.map(id => id.toLowerCase()).sort()
  if (new Set(normalized).size !== ids.length) invalid('Повторяющийся участок')
  return normalized
}

function decodeBase64(value: string) {
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.toString('base64') !== value) invalid('Ожидается Base64')
  return bytes
}

function deviceKey(value: string) {
  try {
    const key = createPublicKey({ key: decodeBase64(value), format: 'der', type: 'spki' })
    if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') {
      return key.export({ format: 'der', type: 'spki' })
    }
  } catch {
    // Key parsing failures use the same public error.
  }
  return invalid('Ожидается открытый ключ EC P-256 в DER SPKI')
}

export async function buildApp(options: {
  db: Pool; environment: Environment; webOrigin: string; signingSecret: Buffer;
  https?: ServerOptions; webRoot?: string; logger?: boolean;
}) {
  const { db, environment, webOrigin, signingSecret } = options
  const instance = await installation(db, environment)
  const origin = new URL(webOrigin)
  if (origin.protocol !== 'https:' || origin.origin !== webOrigin) throw new Error('WEB_ORIGIN must be an exact HTTPS origin')
  if (signingSecret.length < 32) throw new Error('APP_SECRET must contain at least 32 bytes')
  const dummyHash = await hashPassword(randomSecret())
  const settings = {
    logger: options.logger, logController: new Fastify.LogController({ disableRequestLogging: true }), bodyLimit: 16384,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  }
  const app = Fastify({ ...settings, https: options.https ?? {} })

  const mac = (purpose: string, data: string) =>
    createHmac('sha256', signingSecret).update(`${instance.id}:${purpose}:${data}`).digest()
  const csrf = (secret: string) => mac('csrf', secret).toString('base64url')

  function requireOrigin(request: FastifyRequest) {
    if (request.headers.origin !== webOrigin) denied()
  }

  function requireCsrf(request: FastifyRequest, secret: string) {
    requireOrigin(request)
    const header = request.headers['x-csrf-token']
    if (typeof header !== 'string' || !tokenPattern.test(header) ||
        !timingSafeEqual(Buffer.from(header), Buffer.from(csrf(secret)))) denied()
  }

  async function withAccess<T>(
    request: FastifyRequest,
    mode: 'read' | 'write',
    requirement: 'session' | 'active' | 'chief' | 'inventory',
    run: (tx: PoolClient, access: Access) => Promise<T>,
  ) {
    const authorization = request.headers.authorization
    const bearer = authorization !== undefined
    const secret = bearer ? authorization.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1] : request.cookies[sessionCookie]
    if (!secret || !tokenPattern.test(secret)) return unauthenticated()
    if (!bearer && mode === 'write') requireCsrf(request, secret)
    const tokenHash = hashSecret(secret)
    return transaction(db, async tx => {
      if (mode === 'write') {
        const result = await tx.query<{ org_id: string }>('SELECT org_id FROM sessions WHERE token_hash=$1 AND revoked_at IS NULL', [tokenHash])
        if (!result.rows[0]) return unauthenticated()
        await lockOrganization(tx, result.rows[0].org_id)
      }
      const result = await tx.query<Omit<Access, 'secret'> & { blocked_at: Date | null; device_status: DeviceStatus | null }>(`
        SELECT s.id,s.org_id,s.employee_id,s.device_id,e.role,e.must_change_password,e.blocked_at,
          e.access_revision,d.approval_epoch,d.status AS device_status
        FROM sessions s JOIN employees e ON e.org_id=s.org_id AND e.id=s.employee_id
        LEFT JOIN devices d ON d.org_id=s.org_id AND d.id=s.device_id
        WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`, [tokenHash])
      const access = result.rows[0]
      if (!access || Boolean(access.device_id) !== bearer) return unauthenticated()
      if (access.blocked_at) fail(403, 'account_blocked', 'Учётная запись заблокирована')
      if (bearer && access.device_status !== 'approved') notApproved()
      if (!bearer && access.role !== 'chief' &&
          !(inventoryWebRoles.has(access.role) && (requirement === 'session' || requirement === 'inventory'))) denied()
      if (requirement !== 'session' && access.must_change_password) {
        fail(403, 'password_change_required', 'Сначала установите новый пароль')
      }
      if (requirement === 'chief' && access.role !== 'chief') denied()
      return run(tx, { ...access, secret })
    }, mode === 'read')
  }

  async function issue(tx: PoolClient, org: string, employeeId: string, device: string | null, temporary: boolean, role: string) {
    const secret = randomSecret()
    const seconds = temporary ? 15 * 60 : device ? 30 * 86400 : 12 * 3600
    await tx.query(`
      INSERT INTO sessions (org_id,id,employee_id,device_id,token_hash,expires_at)
      VALUES ($1,$2,$3,$4,$5,clock_timestamp()+make_interval(secs => $6))`,
    [org, randomUUID(), employeeId, device, hashSecret(secret), seconds])
    return { secret, seconds, device, temporary, role }
  }

  function sessionResult(reply: FastifyReply, session: Awaited<ReturnType<typeof issue>>) {
    const { secret, seconds, device, temporary, role } = session
    const result = { serverTime: new Date().toISOString(), status: temporary ? 'password_change_required' : 'active' }
    if (device) return { ...result, sessionToken: secret }
    reply.setCookie(sessionCookie, secret, { ...cookieOptions, maxAge: seconds })
    return { ...result, csrfToken: csrf(secret), role }
  }

  async function command(
    tx: PoolClient, request: FastifyRequest, org: string, actor: string, operation: string,
    input: unknown[], run: () => Promise<Outcome>,
  ) {
    const header = request.headers['idempotency-key']
    if (typeof header !== 'string' || !new RegExp(uuidPattern).test(header)) return invalid('Требуется Idempotency-Key (UUID)')
    const id = header.toLowerCase()
    const fingerprint = mac('command', JSON.stringify(input))
    const previous = await tx.query<{ request_fingerprint: Buffer; status_code: number; response: unknown }>(`
      SELECT request_fingerprint,status_code,response FROM command_idempotency
      WHERE org_id=$1 AND actor_scope=$2 AND operation=$3 AND request_id=$4`, [org, actor, operation, id])
    const row = previous.rows[0]
    if (row) {
      if (!timingSafeEqual(row.request_fingerprint, fingerprint)) {
        fail(409, 'idempotency_mismatch', 'Этот ключ уже использован для другой команды')
      }
      return { status: row.status_code, body: row.response }
    }
    const result = await run()
    await tx.query(`
      INSERT INTO command_idempotency (org_id,actor_scope,operation,request_id,request_fingerprint,status_code,response)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [org, actor, operation, id, fingerprint, result.status, result.body ?? null])
    return result
  }

  function send(reply: FastifyReply, outcome: Outcome) {
    return reply.code(outcome.status).send(outcome.body ?? undefined)
  }

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Referrer-Policy', 'no-referrer')
    reply.header('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'")
  })
  await app.register(cookie)
  if (options.webRoot) {
    const index = await readFile(join(options.webRoot, 'index.html'))
    app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache').send(index))
    const directory = join(options.webRoot, 'assets')
    const outputs = await readdir(directory, { withFileTypes: true })
    for (const output of outputs) {
      if (!output.isFile() || !/^[\w.-]+\.(js|css)$/.test(output.name)) continue
      const bytes = await readFile(join(directory, output.name))
      const type = output.name.endsWith('.js') ? 'text/javascript' : 'text/css'
      app.get('/assets/' + output.name, async (_request, reply) => reply.type(type).send(bytes))
    }
  }
  await app.register(async api => {
    await api.register(rateLimit, {
      global: false,
      errorResponseBuilder: () => new ApiError(429, 'rate_limited', 'Слишком много запросов, повторите позже'),
    })
    api.addHook('onRequest', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store')
    })
    api.setErrorHandler<FastifyError>((error, request, reply) => {
      if (error instanceof ApiError) return reply.code(error.statusCode).send({ code: error.code, message: error.message, ...error.detail })
      if (error.code === '23505') return reply.code(409).send({ code: 'invalid_request', message: 'Запись с таким идентификатором уже существует' })
      if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(error.statusCode).send({ code: 'invalid_request', message: 'Некорректный запрос' })
      }
      request.log.error({ requestId: request.id, errorCode: error.code ?? 'unexpected' }, 'API request failed')
      return reply.code(503).send({ code: 'storage_unavailable', message: 'Сервис временно недоступен' })
    })

    api.get('/environment', async () => ({ environment, instanceId: instance.id }))

    api.post<{ Body: Login }>('/auth/login', {
      config: limited(15),
      schema: { body: object({
        login, password: text(maxPassword), organizationId: uuid, deviceId: uuid, challengeId: uuid, deviceSignature: text(120),
      }, ['login', 'password', 'organizationId']) },
    }, async (request, reply) => {
      const body = request.body
      const org = body.organizationId.toLowerCase()
      const device = body.deviceId?.toLowerCase() ?? null
      if (Boolean(device) !== Boolean(body.challengeId) || Boolean(device) !== Boolean(body.deviceSignature)) {
        invalid('Для входа с устройства требуется полное доказательство')
      }
      let epoch: string | undefined
      if (device && body.challengeId && body.deviceSignature) {
        const signature = decodeBase64(body.deviceSignature)
        const result = await db.query<{ nonce: Buffer; public_key: Buffer; approval_epoch: string }>(`
          DELETE FROM device_challenges c USING devices d
          WHERE c.id=$1 AND c.org_id=$2 AND c.device_id=$3 AND c.expires_at>clock_timestamp()
            AND d.org_id=c.org_id AND d.id=c.device_id AND d.status='approved' AND d.approval_epoch=c.approval_epoch
          RETURNING c.nonce,d.public_key,c.approval_epoch`, [body.challengeId, org, device])
        const proof = result.rows[0]
        if (!proof) return notApproved()
        if (!verify('sha256', proof.nonce, { key: proof.public_key, type: 'spki', format: 'der' }, signature)) {
          await transaction(db, tx => audit(tx, org, 'login_denied', { device, reason: 'device_proof' }))
          notApproved()
        }
        epoch = proof.approval_epoch
      } else {
        requireOrigin(request)
      }

      const credential = await db.query<{ id: string; password_hash: string }>(
        'SELECT id,password_hash FROM employees WHERE org_id=$1 AND login=$2', [org, body.login.trim()],
      )
      const candidate = credential.rows[0]
      const verified = await verifyPassword(candidate?.password_hash ?? dummyHash, body.password)
      const result = await transaction(db, async tx => {
        const found = await tx.query('SELECT 1 FROM organizations WHERE id=$1', [org])
        if (!found.rowCount) return { error: 'credentials' } as const
        await lockOrganization(tx, org)
        const updated = await tx.query<{
          id: string; role: Role; password_hash: string; blocked_at: Date | null; must_change_password: boolean;
        }>('SELECT id,role,password_hash,blocked_at,must_change_password FROM employees WHERE org_id=$1 AND id=$2', [org, candidate?.id ?? null])
        const account = updated.rows[0]
        if (!verified || !account || account.password_hash !== candidate?.password_hash) {
          await audit(tx, org, 'login_denied', { employee: account?.id, device, reason: 'credentials' })
          return { error: 'credentials' } as const
        }
        if (device) {
          const current = await tx.query(
            "SELECT 1 FROM devices WHERE org_id=$1 AND id=$2 AND status='approved' AND approval_epoch=$3", [org, device, epoch],
          )
          if (!current.rowCount) return { error: 'device' } as const
        }
        const reason = account.blocked_at ? 'blocked' : !device && account.role !== 'chief' && !inventoryWebRoles.has(account.role) ? 'web_role' : null
        if (reason) {
          await audit(tx, org, 'login_denied', { employee: account.id, device, reason })
          return { error: reason } as const
        }
        await audit(tx, org, 'login', { actor: account.id, employee: account.id, device })
        return { session: await issue(tx, org, account.id, device, account.must_change_password, account.role) }
      })
      if (result.session) return sessionResult(reply, result.session)
      if (result.error === 'device') notApproved()
      if (result.error === 'blocked') fail(403, 'account_blocked', 'Учётная запись заблокирована')
      if (result.error === 'web_role') denied()
      return fail(401, 'authentication_required', 'Неверные данные для входа')
    })

    api.get('/auth/session', async request => withAccess(request, 'read', 'session', async (_tx, access) => {
      if (access.device_id) denied()
      return { status: access.must_change_password ? 'password_change_required' : 'active', csrfToken: csrf(access.secret), role: access.role }
    }))

    api.post<{ Body: { newPassword: string } }>('/auth/password', {
      config: limited(15), schema: { body: object({ newPassword: password }) },
    }, async (request, reply) => {
      const session = await withAccess(request, 'write', 'session', async (tx, access) => {
        const old = await tx.query<{ password_hash: string }>(
          'SELECT password_hash FROM employees WHERE org_id=$1 AND id=$2', [access.org_id, access.employee_id],
        )
        if (await verifyPassword(old.rows[0].password_hash, request.body.newPassword)) {
          invalid('Новый пароль должен отличаться от текущего')
        }
        await tx.query('UPDATE employees SET password_hash=$3,must_change_password=false WHERE org_id=$1 AND id=$2',
          [access.org_id, access.employee_id, await hashPassword(request.body.newPassword)])
        await revokeEmployee(tx, access.org_id, access.employee_id)
        await audit(tx, access.org_id, 'password_changed', { actor: access.employee_id, employee: access.employee_id, device: access.device_id })
        return issue(tx, access.org_id, access.employee_id, access.device_id, false, access.role)
      })
      return sessionResult(reply, session)
    })

    api.post('/auth/logout', async (request, reply) => {
      const web = await withAccess(request, 'write', 'session', async (tx, access) => {
        await tx.query('UPDATE sessions SET revoked_at=now() WHERE org_id=$1 AND id=$2', [access.org_id, access.id])
        await audit(tx, access.org_id, 'logout', { actor: access.employee_id, employee: access.employee_id, device: access.device_id })
        return !access.device_id
      })
      if (web) reply.clearCookie(sessionCookie, cookieOptions)
      return reply.code(204).send()
    })

    api.get('/me', request => withAccess(request, 'read', 'active', ownProfile))
    const backupKey = Buffer.from(hkdfSync('sha256', signingSecret, instance.id, `mf-private-backup:${environment}:v1`, 32))
    registerDraftSync(api, { db, environment, instanceId: instance.id, syncEpoch: instance.sync_epoch, backupKey, mac, fail, withAccess, command, profile: ownProfile })
    registerCatalog(api, { fail, withAccess, command })
    registerInventory(api, { fail, withAccess, command })
    registerIncomingQuality(api, { fail, withAccess, command })
    registerTechCards(api, { fail, withAccess, command })

    api.get('/workshops', async request => withAccess(request, 'read', 'chief', workshops))

    api.get('/employees', async request => withAccess(request, 'read', 'active', async (tx, access) => {
      const adminFields = !access.device_id && access.role === 'chief' ? ', e.blocked_at IS NOT NULL AS blocked' : ''
      return (await tx.query(`
        SELECT ${employeeColumns}${adminFields} FROM employees e WHERE e.org_id=$1 ORDER BY e.name,e.id`, [access.org_id])).rows
    }))

    api.post<{ Body: EmployeeCreate }>('/employees', {
      config: limited(30),
      schema: { body: object({ login, name: nonBlank(120), temporaryPassword: password, role, workshopIds }) },
    }, async (request, reply) => {
      const { login, name, temporaryPassword, role, workshopIds } = request.body
      const ids = canonicalWorkshopIds(workshopIds)
      const outcome = await withAccess(request, 'write', 'chief', (tx, access) =>
        command(tx, request, access.org_id, access.employee_id, 'employee_create', [login.trim(), name.trim(), temporaryPassword, role, ids], async () => {
          if (role === 'chief') denied()
          const id = randomUUID()
          await tx.query(`
            INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
            VALUES ($1,$2,$3,$4,$5,$6,true)`, [id, access.org_id, login.trim(), name.trim(), role, await hashPassword(temporaryPassword)])
          await setWorkshops(tx, access.org_id, id, ids)
          await audit(tx, access.org_id, 'employee_created', { actor: access.employee_id, employee: id, detail: { role, workshopIds: ids } })
          return { status: 201, body: await employee(tx, access.org_id, id) }
        }),
      )
      return send(reply, outcome)
    })

    api.patch<{ Body: EmployeeUpdate; Params: { employeeId: string } }>('/employees/:employeeId', {
      schema: { params: employeeParams, body: { ...object({ role, workshopIds, blocked: { type: 'boolean' } }, []), minProperties: 1 } },
    }, async (request, reply) => {
      const id = request.params.employeeId.toLowerCase()
      const { role, blocked, workshopIds } = request.body
      const ids = workshopIds && canonicalWorkshopIds(workshopIds)
      const outcome = await withAccess(request, 'write', 'chief', (tx, access) =>
        command(tx, request, access.org_id, access.employee_id, 'employee_update', [id, role, blocked, ids], async () => {
          const previous = await employee(tx, access.org_id, id)
          if (role === 'chief' || (previous.role === 'chief' && (role !== undefined || blocked !== undefined))) denied()
          await tx.query(`
            UPDATE employees SET role=COALESCE($3,role),
              blocked_at=CASE WHEN $4 IS TRUE THEN COALESCE(blocked_at,now()) WHEN $4 IS FALSE THEN NULL ELSE blocked_at END
            WHERE org_id=$1 AND id=$2`, [access.org_id, id, role ?? null, blocked ?? null])
          if (ids && JSON.stringify(ids) !== JSON.stringify(previous.workshopIds)) {
            await setWorkshops(tx, access.org_id, id, ids)
            await tx.query('UPDATE employees SET access_revision=access_revision+1 WHERE org_id=$1 AND id=$2', [access.org_id, id])
          }
          if (blocked) await revokeEmployee(tx, access.org_id, id)
          await audit(tx, access.org_id, 'employee_updated', {
            actor: access.employee_id, employee: id,
            detail: { before: { role: previous.role, blocked: previous.blocked, workshopIds: previous.workshopIds },
              changes: { role, blocked, workshopIds: ids } },
          })
          return { status: 200, body: await employee(tx, access.org_id, id) }
        }),
      )
      return send(reply, outcome)
    })

    api.post<{ Params: { employeeId: string }; Body: { temporaryPassword: string } }>('/employees/:employeeId/password-reset', {
      config: limited(30),
      schema: { params: employeeParams, body: object({ temporaryPassword: password }) },
    }, async (request, reply) => {
      const id = request.params.employeeId.toLowerCase()
      const { temporaryPassword } = request.body
      const outcome = await withAccess(request, 'write', 'chief', (tx, access) =>
        command(tx, request, access.org_id, access.employee_id, 'employee_password_reset', [id, temporaryPassword], async () => {
          await employee(tx, access.org_id, id)
          const previous = await tx.query<{ password_hash: string }>(
            'SELECT password_hash FROM employees WHERE org_id=$1 AND id=$2', [access.org_id, id],
          )
          if (await verifyPassword(previous.rows[0].password_hash, temporaryPassword)) invalid('Задайте другой временный пароль')
          await tx.query('UPDATE employees SET password_hash=$3,must_change_password=true WHERE org_id=$1 AND id=$2',
            [access.org_id, id, await hashPassword(temporaryPassword)])
          await revokeEmployee(tx, access.org_id, id)
          await audit(tx, access.org_id, 'password_reset', { actor: access.employee_id, employee: id })
          return { status: 204 }
        }),
      )
      return send(reply, outcome)
    })

    api.get('/devices', async request => withAccess(request, 'read', 'chief', async (tx, access) =>
      (await tx.query<Device>(`SELECT ${deviceColumns} FROM devices WHERE org_id=$1 ORDER BY status DESC,id`, [access.org_id])).rows,
    ))

    api.post<{ Body: DeviceRegistration }>('/devices', {
      config: limited(30),
      schema: { body: object({ organizationId: uuid, deviceId: uuid, publicKey: text(256) }) },
    }, async (request, reply) => {
      const org = request.body.organizationId.toLowerCase()
      const id = request.body.deviceId.toLowerCase()
      const key = deviceKey(request.body.publicKey)
      const outcome = await transaction(db, async tx => {
        const found = await tx.query('SELECT 1 FROM organizations WHERE id=$1', [org])
        if (!found.rowCount) denied()
        await lockOrganization(tx, org)
        return command(tx, request, org, `device:${id}`, 'device_register', [id, key.toString('base64')], async () => {
          const created = await tx.query<Device>(`
            INSERT INTO devices (id,org_id,public_key,status,approval_epoch) VALUES ($1,$2,$3,'pending',0)
            ON CONFLICT DO NOTHING RETURNING ${deviceColumns}`, [id, org, key])
          if (created.rows[0]) {
            await audit(tx, org, 'device_registered', { device: id })
            return { status: 201, body: created.rows[0] }
          }
          const existing = await tx.query<Device>(
            `SELECT ${deviceColumns} FROM devices WHERE org_id=$1 AND id=$2 AND public_key=$3`, [org, id, key],
          )
          if (!existing.rows[0]) fail(409, 'idempotency_mismatch', 'Невозможно зарегистрировать это устройство')
          return { status: 201, body: existing.rows[0] }
        })
      })
      return send(reply, outcome)
    })

    api.post<{ Params: { deviceId: string } }>('/devices/:deviceId/challenge', {
      config: limited(30), schema: { params: deviceParams },
    }, async request => {
      const id = randomUUID()
      const nonce = randomBytes(32)
      const outcome = await transaction(db, async tx => {
        await tx.query('DELETE FROM device_challenges WHERE expires_at<=clock_timestamp()')
        return tx.query(`
          INSERT INTO device_challenges (id,org_id,device_id,nonce,approval_epoch,expires_at)
          SELECT $1,org_id,id,$2,approval_epoch,clock_timestamp()+interval '2 minutes'
          FROM devices WHERE id=$3 AND status='approved'`, [id, nonce, request.params.deviceId])
      })
      if (!outcome.rowCount) notApproved()
      return { challengeId: id, nonce: nonce.toString('base64url') }
    })

    api.post<{ Body: DeviceDecision; Params: { deviceId: string } }>('/devices/:deviceId/decision', {
      schema: { params: deviceParams, body: object({ status: { type: 'string', enum: ['approved', 'revoked'] }, reason: nonBlank(300) }) },
    }, async (request, reply) => {
      const id = request.params.deviceId.toLowerCase()
      const { status, reason } = request.body
      const outcome = await withAccess(request, 'write', 'chief', (tx, access) =>
        command(tx, request, access.org_id, access.employee_id, 'device_decision', [id, status, reason], async () => {
          const result = await tx.query<Device>(`
            UPDATE devices SET status=$3,approval_epoch=approval_epoch+CASE WHEN status=$3 THEN 0 ELSE 1 END
            WHERE org_id=$1 AND id=$2 RETURNING ${deviceColumns}`, [access.org_id, id, status])
          const device = result.rows[0] ?? denied()
          if (status === 'revoked') {
            await tx.query('UPDATE sessions SET revoked_at=now() WHERE org_id=$1 AND device_id=$2 AND revoked_at IS NULL', [access.org_id, id])
            await tx.query('DELETE FROM device_challenges WHERE org_id=$1 AND device_id=$2', [access.org_id, id])
          }
          await audit(tx, access.org_id, `device_${status}`, {
            actor: access.employee_id, device: id, reason: reason.trim(), detail: { approvalEpoch: device.approvalEpoch },
          })
          return { status: 200, body: device }
        }),
      )
      return send(reply, outcome)
    })
  }, { prefix: '/api/v1' })
  return app
}
