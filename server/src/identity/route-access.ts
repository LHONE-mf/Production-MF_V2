import type { FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'

export type AuthorizedActor = {
  id: string; org_id: string; employee_id: string; role: string; device_id: string | null;
  access_revision: string; approval_epoch: string | null;
}

export type RouteAccess = {
  fail: (status: number, code: string, message: string, detail?: object) => never;
  withAccess: <T>(request: FastifyRequest, mode: 'read' | 'write', requirement: 'active' | 'chief' | 'inventory' | 'engineering' | 'catalog',
    run: (tx: PoolClient, access: AuthorizedActor) => Promise<T>, options?: { bindWebSession?: boolean }) => Promise<T>;
  command: (tx: PoolClient, request: FastifyRequest, org: string, actor: string, operation: string,
    input: unknown[], run: () => Promise<{ status: number; body?: unknown }>, onMismatch?: (previous: unknown) => Promise<void>) => Promise<{ status: number; body?: unknown; replayed?: true }>;
}
