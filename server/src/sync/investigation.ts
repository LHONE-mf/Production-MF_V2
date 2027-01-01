import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { reservedMixingInputs } from '../inventory.js'
import { remainingBases } from '../orders/mixing/mixing-consumption.js'
import type { Adjustment, ConflictReview, DisputeRelease } from './sync-event.js'

// The ACK identifies one investigation, including competing deliveries and variants.
// Only project production facts. In particular, never return a signed permit or signature.
export async function investigation(tx: PoolClient, org: string, ackId: string, fail: RouteAccess['fail']) {
  const { rows: [basis] } = await tx.query(`
    SELECT m.event_id AS measurement, d.event_id AS draw, r.id AS reservation,
      r.position_id AS position, a.operation_id AS operation, a.order_version_id AS version,
      ARRAY(SELECT id FROM stock_movements WHERE org_id=p.org_id AND position_id=p.id ORDER BY id) AS movements,
      ARRAY(SELECT id FROM transferable_quality_holds WHERE org_id=p.org_id AND position_id=p.id ORDER BY id) AS restrictions,
      a.id AS start, h.id AS hold, r.remaining::text AS reserved, p.physical_quantity::text AS physical
    FROM server_events k JOIN server_events m ON (m.org_id,m.event_id)=(k.org_id,k.dependency_id)
    JOIN server_events d ON (d.org_id,d.event_id)=(m.org_id,m.dependency_id)
    JOIN physical_actions f ON (f.org_id,f.event_id)=(d.org_id,d.event_id)
    JOIN stock_movements s ON (s.org_id,s.action_id)=(f.org_id,f.action_id)
    JOIN reservations r ON (r.org_id,r.id,r.position_id)=(s.org_id,s.reservation_id,s.position_id)
    JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
    LEFT JOIN quality_holds h ON (h.org_id,h.id,h.position_id)=(m.org_id,m.event_id,p.id)
      AND h.reason='reserve_dispute'
    WHERE (k.org_id,k.event_id)=($1,$2) AND k.kind='reserve_reconciled' AND m.kind='reserve_reconciled'
      AND d.kind='material_consumed' AND s.kind='consumption'`, [org, ackId])
  if (!basis) return fail(404, 'not_found', 'Сверка не найдена')
  const stale = () => fail(409, 'version_stale', 'Обновите материалы расследования')
  const { measurement, draw, reservation, position, operation, version, start, hold, reserved, physical } = basis
  const { rows } = await tx.query(`
    SELECT e.event_id,e.original,e.original_hash,e.author_id,e.device_id,e.kind,p.status,p.conflict_id,p.reason_code,
      ARRAY(SELECT jsonb_build_object('id',v.id,'sha256',encode(v.original_hash,'hex'),
        'authorId',v.original::jsonb->>'authorId','deviceId',v.original::jsonb->>'deviceId',
        'quantity',coalesce(v.original::jsonb#>>'{payload,quantity}',v.original::jsonb#>>'{input,quantity}'),
        'actualRemaining',v.original::jsonb#>>'{payload,actualRemaining}')
        FROM event_variants v WHERE v.event_id=e.event_id ORDER BY v.id) AS variants
    FROM server_events e JOIN event_processing p USING(event_id)
    WHERE e.org_id=$1 AND (e.event_id=ANY($2::uuid[]) OR
      (e.kind='material_consumed' AND e.dependency_id=$3) OR
      (e.kind='reserve_released' AND p.status='applied' AND e.original::jsonb#>>'{payload,reconciliationEventId}'=$4::uuid::text) OR
      (e.kind='accounting_adjusted' AND p.status='applied' AND e.dependency_id IN
        (SELECT event_id FROM server_events WHERE org_id=$1 AND kind='conflict_reviewed' AND dependency_id=$4)) OR
      (e.kind='conflict_reviewed' AND e.dependency_id=$4 AND p.status='applied'))
    ORDER BY e.event_id`, [org, [ackId, measurement, draw], draw, ackId])
  const documents = rows.map(row => {
    const event = JSON.parse(row.original)
    if (!hashSecret(canonicalJson(event)).equals(row.original_hash) || event.eventId.toLowerCase() !== row.event_id ||
        event.type !== row.kind || event.authorId !== row.author_id || (event.deviceId ?? null) !== row.device_id ||
        event.versionId !== version || event.payload.reservationId.toLowerCase() !== reservation ||
        (event.startAuthorizationId ?? event.payload.startAuthorizationId) !== start) return stale()
    return { eventId: row.event_id, authorId: row.author_id, deviceId: row.device_id, occurredAt: event.occurredAt,
      type: event.type, physicalActionId: event.physicalActionId ?? null, payload: event.payload,
      ...(row.reason_code === 'invalid_offline_proof' && { uncertainTime: true }),
      status: row.status, conflictId: row.conflict_id, variants: row.variants, sha256: row.original_hash.toString('hex') }
  })
  const fact = documents.find(d => d.eventId === measurement)
  const ack = documents.find(d => d.eventId === ackId.toLowerCase())
  const debit = documents.find(d => d.eventId === draw)
  const source = (await reservedMixingInputs(tx, org, operation, version)).find(s => s.reservationId === reservation)
  const posted = documents.find(d => d.type === 'accounting_adjusted')
  if (!source || !hold || fact?.status !== 'applied' || fact.payload.stage !== 'measured' ||
      ack?.status !== 'applied' || ack.payload.stage !== 'acknowledged' || debit?.status !== 'applied' ||
      source.positionId !== position || source.lotId !== debit.payload.lotId.toLowerCase() ||
      source.handlingUnitId !== debit.payload.handlingUnitId.toLowerCase() ||
      source.unit !== fact.payload.unit || !(await tx.query(
        'SELECT WHERE $1::numeric=$2::numeric AND $3::numeric=$4::numeric',
        [physical, posted?.payload.spec.physicalAfter ?? fact.payload.physicalQuantity,
          reserved, posted?.payload.spec.reserveAfter ?? fact.payload.reservedRemaining])).rowCount) return stale()
  const coverage = await remainingBases(tx, org, operation, version, fail)
  if (!coverage.sources.some(s => s.eventId === draw)) return stale()
  const { rows: holds } = await tx.query(`SELECT reason FROM active_quality_holds
    WHERE (org_id,position_id)=($1,$2) ORDER BY reason`, [org, position])
  const card = { holds, restrictions: basis.restrictions, movements: basis.movements,
    confirmations: coverage.confirmations, draws: coverage.drawEvents,
    measurement, draw, reservation, position, operation, version, start, hold, reserved, physical, documents }
  const snapshot = hashSecret(canonicalJson(card)).toString('hex')
  const review = documents.find(d => d.type === 'conflict_reviewed')
  const late = documents.find(d => d.eventId === review?.payload.conflictId)
  const evidence = review?.payload.evidence
  // Compare the signed proposal to the same evidence with only its own movement removed.
  const spec = posted?.payload.spec
  const unchanged = !!posted && !posted.variants.length && hashSecret(canonicalJson({
    ...card, physical: spec.physicalBefore, reserved: spec.reserveBefore,
    documents: documents.filter(d => d !== posted), draws: card.draws.filter(id => id !== posted.eventId),
    movements: card.movements.filter((id: string) => id !== posted.eventId),
  })).toString('hex') === spec.snapshot
  // Only a new original for the already posted action can reopen this review.
  // Never reuse the first decision or issue another movement for that action.
  const release = documents.find(d => d.type === 'reserve_released')
  const repeatConflicts = release && posted && holds.some(h => h.reason === 'reserve_dispute')
    ? documents.filter(d => d.type === 'material_consumed' && d.status === 'conflict' &&
        d.physicalActionId?.toLowerCase() === posted.physicalActionId.toLowerCase() &&
        !release.payload.sources.includes(d.eventId) &&
        !documents.some(r => r.type === 'conflict_reviewed' && r.payload.conflictId === d.eventId))
      .map(d => d.eventId)
    : []
  const outcome = { ...card, snapshot, unchanged, repeatConflicts, priorReleaseId: release?.eventId }
  if (posted || documents.some(d => d.uncertainTime) || !review || review.variants.length || !late || late.status !== 'conflict' ||
      late.conflictId !== late.eventId || late.physicalActionId !== evidence.physicalActionId ||
      evidence.inclusion === 'physical_check_required' || !coverage.balanced || coverage.drawEvents.length !== 1 ||
      documents.some(d => d.type === 'material_consumed' && d.eventId !== draw &&
        d.physicalActionId?.toLowerCase() !== late.physicalActionId.toLowerCase()) ||
      hashSecret(canonicalJson({ ...card, documents: documents.filter(d => d !== review) })).toString('hex') !== evidence.snapshot) {
    return { ...outcome, proposal: null }
  }

  // One draw, one disputed action. Never derive the inclusion decision from equal weights.
  const { quantity, unit } = late.payload
  const measured = fact.payload.actualRemaining
  const consumedBefore = debit.payload.quantity
  const difference = evidence.inclusion === 'included' ? '0' : quantity
  const { rows: [amounts] } = await tx.query(`
    SELECT trim_scale($1::numeric-$2::numeric)::text AS "physicalAfter",
      trim_scale($3::numeric-$4::numeric)::text AS "reserveAfter",
      trim_scale($5::numeric+$4::numeric)::text AS "consumedAfter"
    FROM reservations r JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN production_orders po ON (po.org_id,po.id,po.current_version_id,po.approved_version_id)=
      (a.org_id,a.order_id,a.order_version_id,a.order_version_id)
    WHERE (r.org_id,r.id)=($6,$7) AND po.status='approved'
      AND $8::numeric-$1::numeric=$4::numeric AND $4::numeric>0 AND $3::numeric>$4::numeric
      AND $1::numeric-$2::numeric-$10::numeric >= $3::numeric-$4::numeric
      AND r.quantity-r.remaining=$5::numeric AND $8::numeric >= r.remaining
      AND NOT EXISTS (SELECT FROM reservations WHERE org_id=r.org_id AND position_id=r.position_id AND id<>r.id AND remaining>0)
      AND NOT EXISTS (SELECT FROM physical_actions WHERE org_id=r.org_id AND action_id=$9)
      AND NOT EXISTS (SELECT FROM closed_operations WHERE org_id=r.org_id AND operation_id=a.operation_id)
      AND NOT EXISTS (SELECT FROM server_events WHERE org_id=r.org_id AND kind='mixing_submitted'
        AND original::jsonb->>'startAuthorizationId'=a.id::text)`,
  [measured, difference, reserved, quantity, consumedBefore, org, reservation, physical, late.physicalActionId, source.isolatedQuantity])
  const proposal = amounts && { reviewEventId: review.eventId, conflictId: late.eventId, reservationId: reservation,
    spec: { snapshot, ackId: ackId.toLowerCase(), measurementId: measurement, drawId: draw, operationId: operation,
      positionId: position, inclusion: evidence.inclusion, unit, physicalBefore: physical, measured, difference,
      reserveBefore: reserved, consumedBefore, quantity, ...amounts } }
  return { ...outcome, proposal: proposal ?? null }
}

