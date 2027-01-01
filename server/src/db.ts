import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import argon2 from 'argon2'
import pg from 'pg'
import type { Pool, PoolClient } from 'pg'

export type Environment = 'test' | 'production'
export const roles = ['chief', 'technologist', 'supervisor', 'operator', 'warehouse', 'qa'] as const
export const uuidPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
export const minPassword = 12
export const maxPassword = 128

export const randomSecret = () => randomBytes(32).toString('base64url')
export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest()
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1)
      .map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}'
  }
  return JSON.stringify(value)
}

export const hashPassword = (password: string) => argon2.hash(password, {
  type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1,
})
export const verifyPassword = (hash: string, password: string) => argon2.verify(hash, password)

export function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name}`)
  return value
}

export function parseEnvironment(value: string): Environment {
  if (value !== 'test' && value !== 'production') throw new Error('APP_ENV must be test or production')
  return value
}

export function connect(connectionString: string) {
  return new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000, options: '-c search_path=public,pg_catalog' })
}

export async function transaction<T>(
  pool: Pool, run: (tx: PoolClient) => Promise<T>, mode: 'default' | 'read-only' | 'read-committed' = 'default',
) {
  const tx = await pool.connect()
  try {
    await tx.query({
      default: 'BEGIN',
      'read-only': 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      'read-committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
    }[mode])
    const result = await run(tx)
    await tx.query('COMMIT')
    return result
  } catch (error) {
    await tx.query('ROLLBACK')
    throw error
  } finally {
    tx.release()
  }
}

export async function lockOrganization(tx: PoolClient, orgId: string) {
  // ponytail: security writes serialize per organization. Row-level locking is an option if measured admin contention warrants it.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [orgId])
}

export async function installation(db: Pool | PoolClient, environment: Environment) {
  const result = await db.query<{ id: string; environment: string; sync_epoch: string }>('SELECT id, environment, sync_epoch FROM app_installation')
  const row = result.rows[0]
  if (!row || row.environment !== environment) throw new Error('Database belongs to a different environment or needs migration')
  return row
}

export async function migrate(pool: Pool, environment: Environment, runtimeRole: string) {
  const directory = new URL('../migrations/', import.meta.url)
  const files = (await readdir(directory)).filter(name => /^\d+_.+\.sql$/.test(name)).sort()
  await transaction(pool, async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(681101)')
    const role = await tx.query<{ allowed: boolean }>(`
      SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls
        AND NOT pg_has_role(oid, current_user, 'MEMBER')
        AND NOT has_schema_privilege(oid, 'public', 'CREATE') AS allowed
      FROM pg_roles WHERE rolname = $1`, [runtimeRole])
    if (!role.rows[0]?.allowed) throw new Error('APP_DB_ROLE must be a separate login with limited privileges')
    await tx.query(`
      CREATE TABLE IF NOT EXISTS c11_migrations (
        filename text PRIMARY KEY, checksum bytea NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )`)
    const applied = await tx.query<{ filename: string; checksum: Buffer }>('SELECT filename, checksum FROM c11_migrations')
    const checksums = new Map(applied.rows.map(row => [row.filename, row.checksum]))
    if (applied.rows.some(row => !files.includes(row.filename))) throw new Error('Database has a migration unknown to this build')
    for (const filename of files) {
      const sql = await readFile(new URL(filename, directory), 'utf8')
      const checksum = hashSecret(sql)
      const previous = checksums.get(filename)
      if (previous) {
        if (!previous.equals(checksum)) throw new Error(`Migration checksum mismatch in ${filename}`)
        continue
      }
      await tx.query(sql)
      await tx.query('INSERT INTO c11_migrations (filename, checksum) VALUES ($1, $2)', [filename, checksum])
    }
    await tx.query('INSERT INTO app_installation (singleton,environment,id) VALUES (true, $1, $2) ON CONFLICT DO NOTHING', [environment, randomUUID()])
    await installation(tx, environment)
    const roleName = pg.escapeIdentifier(runtimeRole)
    await tx.query(`
      GRANT USAGE ON SCHEMA public TO ${roleName};
      GRANT SELECT ON app_installation, organizations, workshops, employees, employee_workshops,
        devices, sessions, device_challenges, command_idempotency, server_events, event_processing,
        event_variants, production_order_drafts, draft_devices, server_changes, device_sync_state, private_device_backups TO ${roleName};
      GRANT INSERT ON employees, employee_workshops, devices, sessions, device_challenges,
        command_idempotency, security_audit, server_events, event_processing, event_variants,
        production_order_drafts, draft_devices, server_changes, device_sync_state, private_device_backups TO
        ${roleName};
      GRANT UPDATE (status,revision,reason_code,conflict_id) ON event_processing TO ${roleName};
      GRANT UPDATE (revision,spec,updated_at,event_id) ON production_order_drafts TO ${roleName};
      GRANT UPDATE (sequence) ON device_sync_state TO ${roleName};
      GRANT UPDATE (role, password_hash, must_change_password, blocked_at, access_revision) ON employees TO ${roleName};
      GRANT UPDATE (status, approval_epoch) ON devices TO ${roleName};
      GRANT UPDATE (revoked_at) ON sessions TO ${roleName};
      GRANT DELETE ON employee_workshops, device_challenges TO ${roleName};
      GRANT SELECT, INSERT ON items TO ${roleName};
      GRANT SELECT, INSERT ON locations, opening_rows, lots, handling_units, stock_positions, physical_actions, stock_movements TO ${roleName};
      GRANT UPDATE (physical_quantity) ON stock_positions TO ${roleName};
      GRANT SELECT, INSERT ON transfers, warehouse_transfer_receipts TO ${roleName};
      REVOKE ALL PRIVILEGES ON workshop_rooms FROM ${roleName};
      REVOKE UPDATE (input_check_required) ON lots FROM ${roleName};
      GRANT SELECT, INSERT ON incoming_quality_versions, incoming_quality_cases, incoming_quality_reviews,
        quality_holds, quality_reports, quality_decisions, file_attachments, file_chunks, quality_report_files TO ${roleName};
      GRANT UPDATE (verified_at) ON file_attachments TO ${roleName};
      GRANT SELECT ON production_quality_history, active_quality_holds, transferable_quality_holds, received_damage TO ${roleName};
      GRANT SELECT, INSERT ON reservations, start_authorizations, measurements, measurement_corrections TO ${roleName};
      GRANT UPDATE (remaining) ON reservations TO ${roleName};
      GRANT UPDATE (used_at) ON start_authorizations TO ${roleName};
      GRANT SELECT, INSERT ON tech_cards, tech_card_versions, tech_card_version_decisions TO ${roleName};
      GRANT SELECT, INSERT ON production_orders, production_order_versions, order_decisions, operation_version_acknowledgements, operation_version_applications, mix_version_errors, submission_resolutions TO ${roleName};
      GRANT UPDATE (status,current_version_id,approved_version_id) ON production_orders TO ${roleName};
      GRANT SELECT, INSERT ON route_confirmations, operations, operation_dependencies, operation_issues, operation_assignments, workshop_queue_reorders, material_requests TO ${roleName};
      GRANT SELECT ON current_mix_errors, closed_operations, current_operation_assignments TO ${roleName};
    `)
  })
}

export async function audit(
  tx: PoolClient, org: string, action: string,
  { actor = null, employee = null, device = null, reason = null, detail = {} }:
  { actor?: string | null; employee?: string | null; device?: string | null; reason?: string | null; detail?: object } = {},
) {
  await tx.query(`
    INSERT INTO security_audit (id, org_id, actor_id, employee_id, device_id, action, reason, detail)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [randomUUID(), org, actor, employee, device, action, reason, detail])
}

