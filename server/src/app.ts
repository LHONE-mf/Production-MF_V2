import { createHmac, hkdfSync, randomUUID, timingSafeEqual, verify } from 'node:crypto'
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
  randomSecret, roles, transaction, uuidPattern, verifyPassword,
} from './db.js'
import type { Environment } from './db.js'
import { registerDraftSync } from './sync/drafts.js'
import { registerCatalog } from './catalog.js'
import { registerIncomingQuality } from './incoming-quality.js'
import { registerWarehouseTransferReceipts } from './orders/warehouse-transfer-receipts.js'
import { registerInventory } from './inventory.js'
import { registerOpening } from './documents/opening.js'
import { registerProductionOrders } from './orders/production-orders.js'
import { registerTechCards } from './documents/tech-cards.js'
import { decodeBase64, login, ownProfile, password, registerIdentityRoutes, revokeEmployee } from './identity/routes.js'
import { bearerSecret, sessions } from './identity/session-read.js'
import { registerSignals } from './sync/signals.js'
import type { AuthorizedActor, RouteAccess } from './identity/route-access.js'

type Role = typeof roles[number]
type Access = AuthorizedActor & {
  role: Role; must_change_password: boolean; id: string; secret: string;
}
type Credentials = { organizationId: string; login: string; password: string }
type Login = Credentials & { deviceId?: string; challengeId?: string; deviceSignature?: string }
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

const sessionCookie = 'mf_session'
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const inventoryWebRoles = new Set(['warehouse', 'qa'])
const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'strict' } as const
const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength })
const object = (properties: object, required: string[] = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const limited = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } })

export async function buildApp(options: {
  db: Pool; environment: Environment; webOrigin: string; signingSecret: Buffer;
  receiptWarningSeconds?: string;
  testBatchLoader?: Parameters<typeof registerProductionOrders>[2];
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

  const signals = registerSignals(app.server, db)
  app.addHook('preClose', signals.close)

  const mac = (purpose: string, data: string) =>
    createHmac('sha256', signingSecret).update(`${instance.id}:${purpose}:${data}`).digest()
  const csrf = (secret: string) => mac('csrf', secret).toString('base64url')

  function requireOrigin(request: FastifyRequest) {
    if (request.headers.origin !== webOrigin) denied()
  }

  function requireWebSessionToken(request: FastifyRequest, secret: string) {
    const header = request.headers['x-csrf-token']
    if (typeof header !== 'string' || !tokenPattern.test(header) ||
        !timingSafeEqual(Buffer.from(header), Buffer.from(csrf(secret)))) denied()
  }

  function requireCsrf(request: FastifyRequest, secret: string) {
    requireOrigin(request)
    requireWebSessionToken(request, secret)
  }

  async function withAccess<T>(
    request: FastifyRequest,
    mode: 'read' | 'write',
    requirement: 'session' | Parameters<RouteAccess['withAccess']>[2],
    run: (tx: PoolClient, access: Access) => Promise<T>,
    options?: Parameters<RouteAccess['withAccess']>[4],
  ) {
    const authorization = request.headers.authorization
    const bearer = authorization !== undefined
    const secret = bearer ? bearerSecret(authorization) : request.cookies[sessionCookie]
    if (!secret || !tokenPattern.test(secret)) return unauthenticated()
    if (!bearer && mode === 'write') requireCsrf(request, secret)
    const tokenHash = hashSecret(secret)
    return transaction(db, async tx => {
      if (mode === 'write') {
        // The session lookup precedes the lock. Subsequent statements must see the previous writer's commit.
        const result = await tx.query<{ org_id: string }>('SELECT org_id FROM sessions WHERE token_hash=$1 AND revoked_at IS NULL', [tokenHash])
        if (!result.rows[0]) return unauthenticated()
        await lockOrganization(tx, result.rows[0].org_id)
      }
      const [access] = await sessions(tx, [tokenHash])
      if (!access || Boolean(access.device_id) !== bearer) return unauthenticated()
      if (access.blocked_at) fail(403, 'account_blocked', 'Учётная запись заблокирована')
      if (bearer && access.device_status !== 'approved') notApproved()
      if (!bearer && access.role !== 'chief' &&
          !(inventoryWebRoles.has(access.role) && ['session', 'inventory', 'catalog'].includes(requirement)) &&
          !(access.role === 'technologist' && ['session', 'engineering', 'catalog'].includes(requirement))) denied()
      if (requirement !== 'session' && access.must_change_password) {
        fail(403, 'password_change_required', 'Сначала установите новый пароль')
      }
      if (requirement === 'chief' && access.role !== 'chief') denied()
      if (options?.bindWebSession) {
        if (bearer) denied()
        requireWebSessionToken(request, secret)
      }
      return run(tx, { ...access, secret })
    }, mode === 'read' ? 'read-only' : 'read-committed')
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

  const command = idempotentCommand(mac)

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
        const signature = decodeBase64(body.deviceSignature, fail)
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
        const reason = account.blocked_at ? 'blocked' : !device && account.role !== 'chief' && account.role !== 'technologist' && !inventoryWebRoles.has(account.role) ? 'web_role' : null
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

    const profile = (tx: PoolClient, access: AuthorizedActor) => ownProfile(tx, access, fail)
    api.get('/me', request => withAccess(request, 'read', 'active', profile))
    const backupKey = Buffer.from(hkdfSync('sha256', signingSecret, instance.id, `mf-private-backup:${environment}:v1`, 32))
    const previewMix = registerProductionOrders(api, { fail, withAccess, command },
      environment === 'test' ? options.testBatchLoader : undefined)
    registerDraftSync(api, { previewMix, receiptChanged: signals.receiptChanged, db, environment, instanceId: instance.id, syncEpoch: instance.sync_epoch, backupKey, mac, fail, withAccess, command, profile })
    registerCatalog(api, { fail, withAccess, command })
    registerInventory(api, { fail, withAccess, command })
    registerOpening(api, { fail, withAccess, command })
    registerWarehouseTransferReceipts(api, { fail, withAccess, command }, options.receiptWarningSeconds)
    registerIncomingQuality(api, { fail, withAccess, command })
    registerTechCards(api, { fail, withAccess, command })

    registerIdentityRoutes(api, db, { fail, withAccess, command })
  }, { prefix: '/api/v1' })
  return app
}

export function idempotentCommand(mac: (purpose: string, data: string) => Buffer) {
  return async function command(
    tx: PoolClient, request: FastifyRequest, org: string, actor: string, operation: string,
    input: unknown[], run: () => Promise<Outcome>, onMismatch?: (previous: unknown) => Promise<void>,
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
        const message = 'Этот ключ уже использован для другой команды'
        if (!onMismatch) return fail(409, 'idempotency_mismatch', message)
        // Commit evidence of conflicting originals without executing the command.
        await onMismatch(row.response)
        return { status: 409, body: { code: 'idempotency_mismatch', message } }
      }
      return { status: row.status_code, body: row.response, replayed: true as const }
    }
    const result = await run()
    await tx.query(`
      INSERT INTO command_idempotency (org_id,actor_scope,operation,request_id,request_fingerprint,status_code,response)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [org, actor, operation, id, fingerprint, result.status, result.body ?? null])
    return result
  }
}