export async function reviewConflict(tx: PoolClient, actor: AuthorizedActor, event: ConflictReview, fail: RouteAccess['fail']) {
  const { org_id: org } = actor
  const { payload: { reason, conflictId, reservationId, evidence }, dependencies: [ackId], eventId } = event
  const { checks, qualityAndTraceability, inclusion, physicalActionId } = evidence
  if (!reason.trim() || !checks.trim() || !qualityAndTraceability.trim()) {
    return fail(400, 'invalid_request', 'Укажите причину, проверки и вывод о качестве и прослеживаемости')
  }
  const card = await investigation(tx, org, ackId, fail)
  const late = card.documents.find(d => d.eventId === conflictId)
  const repeat = card.repeatConflicts.includes(conflictId)
  if (card.snapshot !== evidence.snapshot || card.measurement !== evidence.measurementId || card.draw !== evidence.drawId ||
      card.version !== event.versionId || card.start !== event.startAuthorizationId || card.reservation !== reservationId ||
      late?.type !== 'material_consumed' || late.status !== 'conflict' || late.conflictId !== conflictId ||
      late.physicalActionId !== physicalActionId ||
      ((repeat || card.documents.some(d => d.uncertainTime)) && inclusion !== 'physical_check_required') ||
      (!repeat && card.documents.some(d => d.type === 'conflict_reviewed')) ||
      !(await tx.query(`SELECT WHERE $1::timestamptz <= clock_timestamp()
        AND NOT EXISTS (SELECT FROM server_events WHERE org_id=$2 AND event_id=ANY($3::uuid[]) AND received_at>$1)
        AND NOT EXISTS (SELECT FROM event_variants WHERE event_id=ANY($3::uuid[]) AND received_at>$1)
        AND ($6 OR (NOT EXISTS (SELECT FROM physical_actions WHERE org_id=$2 AND action_id=$4)
        AND NOT EXISTS (SELECT FROM server_events WHERE org_id=$2 AND kind='conflict_reviewed' AND event_id<>$5
          AND (original::jsonb#>>'{payload,evidence,physicalActionId}')::uuid=$4)))`,
      [event.occurredAt, org, card.documents.map(d => d.eventId), physicalActionId, eventId, repeat])).rowCount) {
    return fail(409, 'version_stale', 'Проверьте конфликт и актуальность сверки')
  }
  await tx.query("UPDATE event_processing SET status='applied', revision=revision+1 WHERE event_id=$1", [eventId])
  await audit(tx, org, event.type, { actor: actor.employee_id, reason,
    detail: { eventId, ackId, priorReleaseId: card.priorReleaseId, conflictId, reservationId, physicalActionId, inclusion, snapshot: evidence.snapshot,
      sources: card.documents.map(d => ({ eventId: d.eventId, variants: d.variants.map((v: { id: string }) => v.id) })) } })
}

