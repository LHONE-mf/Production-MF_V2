import type { Pool, PoolClient } from 'pg'
import type { AuthorizedActor } from './route-access.js'
import type { DeviceStatus } from './routes.js'
import type { roles } from '../db.js'

type Session = AuthorizedActor & {
  role: typeof roles[number]; must_change_password: boolean; blocked_at: Date | null; device_status: DeviceStatus | null
}

export function bearerSecret(header?: string) {
  return header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1]
}

export async function sessions(db: Pool | PoolClient, hashes: Buffer[]) {
  const { rows } = await db.query<Session>(`
    SELECT s.id,s.org_id,s.employee_id,s.device_id,e.role,e.must_change_password,e.blocked_at,
      e.access_revision,d.approval_epoch,d.status AS device_status
    FROM sessions s JOIN employees e ON e.org_id=s.org_id AND e.id=s.employee_id
    LEFT JOIN devices d ON d.org_id=s.org_id AND d.id=s.device_id
    WHERE s.token_hash=ANY($1::bytea[]) AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`, [hashes])
  return rows
}

export async function activeDevices(db: PoolClient, hashes: Buffer[]) {
  return (await sessions(db, hashes)).filter(row =>
    row.device_id && row.device_status === 'approved' && !row.blocked_at && !row.must_change_password)
}
