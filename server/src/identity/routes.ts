import { createPublicKey, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { audit, hashPassword, lockOrganization, maxPassword, minPassword, roles, transaction, uuidPattern, verifyPassword } from '../db.js'
import type { AuthorizedActor, RouteAccess } from './route-access.js'

type Role = typeof roles[number]
export type DeviceStatus = 'pending' | 'approved' | 'revoked'
type Employee = { employeeId: string; name: string; role: Role; workshopIds: string[] }
type Device = { deviceId: string; status: DeviceStatus; approvalEpoch: number }
type EmployeeCreate = { name: string; login: string; role: Role; workshopIds: string[]; temporaryPassword: string }
type EmployeeUpdate = { role?: Role; workshopIds?: string[]; blocked?: boolean }
type DeviceRegistration = { organizationId: string; deviceId: string; publicKey: string }
type DeviceDecision = { status: 'approved' | 'revoked'; reason: string }

const uuid = { type: 'string', pattern: uuidPattern }
const text = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength })
const nonBlank = (maxLength: number) => ({ ...text(maxLength), pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' })
export const password = text(maxPassword, minPassword)
export const login = nonBlank(64)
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

async function employee(db: PoolClient, org: string, id: string, fail: RouteAccess['fail']) {
  const result = await db.query<Employee & { blocked: boolean }>(`
    SELECT ${employeeColumns}, e.blocked_at IS NOT NULL AS blocked FROM employees e WHERE e.org_id=$1 AND e.id=$2`, [org, id])
  return result.rows[0] ?? fail(404, 'not_found', 'Запись не найдена')
}

async function workshops(db: PoolClient, access: Pick<AuthorizedActor, 'org_id' | 'employee_id' | 'role'>) {
  const filter = access.role === 'chief' ? '' : `
    AND EXISTS (SELECT 1 FROM employee_workshops ew
      WHERE ew.org_id=w.org_id AND ew.workshop_id=w.id AND ew.employee_id=$2)`
  return (await db.query<{ workshopId: string; code: string }>(
    `SELECT w.id AS "workshopId", w.code FROM workshops w WHERE w.org_id=$1 ${filter} ORDER BY w.code, w.id`,
    access.role === 'chief' ? [access.org_id] : [access.org_id, access.employee_id],
  )).rows
}

export async function ownProfile(tx: PoolClient, access: AuthorizedActor, fail: RouteAccess['fail']) {
  const { employeeId, name, role, workshopIds } = await employee(tx, access.org_id, access.employee_id, fail)
  const assigned = (await workshops(tx, access)).filter(workshop => workshopIds.includes(workshop.workshopId))
  return { employee: { employeeId, name, role, workshopIds }, workshops: assigned }
}

async function setWorkshops(db: PoolClient, org: string, id: string, ids: string[], fail: RouteAccess['fail']) {
  const found = await db.query('SELECT id FROM workshops WHERE org_id=$1 AND id=ANY($2::uuid[])', [org, ids])
  if (found.rowCount !== ids.length) fail(400, 'invalid_request', 'Выберите участки своей организации')
  await db.query('DELETE FROM employee_workshops WHERE org_id=$1 AND employee_id=$2', [org, id])
  await db.query(`
    INSERT INTO employee_workshops (org_id,employee_id,workshop_id)
    SELECT $1,$2,unnest($3::uuid[])`, [org, id, ids])
}

export async function revokeEmployee(db: PoolClient, org: string, id: string) {
  await db.query('UPDATE sessions SET revoked_at=now() WHERE org_id=$1 AND employee_id=$2 AND revoked_at IS NULL', [org, id])
}

function canonicalWorkshopIds(ids: string[], fail: RouteAccess['fail']) {
  const normalized = ids.map(id => id.toLowerCase()).sort()
  if (new Set(normalized).size !== ids.length) fail(400, 'invalid_request', 'Повторяющийся участок')
  return normalized
}

export function decodeBase64(value: string, fail: RouteAccess['fail']) {
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.toString('base64') !== value) fail(400, 'invalid_request', 'Ожидается Base64')
  return bytes
}

function deviceKey(value: string, fail: RouteAccess['fail']) {
  try {
    const key = createPublicKey({ key: decodeBase64(value, fail), format: 'der', type: 'spki' })
    if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') {
      return key.export({ format: 'der', type: 'spki' })
    }
  } catch {
    // Key parsing failures use the same public error.
  }
  return fail(400, 'invalid_request', 'Ожидается открытый ключ EC P-256 в DER SPKI')
}