export async function adjustAccounting(tx: PoolClient, actor: AuthorizedActor, event: Adjustment, fail: RouteAccess['fail']) {
  const { org_id: org } = actor
  const { eventId, physicalActionId, payload: { reason, ...confirmation } } = event
  if (!reason.trim()) return fail(400, 'invalid_request', 'Укажите причину корректировки')
  const { reviewEventId, conflictId, spec, reservationId } = confirmation
  const card = await investigation(tx, org, spec.ackId, fail)
  const late = card.documents.find(d => d.eventId === conflictId)
  if (!card.proposal || canonicalJson(confirmation) !== canonicalJson(card.proposal) ||
      event.dependencies[0] !== reviewEventId || event.startAuthorizationId !== card.start ||
      event.versionId !== card.version || !late || late.physicalActionId !== physicalActionId ||
      !(await tx.query(`SELECT FROM server_events WHERE (org_id,event_id)=($1,$2)
        AND $3::timestamptz BETWEEN received_at AND clock_timestamp()`, [org, reviewEventId, event.occurredAt])).rowCount) {
    return fail(409, 'version_stale', 'Проверьте решение и расчёт корректировки')
  }
  const stock = await tx.query(`UPDATE stock_positions SET physical_quantity=$3
    WHERE (org_id,id)=($1,$2) AND physical_quantity=$4`, [org, card.position, spec.physicalAfter, card.physical])
  const reserve = await tx.query(`UPDATE reservations SET remaining=$3
    WHERE (org_id,id,position_id)=($1,$2,$4) AND remaining=$5`, [org, reservationId, spec.reserveAfter, card.position, card.reserved])
  if (stock.rowCount !== 1 || reserve.rowCount !== 1) return fail(409, 'version_stale', 'Изменились остаток или резерв')
  await tx.query('INSERT INTO physical_actions (org_id,action_id,event_id,input_hash) VALUES ($1,$2,$3,$4)',
    [org, physicalActionId, eventId, hashSecret(canonicalJson(event))])
  await tx.query(`INSERT INTO stock_movements
    (org_id,id,position_id,action_id,kind,quantity,reservation_id,consumed_at,late_event_id)
    VALUES ($1,$2,$3,$4,'accounting_adjusted',$5::numeric-$6::numeric,$7,$8,$9)`,
  [org, eventId, card.position, physicalActionId, spec.physicalAfter, card.physical, reservationId, late.occurredAt, conflictId])
  await tx.query("UPDATE event_processing SET status='applied', revision=revision+1 WHERE event_id=$1", [eventId])
  await audit(tx, org, event.type, { actor: actor.employee_id, reason, detail: { eventId, physicalActionId, ...confirmation } })
}