export async function bootstrap(pool: Pool, environment: Environment, organization: string, login: string, name: string, workshops: string[]) {
  if (!organization.trim() || organization.length > 120 || !name.trim() || name.length > 120 ||
      !login.trim() || login.length > 64 || login.includes('\0') || !workshops.length ||
      new Set(workshops).size !== workshops.length || workshops.some(code => !code.trim() || code.length > 80)) {
    throw new Error('Expected organization name, chief login and name, and unique workshop codes')
  }
  const temporaryPassword = randomSecret()
  const passwordHash = await hashPassword(temporaryPassword)
  return transaction(pool, async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(681101)')
    await installation(tx, environment)
    if ((await tx.query('SELECT 1 FROM organizations LIMIT 1')).rowCount) {
      throw new Error('Bootstrap is available only on an empty installation')
    }
    const orgId = randomUUID()
    const chiefId = randomUUID()
    await tx.query('INSERT INTO organizations (id, name) VALUES ($1,$2)', [orgId, organization])
    await tx.query(`
      INSERT INTO employees (id,org_id,login,name,role,password_hash,must_change_password)
      VALUES ($1,$2,$3,$4,'chief',$5,true)`, [chiefId, orgId, login.trim(), name.trim(), passwordHash])
    for (const code of workshops) {
      await tx.query('INSERT INTO workshops (id,org_id,code) VALUES ($1,$2,$3)', [randomUUID(), orgId, code])
    }
    await audit(tx, orgId, 'chief_bootstrapped', { employee: chiefId })
    return { organizationId: orgId, login: login.trim(), temporaryPassword }
  })
}
