import { currentBatch, requireOpenMix } from './mixing-batch.js'
import { randomUUID } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret } from '../../db.js'
import { massInMilligrams } from '../../documents/order-planning.js'
import type { AuthorizedActor, RouteAccess } from '../../identity/route-access.js'
import { reservedMixingInputs } from '../../inventory.js'

export type Consumption = {
  lossReason?: string; expectedReservedRemaining?: string;
  versionId: string; physicalActionId: string; reservationId: string; positionId: string; lotId: string;
  handlingUnitId: string; occurredAt: string; quantity: string; remainingObserved: string; lossObserved: string; unit: string;
}

type Batch = { operationId: string; orderId: string; versionId: string }

// withAccess(write) holds the same organization lock as reservation, assignment and quality changes.
export async function consumeMixingInput(tx: PoolClient, actor: AuthorizedActor, batch: Batch,
  request: FastifyRequest<{ Body: Consumption }>, command: RouteAccess['command'], fail: RouteAccess['fail']) {
  const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
  const { operationId, versionId: startVersion } = batch
  const input = request.body
  const { physicalActionId, reservationId, positionId, occurredAt, quantity, remainingObserved, lossObserved } = input
  const scope = authorId + ':' + deviceId
  const kind = 'material_consumed'
  const requestId = String(request.headers['idempotency-key']).toLowerCase()
  const action = { type: kind, authorId, deviceId, operationId, input }
  const fingerprint = hashSecret(canonicalJson(action))

  async function conflict(eventId: string) {
    const original = canonicalJson({ ...action, requestId })
    const saved = await tx.query(`
      INSERT INTO event_variants (id,event_id,original,original_hash) VALUES ($1,$2,$3,$4)
      ON CONFLICT (event_id,original_hash) DO NOTHING`, [randomUUID(), eventId, original, hashSecret(original)])
    if (saved.rowCount) await audit(tx, org, 'material_consumption_conflict', {
      actor: authorId, device: deviceId, detail: { eventId, physicalActionId, operationId },
    })
  }

  return command(tx, request, org, scope, kind, [operationId, canonicalJson(input)], async () => {
    // A replacement request key can refer to an already applied physical action.
    const { rows: [prior] } = await tx.query<{ event_id: string; input_hash: Buffer; response: unknown }>(`
      SELECT a.event_id,a.input_hash,c.response FROM physical_actions a
      JOIN server_events e ON (e.org_id,e.event_id)=(a.org_id,a.event_id)
      LEFT JOIN command_idempotency c ON (c.org_id,c.actor_scope,c.operation)=(a.org_id,$3,'material_consumed')
        AND c.request_id::text=e.original::jsonb->>'requestId'
      WHERE (a.org_id,a.action_id)=($1,$2)`, [org, physicalActionId, scope])
    if (prior) {
      if (prior.input_hash.equals(fingerprint) && prior.response) return { status: 201, body: prior.response }
      await conflict(prior.event_id)
      return { status: 409, body: { code: 'idempotency_mismatch', message: 'Физическое действие уже зарегистрировано' } }
    }

    await requireOpenMix(tx, org, operationId, fail)
    const sources = await reservedMixingInputs(tx, org, operationId, startVersion)
    const { effective: { version: versionId } } = await currentBatch(tx, actor, operationId, fail)
    const source = sources.find(row => row.reservationId === reservationId.toLowerCase())
    if (!source || input.versionId.toLowerCase() !== versionId || source.positionId !== positionId.toLowerCase() ||
        source.lotId !== input.lotId.toLowerCase() || source.handlingUnitId !== input.handlingUnitId.toLowerCase() ||
        source.unit !== input.unit) {
      return fail(409, 'version_stale', 'Проверьте версию ПЗ, резерв, упаковку и единицу материала')
    }
    if (!source.eligible) return fail(409, 'quality_restricted', 'Проверьте состояние сырья и обеспечение резервов')
    const { rows: [start] } = await tx.query<{ id: string }>(`
      SELECT a.id FROM reservations r JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
      WHERE (r.org_id,r.id,a.operation_id,a.order_version_id)=($1,$2,$3,$4)
        AND $5::timestamptz BETWEEN a.used_at AND clock_timestamp()`, [org, reservationId, operationId, startVersion, occurredAt])
    if (!start) return fail(400, 'invalid_request', 'Проверьте время расхода относительно старта и времени сервера')

    // Legacy callers confirm the whole line. A partial draw must name the balance it was based on.
    if (input.expectedReservedRemaining !== undefined && !Object.hasOwn(massInMilligrams, source.unit)) {
      return fail(409, 'invalid_request', 'Частичный расход доступен только в единице массы исходного материала')
    }
    const hasLoss = /[1-9]/.test(lossObserved)
    if (hasLoss && (input.expectedReservedRemaining === undefined || !input.lossReason?.trim())) {
      return fail(409, 'invalid_request', 'Подтвердите текущий резерв и укажите причину потерь подготовки')
    }
    if (!hasLoss && input.lossReason !== undefined) return fail(400, 'invalid_request', 'Указана причина без потерь')

    // One position movement per action. Keep the two original masses distinct in the event.
    const { rows: [stock] } = await tx.query<{ debit: string }>(`
      UPDATE stock_positions SET physical_quantity=trim_scale($4::numeric)
      FROM (SELECT $3::numeric+$5::numeric AS debit) draw
      WHERE (org_id,id)=($1,$2) AND physical_quantity=draw.debit+$4::numeric AND draw.debit<=$6::numeric
      RETURNING draw.debit::text`, [org, positionId, quantity, remainingObserved, lossObserved, source.reservedRemaining])
    if (!stock) return fail(409, 'invalid_request', 'Проверьте расход, потери, резерв и фактический остаток')
    const { rows: [reserve] } = await tx.query<{ remaining: string }>(`
      UPDATE reservations SET remaining=trim_scale(remaining-$4::numeric)
      WHERE (org_id,id,position_id)=($1,$2,$3) AND remaining>=$4::numeric AND remaining=$5::numeric
      RETURNING remaining::text`, [org, reservationId, positionId, stock.debit, input.expectedReservedRemaining ?? quantity])
    if (!reserve) return fail(409, 'version_stale', 'Проверьте текущий остаток строки резерва')

    const eventId = randomUUID()
    const movementId = randomUUID()
    const payload = { ...input, ...batch, versionId, itemId: source.itemId, startAuthorizationId: start.id, movementId }
    const original = canonicalJson({ type: kind, eventId, requestId,
      physicalActionId, versionId, authorId, deviceId, occurredAt, payload })
    const { rows: [event] } = await tx.query<{ received_at: Date }>(`
      INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
      VALUES ($1,$2,$3,$4,'material_consumed',$5,$6,$7) RETURNING received_at`,
    [org, eventId, authorId, deviceId, original, hashSecret(original), actor.access_revision])
    await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
      [org, physicalActionId, eventId, fingerprint])
    await tx.query(`
      INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,reservation_id,consumed_at)
      VALUES ($1,$2,$3,$4,'consumption',-$5::numeric,$6,$7)`,
    [org, movementId, positionId, physicalActionId, stock.debit, reservationId, occurredAt])
    await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
    await audit(tx, org, kind, { actor: authorId, device: deviceId,
      reason: input.lossReason, detail: { ...batch, physicalActionId, reservationId, eventId, movementId,
        ...(hasLoss ? { quantity, lossObserved, remainingObserved, unit: source.unit } : {}) } })
    return { status: 201, body: { ...payload, eventId, authorId, receivedAt: event.received_at.toISOString(), reservedRemaining: reserve.remaining } }
  }, async previous => {
    if (previous && typeof previous === 'object' && 'eventId' in previous && typeof previous.eventId === 'string') {
      return conflict(previous.eventId)
    }
    // A cached 409 has no public eventId. The first rejected variant binds the
    // scoped command key to the original event, even if the action ID changes.
    const { rows } = await tx.query<{ event_id: string }>(`
      SELECT DISTINCT v.event_id FROM event_variants v JOIN server_events e ON e.event_id=v.event_id
      WHERE e.org_id=$1 AND lower(v.original::jsonb->>'requestId')=$2
        AND v.original::jsonb @> $3::jsonb`,
    [org, requestId, JSON.stringify({ type: kind, authorId, deviceId })])
    if (rows.length !== 1) throw new Error('Missing or ambiguous consumption conflict history')
    await conflict(rows[0].event_id)
  })
}

