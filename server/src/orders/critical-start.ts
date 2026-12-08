import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import { criticalMaterialReservation } from '../inventory.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { matchesPlannedMixingQuantity } from './raw-material-demand.js'

type Material = { itemId: string; quantity: string; unit: string }
type StartContext = {
  workshopId: string; versionId: string; materials: Material[];
  batch: { mass: string; unit: string }; orderId: string;
}
type StartInput = { versionId: string; requestedQuantity: string; unit: string; existingAuthorizationId?: string }
type Authorization = {
  id: string; employee_id: string; device_id: string; access_revision: string; approval_epoch: string;
  assignment_revision: number; order_version_id: string; authorized_at: Date; used_at: Date | null; same_quantity: boolean;
}
const uuid = { type: 'string', pattern: uuidPattern }

export function registerCriticalStart(api: FastifyInstance, { withAccess, command, fail }: RouteAccess,
  resolve: (tx: PoolClient, org: string, orderId: string, operationId: string, versionId: string) => Promise<StartContext>,
) {
  const denied = () => fail(403, 'permission_denied', 'Критический замес запускает назначенный оператор')
  const stale = () => fail(409, 'version_stale', 'Контекст допуска изменился или допуск уже использован')

  async function assignment(tx: PoolClient, actor: AuthorizedActor, operationId: string) {
    const { rows: [assigned] } = await tx.query<{ revision: number; order_id: string; order_version_id: string }>(`
      SELECT a.revision,i.order_id,i.order_version_id
      FROM operation_issues i
      JOIN operations o ON (o.org_id,o.id)=(i.org_id,i.operation_id)
      JOIN current_operation_assignments a ON (a.org_id,a.operation_id)=(i.org_id,i.operation_id)
      JOIN employee_workshops ew ON (ew.org_id,ew.workshop_id)=(o.org_id,o.workshop_id)
      WHERE (i.org_id,i.operation_id,ew.employee_id)=($1,$2,$3)
        AND (a.employee_id=$3 OR $3=ANY(a.crew_employee_ids))`, [actor.org_id, operationId, actor.employee_id])
    return assigned ?? denied()
  }

  api.post<{ Params: { operationId: string }; Body: StartInput }>('/operations/:operationId/critical-start', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      params: { type: 'object', properties: { operationId: uuid }, required: ['operationId'], additionalProperties: false },
      body: { type: 'object', additionalProperties: false, required: ['versionId', 'requestedQuantity', 'unit'],
        properties: { versionId: uuid, existingAuthorizationId: uuid,
          requestedQuantity: { type: 'string', maxLength: 36, pattern: '^([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)$' },
          unit: { type: 'string', minLength: 1, maxLength: 32 },
        } },
    },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const { requestedQuantity, unit } = request.body
    const versionId = request.body.versionId.toLowerCase()
    const existing = request.body.existingAuthorizationId?.toLowerCase()
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      if (actor.role !== 'operator' || !actor.device_id || !actor.approval_epoch) return denied()
      const org = actor.org_id
      const scope = actor.employee_id + ':' + actor.device_id
      return command(tx, request, org, scope, 'critical_start', [operationId, versionId, requestedQuantity, unit, existing], async () => {
        const assigned = await assignment(tx, actor, operationId)
        if (assigned.order_version_id !== versionId) return stale()
        const context = await resolve(tx, org, assigned.order_id, operationId, versionId)
        if (!matchesPlannedMixingQuantity(context.batch, requestedQuantity, unit)) {
          return fail(409, 'quantity_exceeds_authorization', 'Объём должен совпадать с одной утверждённой партией замеса')
        }
        if ((await tx.query('SELECT 1 FROM operation_dependencies WHERE (org_id,successor_id)=($1,$2)',
          [org, operationId])).rowCount) {
          return fail(409, 'dependency_missing', 'Зависимость операции ещё не подтверждена')
        }

        const { rows: [prior] } = await tx.query<Authorization>(`
          SELECT *, ($3::numeric=max_quantity AND $4=unit) AS same_quantity
          FROM start_authorizations WHERE (org_id,operation_id)=($1,$2)`, [org, operationId, requestedQuantity, unit])
        if (prior || existing) {
          if (!prior || prior.id !== existing || prior.used_at || !prior.same_quantity ||
              prior.order_version_id !== versionId || prior.employee_id !== actor.employee_id || prior.device_id !== actor.device_id ||
              prior.access_revision !== actor.access_revision || prior.approval_epoch !== actor.approval_epoch ||
              prior.assignment_revision !== assigned.revision) return stale()
        }
        const lines = await criticalMaterialReservation(tx, org, context.workshopId, context.materials, prior?.id)
        if (!lines) return fail(409, prior ? 'quality_restricted' : 'insufficient_quantity',
          prior ? 'Не удалось подтвердить действующий резерв и качество' : 'Недостаточно доступного сырья для полного резерва')

        const startAuthorizationId = prior?.id ?? randomUUID()
        const reservationIds = []
        const { rows: [{ at: authorizedAt }] } = await tx.query<{ at: Date }>('SELECT clock_timestamp() AS at')
        if (prior) {
          reservationIds.push(...lines.map(line => line.reservationId))
        } else {
          const eventId = randomUUID()
          const original = canonicalJson({
            type: 'critical_start_authorized', eventId, operationId, versionId, startAuthorizationId,
            requestedQuantity, unit, authorId: actor.employee_id, deviceId: actor.device_id, authorizedAt: authorizedAt.toISOString(),
          })
          await tx.query(`INSERT INTO server_events
            (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
            VALUES ($1,$2,$3,$4,'critical_start_authorized',$5,$6,$7)`,
          [org, eventId, actor.employee_id, actor.device_id, original, hashSecret(original), actor.access_revision])
          await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
          await tx.query(`INSERT INTO start_authorizations
            (org_id,id,operation_id,order_id,order_version_id,event_id,employee_id,device_id,
              access_revision,approval_epoch,assignment_revision,max_quantity,unit,authorized_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [org, startAuthorizationId, operationId, context.orderId, versionId, eventId, actor.employee_id, actor.device_id,
            actor.access_revision, actor.approval_epoch, assigned.revision, requestedQuantity, unit, authorizedAt])
          for (const line of lines) {
            const id = randomUUID()
            await tx.query(`INSERT INTO reservations (org_id,id,position_id,quantity,remaining,authorization_id)
              VALUES ($1,$2,$3,$4,$4,$5)`, [org, id, line.positionId, line.quantity, startAuthorizationId])
            reservationIds.push(id)
          }
        }
        await audit(tx, org, prior ? 'critical_start_revalidated' : 'critical_start_authorized', {
          actor: actor.employee_id, device: actor.device_id, detail: { operationId, versionId, startAuthorizationId, reservationIds },
        })
        return { status: 200, body: { startAuthorizationId, operationId, versionId,
          authorizedQuantity: requestedQuantity, unit, reservationIds, authorizedAt: authorizedAt.toISOString() } }
      })
    })
    return reply.code(outcome.status).send({ ...outcome.body as object, replayed: outcome.replayed === true })
  })
}