export function registerIdentityRoutes(api: FastifyInstance, db: Pool, { fail, withAccess, command }: RouteAccess) {
  const denied = () => fail(403, 'permission_denied', 'Недостаточно полномочий')
  const notApproved = () => fail(403, 'device_not_approved', 'Требуется одобрение устройства')
  function send(reply: FastifyReply, outcome: Awaited<ReturnType<RouteAccess['command']>>) {
    return reply.code(outcome.status).send(outcome.body ?? undefined)
  }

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
    const ids = canonicalWorkshopIds(workshopIds, fail)
    const outcome = await withAccess(request, 'write', 'chief', (tx, access) =>
      command(tx, request, access.org_id, access.employee_id, 'employee_create', [login.trim(), name.trim(), temporaryPassword, role, ids], async () => {
        if (role === 'chief') denied()
        const id = randomUUID()
        await tx.query(`
          INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
          VALUES ($1,$2,$3,$4,$5,$6,true)`, [id, access.org_id, login.trim(), name.trim(), role, await hashPassword(temporaryPassword)])
        await setWorkshops(tx, access.org_id, id, ids, fail)
        await audit(tx, access.org_id, 'employee_created', { actor: access.employee_id, employee: id, detail: { role, workshopIds: ids } })
        return { status: 201, body: await employee(tx, access.org_id, id, fail) }
      }),
    )
    return send(reply, outcome)
  })

  api.patch<{ Body: EmployeeUpdate; Params: { employeeId: string } }>('/employees/:employeeId', {
    schema: { params: employeeParams, body: { ...object({ role, workshopIds, blocked: { type: 'boolean' } }, []), minProperties: 1 } },
  }, async (request, reply) => {
    const id = request.params.employeeId.toLowerCase()
    const { role, blocked, workshopIds } = request.body
    const ids = workshopIds && canonicalWorkshopIds(workshopIds, fail)
    const outcome = await withAccess(request, 'write', 'chief', (tx, access) =>
      command(tx, request, access.org_id, access.employee_id, 'employee_update', [id, role, blocked, ids], async () => {
        const previous = await employee(tx, access.org_id, id, fail)
        if (role === 'chief' || (previous.role === 'chief' && (role !== undefined || blocked !== undefined))) denied()
        await tx.query(`
          UPDATE employees SET role=COALESCE($3,role),
            blocked_at=CASE WHEN $4 IS TRUE THEN COALESCE(blocked_at,now()) WHEN $4 IS FALSE THEN NULL ELSE blocked_at END
          WHERE org_id=$1 AND id=$2`, [access.org_id, id, role ?? null, blocked ?? null])
        if (ids && JSON.stringify(ids) !== JSON.stringify(previous.workshopIds)) {
          await setWorkshops(tx, access.org_id, id, ids, fail)
          await tx.query('UPDATE employees SET access_revision=access_revision+1 WHERE org_id=$1 AND id=$2', [access.org_id, id])
        }
        if (blocked) await revokeEmployee(tx, access.org_id, id)
        await audit(tx, access.org_id, 'employee_updated', {
          actor: access.employee_id, employee: id,
          detail: { before: { role: previous.role, blocked: previous.blocked, workshopIds: previous.workshopIds },
            changes: { role, blocked, workshopIds: ids } },
        })
        return { status: 200, body: await employee(tx, access.org_id, id, fail) }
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
        await employee(tx, access.org_id, id, fail)
        const previous = await tx.query<{ password_hash: string }>(
          'SELECT password_hash FROM employees WHERE org_id=$1 AND id=$2', [access.org_id, id],
        )
        if (await verifyPassword(previous.rows[0].password_hash, temporaryPassword)) fail(400, 'invalid_request', 'Задайте другой временный пароль')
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
    const key = deviceKey(request.body.publicKey, fail)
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
}