// Presence of an applied draw is necessary, but never proves the final mass or closes the operation.
export async function missingComponentFacts(tx: PoolClient, actor: AuthorizedActor, operationId: string,
  fail: RouteAccess['fail']) {
  if (actor.role !== 'chief' && actor.role !== 'supervisor') {
    return fail(403, 'permission_denied', 'Расход проверяет мастер участка или начальник производства')
  }
  return componentFacts(tx, actor, operationId, fail)
}

async function componentFacts(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail']) {
  const { rows } = await tx.query<{ version: string; item: string; recorded: boolean }>(`
    SELECT DISTINCT a.order_version_id AS version, c."itemId" AS item, EXISTS (
      SELECT 1 FROM reservations r
      JOIN stock_movements m ON (m.org_id,m.reservation_id,m.position_id)=(r.org_id,r.id,r.position_id)
      JOIN stock_positions s ON (s.org_id,s.id)=(m.org_id,m.position_id)
      JOIN lots l ON (l.org_id,l.id)=(s.org_id,s.lot_id)
      JOIN physical_actions f ON (f.org_id,f.action_id)=(m.org_id,m.action_id)
      JOIN server_events e ON (e.org_id,e.event_id)=(f.org_id,f.event_id)
      JOIN event_processing p ON p.event_id=e.event_id
      WHERE (r.org_id,r.authorization_id,l.item_id)=(a.org_id,a.id,c."itemId")
        AND m.kind='consumption' AND e.kind='material_consumed' AND p.status='applied'
    ) AS recorded
    FROM start_authorizations a
    JOIN operations o ON (o.org_id,o.id)=(a.org_id,a.operation_id)
    JOIN production_orders po ON (po.org_id,po.id,po.current_version_id,po.approved_version_id)=
      (a.org_id,a.order_id,a.order_version_id,a.order_version_id)
    JOIN production_order_versions v ON (v.org_id,v.order_id,v.id)=(a.org_id,a.order_id,a.order_version_id)
    CROSS JOIN LATERAL jsonb_to_recordset(v.snapshot #> '{plan,requirements,materials}') AS c("itemId" uuid)
    WHERE (a.org_id,a.operation_id)=($1,$2) AND a.used_at IS NOT NULL AND po.status='approved'
      AND ($3 OR EXISTS (SELECT 1 FROM employee_workshops ew
        WHERE (ew.org_id,ew.workshop_id,ew.employee_id)=(o.org_id,o.workshop_id,$4)))
    ORDER BY item`, [actor.org_id, operationId, actor.role === 'chief', actor.employee_id])
  if (!rows.length) return fail(404, 'not_found', 'Начатый замес с рецептурой не найден')
  return { operationId, versionId: rows[0].version, missingConsumptionItemIds: rows.filter(r => !r.recorded).map(r => r.item) }
}

