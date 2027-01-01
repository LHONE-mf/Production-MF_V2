import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret, uuidPattern } from '../db.js'
import { criticalMaterialReservation } from '../inventory.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { assignedOperator } from './operation-assignments.js'
import { matchesPlannedMixingQuantity } from './raw-material-demand.js'

type Material = { positionId?: string; itemId: string; quantity: string; unit: string }
type StartContext = {
  workshopId: string; versionId: string; materials: Material[];
  batch: { mass: string; unit: string }; orderId: string;
}
type StartInput = { versionId: string; requestedQuantity: string; unit: string; existingAuthorizationId?: string }
type Authorization = {
  id: string; employee_id: string; device_id: string; access_revision: string; approval_epoch: string;
  assignment_revision: number; order_version_id: string; authorized_at: Date; used_at: Date | null; same_quantity: boolean;
}
type StartReceipt = {
  startAuthorizationId: string; operationId: string; versionId: string; authorizedQuantity: string;
  unit: string; authorizedAt: string; confirmationToken?: string; confirmationSessionId?: string;
}
type ConfirmInput = { versionId: string; startAuthorizationId: string; startRequestId: string; confirmationToken: string }

const confirmationWindowSeconds = 60
const uuid = { type: 'string', pattern: uuidPattern }

export function registerCriticalStart(api: FastifyInstance, { withAccess, command, fail }: RouteAccess,
  resolve: (tx: PoolClient, org: string, orderId: string, operationId: string, versionId: string) => Promise<StartContext>,
) {
  const denied = () => fail(403, 'permission_denied', 'Критический замес запускает назначенный оператор')
  const stale = () => fail(409, 'version_stale', 'Контекст допуска изменился или допуск уже использован')

  function operatorScope(actor: AuthorizedActor) {
    if (actor.role !== 'operator' || !actor.device_id || !actor.approval_epoch) return denied()
    return actor.employee_id + ':' + actor.device_id
  }

  function matchesActor(prior: Authorization, actor: AuthorizedActor, versionId: string, revision: number) {
    return prior.order_version_id === versionId && prior.employee_id === actor.employee_id &&
      prior.device_id === actor.device_id && prior.access_revision === actor.access_revision &&
      prior.approval_epoch === actor.approval_epoch && prior.assignment_revision === revision
  }

  async function checkedContext(tx: PoolClient, actor: AuthorizedActor, operationId: string, versionId?: string) {
    const assigned = await assignedOperator(tx, actor, operationId) ?? denied()
    if (versionId && assigned.order_version_id !== versionId) return stale()
    if ((await tx.query('SELECT FROM mix_version_errors WHERE org_id=$1 AND order_id=$2', [actor.org_id, assigned.order_id])).rowCount) {
      return fail(409, 'quality_restricted', 'До разрешения ошибки версии новый запуск запрещён')
    }
    const context = await resolve(tx, actor.org_id, assigned.order_id, operationId, assigned.order_version_id)
    return { assigned, context }
  }

  async function requireDependencies(tx: PoolClient, org: string, operationId: string) {
    if ((await tx.query('SELECT 1 FROM operation_dependencies WHERE (org_id,successor_id)=($1,$2)',
      [org, operationId])).rowCount) {
      return fail(409, 'dependency_missing', 'Зависимость операции ещё не подтверждена')
    }
  }

  const params = { type: 'object', properties: { operationId: uuid }, required: ['operationId'], additionalProperties: false }

  api.get<{ Params: { operationId: string } }>('/operations/:operationId/critical-start', { schema: { params } },
    request => withAccess(request, 'read', 'active', async (tx, actor) => {
      operatorScope(actor)
      const operationId = request.params.operationId.toLowerCase()
      const { context } = await checkedContext(tx, actor, operationId)
      return { operationId, versionId: context.versionId, requestedQuantity: context.batch.mass, unit: context.batch.unit }
    }))

  async function findLiveReceipt(tx: PoolClient, actor: AuthorizedActor, scope: string,
    operationId: string, body: ConfirmInput) {
    const { rows: [receipt] } = await tx.query<{ valid: boolean; response: StartReceipt }>(`
      SELECT response, (response->>'authorizedAt')::timestamptz
        >= clock_timestamp() - make_interval(secs => $4) AS valid
      FROM command_idempotency WHERE (org_id,actor_scope,operation,request_id)=($1,$2,'critical_start',$3)
        AND status_code=200`, [actor.org_id, scope, body.startRequestId, confirmationWindowSeconds])
    if (!receipt?.valid || receipt.response.confirmationToken !== body.confirmationToken ||
        receipt.response.operationId !== operationId ||
        receipt.response.versionId !== body.versionId || receipt.response.startAuthorizationId !== body.startAuthorizationId) {
      return undefined
    }
    return receipt.response
  }

  api.post<{ Params: { operationId: string }; Body: ConfirmInput; Querystring: { recover?: 'true' } }>('/operations/:operationId/critical-start/confirm', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { params, querystring: { type: 'object', properties: { recover: { const: 'true' } }, additionalProperties: false },
      body: { type: 'object', additionalProperties: false, required: ['versionId', 'startAuthorizationId', 'startRequestId', 'confirmationToken'],
      properties: { versionId: uuid, startAuthorizationId: uuid, startRequestId: uuid, confirmationToken: uuid },
    } },
  }, async (request, reply) => {
    const operationId = request.params.operationId.toLowerCase()
    const body = request.body
    const versionId = body.versionId.toLowerCase()
    const authorizationId = body.startAuthorizationId.toLowerCase()
    const outcome = await withAccess(request, 'write', 'active', async (tx, actor) => {
      const scope = operatorScope(actor)
      const org = actor.org_id
      return command(tx, request, org, scope, 'critical_start_confirm',
        [operationId, versionId, authorizationId, body.startRequestId, body.confirmationToken], async () => {
          if (request.query.recover) {
            if (await findLiveReceipt(tx, actor, scope, operationId, body)) {
              return fail(409, 'start_confirmation_pending', 'Исходное подтверждение старта ещё может поступить')
            }
            // Persist the final outcome under this key while the same lock excludes the original command.
            return { status: 404, body: { code: 'not_found', message: 'Подтверждение старта не зарегистрировано' } }
          }
          const { assigned, context } = await checkedContext(tx, actor, operationId, versionId)
          await requireDependencies(tx, org, operationId)
          const receipt = await findLiveReceipt(tx, actor, scope, operationId, body)
          if (!receipt || receipt.confirmationSessionId !== actor.id) {
            return fail(409, 'version_stale', 'Для подтверждения старта нужна свежая онлайн-проверка')
          }
          const { rows: [prior] } = await tx.query<Authorization>(`
            SELECT * FROM start_authorizations WHERE (org_id,operation_id,id)=($1,$2,$3)`, [org, operationId, authorizationId])
          if (!prior || prior.used_at || !matchesActor(prior, actor, versionId, assigned.revision) ||
              !matchesPlannedMixingQuantity(context.batch, receipt.authorizedQuantity, receipt.unit)) return stale()
          if (!await criticalMaterialReservation(tx, org, context.workshopId, context.materials, authorizationId)) {
            return fail(409, 'quality_restricted', 'Не удалось подтвердить действующий резерв и качество')
          }
          // Keep the exact lower bound for consumption. JS Date would discard microseconds.
          const { rows: [fact] } = await tx.query<{ startedAt: string }>(`
            UPDATE start_authorizations SET used_at=clock_timestamp() WHERE (org_id,id)=($1,$2) AND used_at IS NULL
            RETURNING to_char(used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startedAt"`, [org, authorizationId])
          if (!fact) return stale()
          const { startedAt } = fact
          await audit(tx, org, 'critical_start_confirmed', { actor: actor.employee_id, device: actor.device_id,
            detail: { operationId, versionId, startAuthorizationId: authorizationId, startedAt } })
          return { status: 200, body: { operationId, versionId, startAuthorizationId: authorizationId, startedAt } }
        })
    })
    if (outcome.status === 404) return reply.code(404).send(outcome.body)
    return reply.code(outcome.status).send({ ...outcome.body as object, replayed: outcome.replayed === true })
  })

  api.post<{ Params: { operationId: string }; Body: StartInput }>('/operations/:operationId/critical-start', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      params,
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
      const scope = operatorScope(actor)
      const org = actor.org_id
      return command(tx, request, org, scope, 'critical_start', [operationId, versionId, requestedQuantity, unit, existing], async () => {
        const { assigned, context } = await checkedContext(tx, actor, operationId, versionId)
        if (!matchesPlannedMixingQuantity(context.batch, requestedQuantity, unit)) {
          return fail(409, 'quantity_exceeds_authorization', 'Объём должен совпадать с одной утверждённой партией замеса')
        }
        await requireDependencies(tx, org, operationId)

        const { rows: [prior] } = await tx.query<Authorization>(`
          SELECT *, ($3::numeric=max_quantity AND $4=unit) AS same_quantity
          FROM start_authorizations WHERE (org_id,operation_id)=($1,$2)`, [org, operationId, requestedQuantity, unit])
        if (prior || existing) {
          if (!prior || prior.id !== existing || prior.used_at || !prior.same_quantity ||
              !matchesActor(prior, actor, versionId, assigned.revision)) return stale()
        }
        const lines = await criticalMaterialReservation(tx, org, context.workshopId, context.materials, prior?.id)
        if (!lines) {
          const selected = context.materials.flatMap(line => line.positionId ? [line.positionId] : [])
          if (selected.length && (await tx.query(`SELECT FROM active_quality_holds h
            JOIN stock_positions p ON (p.org_id,p.id)=(h.org_id,h.position_id)
            JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
            WHERE h.org_id=$1 AND l.workshop_id=$2 AND p.id=ANY($3::uuid[]) AND h.reason='output_damage'`,
          [org, context.workshopId, selected])).rowCount) {
            return fail(409, 'quality_restricted', 'Выбранный выпуск изолирован из-за повреждения')
          }
          return fail(409, prior ? 'quality_restricted' : 'insufficient_quantity',
            prior ? 'Не удалось подтвердить действующий резерв и качество' : 'Недостаточно доступного сырья для полного резерва')
        }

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
          authorizedQuantity: requestedQuantity, unit, reservationIds, authorizedAt: authorizedAt.toISOString(),
          confirmationToken: randomUUID(), confirmationSessionId: actor.id } }
      })
    })
    const { confirmationSessionId: _, confirmationToken, ...receipt } = outcome.body as StartReceipt
    const replayed = outcome.replayed === true
    return reply.code(outcome.status).send({ ...receipt, replayed, ...(replayed ? {} : { confirmationToken }) })
  })
}
