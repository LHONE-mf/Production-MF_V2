import type { PoolClient } from 'pg'
import { audit, canonicalJson, hashSecret } from '../db.js'
import type { AuthorizedActor, RouteAccess } from '../identity/route-access.js'
import { reservedMixingInputs } from '../inventory.js'
import { remainingBases } from '../orders/mixing/mixing-consumption.js'
import type { ConflictReview } from './sync-event.js'

// The ACK identifies one open investigation, including competing deliveries and variants.
// Only project production facts. In particular, never return a signed permit or signature.
export async function investigation(tx: PoolClient, org: string, ackId: string, fail: RouteAccess['fail']) {
  const { rows: [basis] } = await tx.query<Record<string, string>>(`
    SELECT m.event_id AS measurement, d.event_id AS draw, r.id AS reservation,
      r.position_id AS position, a.operation_id AS operation, a.order_version_id AS version,
      a.id AS start, h.id AS hold, r.remaining::text AS reserved, p.physical_quantity::text AS physical
    FROM server_events k JOIN server_events m ON (m.org_id,m.event_id)=(k.org_id,k.dependency_id)
    JOIN server_events d ON (d.org_id,d.event_id)=(m.org_id,m.dependency_id)
    JOIN physical_actions f ON (f.org_id,f.event_id)=(d.org_id,d.event_id)
    JOIN stock_movements s ON (s.org_id,s.action_id)=(f.org_id,f.action_id)
    JOIN reservations r ON (r.org_id,r.id,r.position_id)=(s.org_id,s.reservation_id,s.position_id)
    JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
    LEFT JOIN transferable_quality_holds h ON (h.org_id,h.id,h.position_id)=(m.org_id,m.event_id,p.id)
      AND h.reason='reserve_dispute'
    WHERE (k.org_id,k.event_id)=($1,$2) AND k.kind='reserve_reconciled' AND m.kind='reserve_reconciled'
      AND d.kind='material_consumed' AND s.kind='consumption'`, [org, ackId])
  if (!basis) return fail(404, 'not_found', 'Сверка не найдена')
  const stale = () => fail(409, 'version_stale', 'Обновите материалы расследования')
  const { measurement, draw, reservation, position, operation, version, start, hold, reserved, physical } = basis
  const { rows } = await tx.query(`
    SELECT e.event_id,e.original,e.original_hash,e.author_id,e.device_id,e.kind,p.status,p.conflict_id,
      ARRAY(SELECT jsonb_build_object('id',v.id,'sha256',encode(v.original_hash,'hex'),
        'authorId',v.original::jsonb->>'authorId','deviceId',v.original::jsonb->>'deviceId',
        'quantity',coalesce(v.original::jsonb#>>'{payload,quantity}',v.original::jsonb#>>'{input,quantity}'),
        'actualRemaining',v.original::jsonb#>>'{payload,actualRemaining}')
        FROM event_variants v WHERE v.event_id=e.event_id ORDER BY v.id) AS variants
    FROM server_events e JOIN event_processing p USING(event_id)
    WHERE e.org_id=$1 AND (e.event_id=ANY($2::uuid[]) OR
      (e.kind='material_consumed' AND e.dependency_id=$3) OR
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
      status: row.status, conflictId: row.conflict_id, variants: row.variants, sha256: row.original_hash.toString('hex') }
  })
  const fact = documents.find(d => d.eventId === measurement)
  const ack = documents.find(d => d.eventId === ackId.toLowerCase())
  const debit = documents.find(d => d.eventId === draw)
  const source = (await reservedMixingInputs(tx, org, operation, version)).find(s => s.reservationId === reservation)
  if (!source || !hold || fact?.status !== 'applied' || fact.payload.stage !== 'measured' ||
      ack?.status !== 'applied' || ack.payload.stage !== 'acknowledged' || debit?.status !== 'applied' ||
      source.positionId !== position || source.lotId !== debit.payload.lotId.toLowerCase() ||
      source.handlingUnitId !== debit.payload.handlingUnitId.toLowerCase() ||
      source.unit !== fact.payload.unit || !(await tx.query(
        'SELECT WHERE $1::numeric=$2::numeric AND $3::numeric=$4::numeric',
        [physical, fact.payload.physicalQuantity, reserved, fact.payload.reservedRemaining])).rowCount) return stale()
  const coverage = await remainingBases(tx, org, operation, version, fail)
  if (!coverage.sources.some(s => s.eventId === draw)) return stale()
  const { rows: holds } = await tx.query(`SELECT reason FROM active_quality_holds
    WHERE (org_id,position_id)=($1,$2) ORDER BY reason`, [org, position])
  const card = { holds, measurement, draw, reservation, position, operation, version, start, hold, reserved, physical, documents }
  return { ...card, snapshot: hashSecret(canonicalJson(card)).toString('hex') }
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
  if (card.snapshot !== evidence.snapshot || card.measurement !== evidence.measurementId || card.draw !== evidence.drawId ||
      card.version !== event.versionId || card.start !== event.startAuthorizationId || card.reservation !== reservationId ||
      late?.type !== 'material_consumed' || late.status !== 'conflict' || late.conflictId !== conflictId ||
      late.physicalActionId !== physicalActionId || card.documents.some(d => d.type === 'conflict_reviewed') ||
      !(await tx.query(`SELECT WHERE $1::timestamptz <= clock_timestamp()
        AND NOT EXISTS (SELECT FROM server_events WHERE org_id=$2 AND event_id=ANY($3::uuid[]) AND received_at>$1)
        AND NOT EXISTS (SELECT FROM event_variants WHERE event_id=ANY($3::uuid[]) AND received_at>$1)
        AND NOT EXISTS (SELECT FROM physical_actions WHERE org_id=$2 AND action_id=$4)
        AND NOT EXISTS (SELECT FROM server_events WHERE org_id=$2 AND kind='conflict_reviewed' AND event_id<>$5
          AND (original::jsonb#>>'{payload,evidence,physicalActionId}')::uuid=$4)`,
      [event.occurredAt, org, card.documents.map(d => d.eventId), physicalActionId, eventId])).rowCount) {
    return fail(409, 'version_stale', 'Проверьте конфликт и актуальность сверки')
  }
  await tx.query("UPDATE event_processing SET status='applied', revision=revision+1 WHERE event_id=$1", [eventId])
  await audit(tx, org, event.type, { actor: actor.employee_id, reason,
    detail: { eventId, ackId, conflictId, reservationId, physicalActionId, inclusion, snapshot: evidence.snapshot,
      sources: card.documents.map(d => ({ eventId: d.eventId, variants: d.variants.map((v: { id: string }) => v.id) })) } })
}