// Keep all ties for the latest server receipt per package. A UUID cannot resolve a time tie.
const latestDraws = `
  SELECT a.id, s.handling_unit_id, e.event_id, observation, m.consumed_at,
    bool_and((
      e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND e.original::jsonb->>'eventId'=e.event_id::text
      AND e.original::jsonb->>'authorId'=e.author_id::text
      AND observation->>'movementId'=m.id::text AND observation->>'startAuthorizationId'=a.id::text
      AND lower(observation->>'handlingUnitId')=s.handling_unit_id::text
      AND lower(observation->>'lotId')=s.lot_id::text
      AND CASE WHEN observation->>'quantity' ~ '^[0-9]{1,36}([.][0-9]{1,36})?$'
                AND observation->>'lossObserved' ~ '^[0-9]{1,36}([.][0-9]{1,36})?$'
          THEN -m.quantity=(observation->>'quantity')::numeric+(observation->>'lossObserved')::numeric END
    ) IS TRUE) OVER () AS balanced,
    rank() OVER (PARTITION BY s.handling_unit_id ORDER BY e.received_at DESC) AS recency
  FROM start_authorizations a
  JOIN reservations r ON (r.org_id,r.authorization_id)=(a.org_id,a.id)
  JOIN stock_movements m ON (m.org_id,m.reservation_id)=(r.org_id,r.id)
  JOIN stock_positions s ON (s.org_id,s.id)=(m.org_id,m.position_id)
  JOIN physical_actions f ON (f.org_id,f.action_id)=(m.org_id,m.action_id)
  JOIN server_events e ON (e.org_id,e.event_id)=(f.org_id,f.event_id)
  JOIN event_processing p ON p.event_id=e.event_id
  CROSS JOIN LATERAL (SELECT e.original::jsonb->'payload' AS observation) payload
  WHERE (a.org_id,a.operation_id,a.order_version_id)=($1,$2,$3)
    AND a.used_at IS NOT NULL AND m.kind='consumption' AND e.kind='material_consumed' AND p.status='applied'`