// Release the disputed free quantity only. Active reservations remain committed to the start.
export async function releaseDispute(tx: PoolClient, actor: AuthorizedActor, event: DisputeRelease, fail: RouteAccess['fail']) {
  const { org_id: org } = actor
  const { eventId, dependencies: [adjustment], payload } = event
  const { reason, reconciliationEventId, conflictId, reservationId } = payload
  if (!reason.trim()) return fail(400, 'invalid_request', 'Укажите основание снятия блокировки')
  const { proposal, snapshot, unchanged, ...card } = await investigation(tx, org, reconciliationEventId, fail)
  const posted = card.documents.find(d => d.type === 'accounting_adjusted')
  const sources = [...card.documents.map(d => d.eventId), ...card.confirmations]
  const variants = card.documents.flatMap(d => d.variants.map((v: { id: string }) => v.id))
  const stale = () => fail(409, 'version_stale', 'Проверьте решение, проводку и ограничения позиции')
  if (!posted || posted.eventId !== adjustment || posted.variants.length || posted.payload.conflictId !== conflictId ||
      posted.payload.spec.ackId !== reconciliationEventId || card.reservation !== reservationId ||
      card.version !== event.versionId || card.start !== event.startAuthorizationId || card.holds.length !== 1 ||
      card.holds[0].reason !== 'reserve_dispute' || snapshot !== payload.snapshot ||
      canonicalJson(sources) !== canonicalJson(payload.sources) || canonicalJson(variants) !== canonicalJson(payload.variants) ||
      card.documents.some(d => d.type === event.type)) return stale()

  // The card carries confirmation IDs but no reviewed variants of those observations.
  const originals = await tx.query('SELECT original,original_hash FROM event_variants WHERE event_id=ANY($1::uuid[])', [sources])
  if (originals.rowCount !== variants.length) return stale()
  if (originals.rows.some(v => !hashSecret(canonicalJson(JSON.parse(v.original))).equals(v.original_hash))) return stale()

  const spec = posted.payload.spec
  if (!unchanged || !(await tx.query(`
    SELECT FROM stock_movements m JOIN physical_actions f USING(org_id,action_id)
    JOIN server_events e ON (e.org_id,e.event_id,e.original_hash)=(f.org_id,f.event_id,f.input_hash)
    JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    JOIN start_authorizations a ON a.org_id=m.org_id AND a.id=$7
    JOIN production_orders po ON (po.org_id,po.id,po.current_version_id,po.approved_version_id)=
      (a.org_id,a.order_id,a.order_version_id,a.order_version_id)
    WHERE (m.org_id,m.id,m.position_id,m.reservation_id,m.late_event_id)=($1,$2,$3,$4,$5)
      AND m.kind='accounting_adjusted' AND e.event_id=m.id AND m.quantity=p.physical_quantity-$8::numeric
      AND $6::timestamptz BETWEEN e.received_at AND clock_timestamp() AND po.status='approved'
      AND NOT EXISTS (SELECT FROM reservations WHERE org_id=m.org_id AND position_id=p.id AND id<>$4 AND remaining>0)
      AND NOT EXISTS (SELECT FROM closed_operations WHERE org_id=m.org_id AND operation_id=a.operation_id)
      AND NOT EXISTS (SELECT FROM server_events WHERE org_id=m.org_id AND kind='mixing_submitted'
        AND original::jsonb->>'startAuthorizationId'=a.id::text)`,
  [org, adjustment, card.position, reservationId, conflictId, event.occurredAt, card.start, spec.physicalBefore])).rowCount) return stale()

  await tx.query("UPDATE event_processing SET status='applied', revision=revision+1 WHERE event_id=$1", [eventId])
  const inputs = await reservedMixingInputs(tx, org, card.operation, card.version)
  if (!inputs.some(s => s.reservationId === reservationId && s.eligible)) return stale()
  await audit(tx, org, event.type, { actor: actor.employee_id, reason, detail: { eventId, adjustment, ...payload } })
}