export async function remainingCoverage(tx: PoolClient, org: string, operationId: string, versionId: string, effective = versionId) {
  const { rows } = await tx.query(`
    WITH draws AS (${latestDraws}), charges AS (
      SELECT event_id, observation, balanced, false AS adjusted FROM draws
      UNION ALL
      -- The ledger delta includes the inventory correction. Only the selected operator quantity enters the mix.
      SELECT f.event_id, late.original::jsonb->'payload',
        f.input_hash=e.original_hash AND e.original::jsonb#>>'{payload,conflictId}'=late.event_id::text
          AND lower(late.original::jsonb->>'physicalActionId')=m.action_id::text, true
      FROM start_authorizations a JOIN reservations r ON (r.org_id,r.authorization_id)=(a.org_id,a.id)
      JOIN stock_movements m ON (m.org_id,m.reservation_id)=(r.org_id,r.id)
      JOIN physical_actions f ON (f.org_id,f.action_id)=(m.org_id,m.action_id)
      JOIN server_events e ON (e.org_id,e.event_id)=(f.org_id,f.event_id)
      JOIN event_processing ep ON ep.event_id=e.event_id
      JOIN server_events late ON (late.org_id,late.event_id)=(m.org_id,m.late_event_id)
      WHERE (a.org_id,a.operation_id,a.order_version_id)=($1,$2,$3)
        AND m.kind='accounting_adjusted' AND e.kind=m.kind AND ep.status='applied' AND late.kind='material_consumed'
    ), totals AS (
      SELECT array_agg(event_id ORDER BY event_id) AS events, bool_or(adjusted) AS adjusted,
        CASE WHEN bool_and(balanced AND factor IS NOT NULL)
          THEN trim_scale(sum((observation->>'quantity')::numeric * factor))::text END AS charged
      FROM charges CROSS JOIN LATERAL
        (SELECT ($4::jsonb->>(observation->>'unit'))::numeric AS factor) units
    )
    SELECT id, handling_unit_id, event_id, balanced, charged, events, adjusted, observation->>'remainingObserved' AS remaining, observation->>'unit' AS unit,
      ARRAY(
        SELECT e.event_id FROM server_events e JOIN event_processing p ON p.event_id=e.event_id
        WHERE e.org_id=$1 AND e.kind='remaining_confirmed' AND p.status='applied'
          AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
          AND e.original::jsonb->>'eventId'=e.event_id::text AND e.original::jsonb->>'authorId'=e.author_id::text
          AND e.original::jsonb->>'operationId'=$2::text AND lower(e.original::jsonb#>>'{payload,versionId}')=ANY($5::text[])
          AND e.original::jsonb#>>'{payload,unit}'=draws.observation->>'unit'
          AND e.original::jsonb->>'startAuthorizationId'=draws.id::text
          AND lower(e.original::jsonb#>>'{payload,handlingUnitId}')=draws.handling_unit_id::text
          AND lower(e.original::jsonb#>>'{payload,consumptionEventId}')=draws.event_id::text
        ORDER BY e.event_id
      ) AS confirmations
    FROM draws CROSS JOIN totals WHERE recency=1 ORDER BY handling_unit_id`, [org, operationId, versionId,
    JSON.stringify(massInMilligrams, (_, value) => typeof value === 'bigint' ? String(value) : value), [versionId, effective]])
  if (!rows.length) return 'no_consumption' as const
  if (new Set(rows.map(row => row.handling_unit_id)).size !== rows.length) return 'ambiguous_consumption' as const
  return { operationId, versionId, startAuthorizationId: rows[0].id, balanced: rows[0].balanced,
    adjusted: rows[0].adjusted as boolean, chargedMg: rows[0].charged as string | null,
    drawEvents: rows[0].events as string[], confirmations: rows.flatMap(row => row.confirmations as string[]),
    missingConfirmationHandlingUnitIds: rows.filter(row => !row.confirmations.length).map(row => row.handling_unit_id),
    sources: rows.map(row => ({ handlingUnitId: row.handling_unit_id, eventId: row.event_id,
      remainingObserved: row.remaining, unit: row.unit })) }
}

// Called only after checking the current assignment. No supervisor data goes to the operator.
export async function submissionDraws(tx: PoolClient, actor: AuthorizedActor, operationId: string, fail: RouteAccess['fail'],
  coverage: Awaited<ReturnType<typeof remainingCoverage>>) {
  const facts = await componentFacts(tx, actor, operationId, fail)
  if (facts.missingConsumptionItemIds.length) return fail(409, 'invalid_request', 'Нет расхода по всем компонентам')
  if (typeof coverage === 'string' || coverage.adjusted || !coverage.chargedMg || coverage.missingConfirmationHandlingUnitIds.length) {
    return fail(409, 'invalid_request', 'Проверьте основания расхода и подтвердите остатки упаковок')
  }
  return coverage.sources.map(source => source.eventId)
}

export async function remainingBases(tx: PoolClient, org: string, operationId: string, versionId: string,
  fail: RouteAccess['fail']) {
  const coverage = await remainingCoverage(tx, org, operationId, versionId)
  if (coverage === 'no_consumption') return fail(404, 'not_found', 'Нет проведённого расхода этого замеса')
  if (coverage === 'ambiguous_consumption') {
    return fail(409, 'version_stale', 'Не удалось однозначно определить последний расход упаковки')
  }
  return coverage
}

export type RemainingConfirmation = {
  versionId: string; consumptionEventId: string; handlingUnitId: string; unit: string
  actualRemaining: string; remeasured: boolean; occurredAt: string
}

export function confirmRemaining(tx: PoolClient, actor: AuthorizedActor, operationId: string, versionId: string,
  request: FastifyRequest<{ Body: RemainingConfirmation }>, command: RouteAccess['command'], fail: RouteAccess['fail']) {
  const { org_id: org, employee_id: authorId, device_id: deviceId } = actor
  const input = request.body
  const { consumptionEventId, handlingUnitId, actualRemaining, occurredAt } = input
  const kind = 'remaining_confirmed'
  const requestId = String(request.headers['idempotency-key']).toLowerCase()
  const action = { type: kind, operationId, authorId, deviceId, requestId, occurredAt, payload: input }

  return command(tx, request, org, authorId + ':' + deviceId, kind, [operationId, canonicalJson(input)], async () => {
    await requireOpenMix(tx, org, operationId, fail)
    // The organization write lock serializes draws and confirmations. Never read the current balance.
    const { rows } = await tx.query(`
      SELECT id, event_id, observation,
        (observation->>'remainingObserved')::numeric = $5::numeric AS matches,
        $6::timestamptz BETWEEN consumed_at AND clock_timestamp() AS in_range
      FROM (${latestDraws}) draws WHERE handling_unit_id=$4 AND recency=1`,
    [org, operationId, versionId, handlingUnitId, actualRemaining, occurredAt])
    const [source] = rows
    const { effective } = await currentBatch(tx, actor, operationId, fail)
    if (rows.length !== 1 || source.event_id !== consumptionEventId.toLowerCase() ||
        input.versionId.toLowerCase() !== effective.version || source.observation.unit !== input.unit) {
      return fail(409, 'version_stale', 'Проверьте версию ПЗ и последнюю запись расхода упаковки в этом замесе')
    }
    if (!source.in_range) return fail(400, 'invalid_request', 'Проверьте время подтверждения относительно расхода и сервера')
    if (!source.matches && !input.remeasured) return fail(409, 'invalid_request', 'Перемерьте остаток и запишите фактическое значение')

    const eventId = randomUUID()
    const startAuthorizationId = source.id
    const original = canonicalJson({ ...action, eventId, startAuthorizationId })
    const { rows: [event] } = await tx.query(`
      INSERT INTO server_events (org_id,event_id,author_id,device_id,kind,original,original_hash,scope_revision)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING received_at`,
    [org, eventId, authorId, deviceId, kind, original, hashSecret(original), actor.access_revision])
    await tx.query("INSERT INTO event_processing (event_id,status) VALUES ($1,'applied')", [eventId])
    await audit(tx, org, kind, { actor: authorId, device: deviceId, detail: { eventId, operationId, consumptionEventId, handlingUnitId } })
    const { remainingObserved, lossObserved } = source.observation
    return { status: 201, body: { ...input, operationId, startAuthorizationId, authorId, eventId,
      remainingObserved, lossObserved, receivedAt: event.received_at.toISOString() } }
  }, async previous => {
    const original = canonicalJson(action)
    const saved = await tx.query(`
      INSERT INTO event_variants (id,event_id,original,original_hash) VALUES ($1,$2,$3,$4)
      ON CONFLICT (event_id,original_hash) DO NOTHING`,
    [randomUUID(), (previous as { eventId: string }).eventId, original, hashSecret(original)])
    if (saved.rowCount) await audit(tx, org, 'remaining_confirmation_conflict', {
      actor: authorId, device: deviceId, detail: { operationId, consumptionEventId, requestId },
    })
  })
}
