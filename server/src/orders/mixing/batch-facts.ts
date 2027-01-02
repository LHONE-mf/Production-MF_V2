import type { PoolClient } from 'pg'
import { canonicalJson, hashSecret } from '../../db.js'
import { massInMilligrams, mixingIndicator, type MixingIndicator, type Requirements } from '../../documents/order-planning.js'
import { matchesRequirements, type BatchFacts } from './mixing-batch.js'
import { materialEvidence, remainingCoverage } from './mixing-consumption.js'

export function indicatorUnits(requirements: Requirements | null) {
  const { targets = [], criteria = [] } = requirements ?? {}
  const units: Partial<Record<MixingIndicator, string>> = {}
  const rows = [...targets, ...criteria]
  for (const code of mixingIndicator.enum) {
    const matches = rows.filter(row => row.mixingIndicator === code)
    if (matches.length && matches.every(row => row.unit === matches[0].unit)) units[code] = matches[0].unit
  }
  return units
}

export function missingIndicators(ids: Partial<Record<MixingIndicator, string>>) {
  return mixingIndicator.enum.filter(code => !ids[code])
}

export async function observations(tx: PoolClient, org: string, operationId: string,
  batch: BatchFacts) {
  const { rows: measurements } = await tx.query(`
    SELECT m.id AS "measurementId", m.parameter,
      lower(e.original::jsonb#>>'{payload,versionId}') AS "versionId",
      (e.original_hash=sha256(convert_to(e.original,'UTF8')) AND coalesce(history.valid,true)
       AND (e.original::jsonb->>'occurredAt')::timestamptz=m.occurred_at
       AND e.original::jsonb#>>'{payload,parameter}'=m.parameter
       AND lower(e.original::jsonb#>>'{payload,lotId}') IS NOT DISTINCT FROM m.lot_id::text
       AND m.occurred_at BETWEEN a.used_at AND e.received_at
       AND ($5::timestamptz IS NULL OR CASE WHEN lower(e.original::jsonb#>>'{payload,versionId}')=a.order_version_id::text
         THEN e.received_at < $5 ELSE m.occurred_at >= $5 END)
       AND e.original::jsonb @> jsonb_build_object('authorId',e.author_id,'eventId',e.event_id,
         'payload',jsonb_build_object('value',m.original_value,'unit',m.unit,'operationId',$4::uuid))
       AND e.original::jsonb#>'{payload,sampleContext}'=m.sample_context
       AND lower(e.original::jsonb#>>'{payload,measurementId}')=m.id::text
       AND lower(e.original::jsonb#>>'{payload,versionId}')=ANY($3::text[])
       AND lower(e.original::jsonb#>>'{payload,startAuthorizationId}')=m.authorization_id::text) AS verified,
      COALESCE(history.entries->-1->>'newValue',m.original_value) AS value, m.unit,
      COALESCE(history.entries,'[]'::jsonb) AS corrections,
      e.original::jsonb #>> '{payload,mixingIndicator}' AS "mixingIndicator",
      e.original::jsonb #>> '{payload,measurementPurpose}' AS "measurementPurpose",
      m.sample_context AS "sampleContext", m.lot_id AS "lotId", e.author_id AS "authorId",
      to_jsonb(m.occurred_at) AS "occurredAt",
      lead(m.id) OVER (PARTITION BY m.parameter ORDER BY m.occurred_at,m.id) IS NULL AS "isLatestForParameter"
    FROM measurements m JOIN start_authorizations a ON (a.org_id,a.id)=(m.org_id,m.authorization_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(m.org_id,m.event_id)
    JOIN event_processing p ON p.event_id=e.event_id
    CROSS JOIN LATERAL (
      SELECT bool_and((ce.original_hash=sha256(convert_to(ce.original,'UTF8'))
        AND ce.original::jsonb->>'versionId'=lower(e.original::jsonb#>>'{payload,versionId}')
        AND ce.original::jsonb->>'startAuthorizationId'=m.authorization_id::text
        AND ce.original::jsonb->>'operationId'=$4::uuid::text
        AND (ce.original::jsonb->>'occurredAt')::timestamptz=c.occurred_at
        AND lower(ce.original::jsonb#>>'{payload,measurementId}')=m.id::text
        AND lower(ce.original::jsonb#>>'{payload,previousCorrectionId}') IS NOT DISTINCT FROM c.previous_id::text
        AND c.occurred_at BETWEEN m.occurred_at AND ce.received_at
        AND ($5::timestamptz IS NULL OR lower(e.original::jsonb#>>'{payload,versionId}')<>a.order_version_id::text OR ce.received_at < $5)
        AND ce.author_id=e.author_id AND ce.original::jsonb @> jsonb_build_object(
          'type','measurement_corrected','eventId',ce.event_id,'authorId',ce.author_id,
          'correctionId',c.id,'measurementEventId',m.event_id,
          'payload',jsonb_build_object('oldValue',c.old_value,'newValue',c.new_value,'reason',c.reason))) IS TRUE) AS valid,
        jsonb_agg(jsonb_build_object(
        'correctionId',c.id,'previousCorrectionId',c.previous_id,'oldValue',c.old_value,'newValue',c.new_value,
        'reason',c.reason,'authorId',ce.author_id,'occurredAt',c.occurred_at,'receivedAt',ce.received_at
      ) ORDER BY c.revision) AS entries
      FROM measurement_corrections c
      JOIN server_events ce USING (org_id,event_id)
      JOIN event_processing cp USING (event_id)
      WHERE (c.org_id,c.measurement_id)=(m.org_id,m.id) AND cp.status='applied'
    ) history
    WHERE (m.org_id,m.authorization_id)=($1,$2) AND e.kind='measurement_recorded' AND p.status='applied'
    ORDER BY m.occurred_at,m.id`, [org, batch.id, [batch.startVersion, batch.effective.version], operationId, batch.transition?.effectiveAt])
  // The journal is already ordered by observation time and ID. Corrections never reorder it.
  const units = indicatorUnits(batch.effective.requirements)
  const latestMeasurementIds: Partial<Record<MixingIndicator, string>> = {}
  let suspensionMassMeasurementId: string | undefined
  const changed = batch.effective.version !== batch.startVersion
  const previous = batch.transition?.viscosity
  const source = previous && measurements.findLast(row => row.versionId === batch.startVersion &&
    row.mixingIndicator === 'viscosity' && row.unit === units.viscosity)
  const verified = await matchesRequirements(tx, org, batch, operationId) && measurements.every(row => row.verified === true) &&
    (!previous || (source?.measurementId === previous.measurementId &&
      (source.corrections.at(-1)?.correctionId ?? null) === previous.correctionId))
  for (const row of measurements) {
    const native = row.versionId === batch.effective.version
    const valid = row.verified && (!changed || verified)
    if (!changed) delete row.versionId
    delete row.verified
    if (row.measurementPurpose === 'suspension_mass') {
      if (valid && native && Object.hasOwn(massInMilligrams, row.unit) && !row.value.startsWith('-') && /[1-9]/.test(row.value)) {
        suspensionMassMeasurementId = row.measurementId
      }
    } else delete row.measurementPurpose
    const code: MixingIndicator | null = row.mixingIndicator
    // A late historical reading cannot displace a measurement under the new requirements.
    const reuse = row === source && !latestMeasurementIds.viscosity
    if (valid && code && (native || reuse) && units[code] === row.unit) {
      latestMeasurementIds[code] = row.measurementId
    }
    if (row.mixingIndicator === null) delete row.mixingIndicator
  }
  const missingMixingIndicators = missingIndicators(latestMeasurementIds)
  const journal = { suspensionMassMeasurementId, latestMeasurementIds, missingMixingIndicators,
    operationId, versionId: batch.startVersion, requirementsVersionId: batch.effective.version,
    operationStatus: batch.closed ? 'Операция закрыта' : 'Операция не закрыта', measurements }
  const ids = new Set([...Object.values(journal.latestMeasurementIds), journal.suspensionMassMeasurementId])
  const readings = journal.measurements.filter(row => ids.has(row.measurementId)).map(row => ({
    ...(changed && { versionId: row.versionId }),
    measurementId: row.measurementId, correctionId: row.corrections.at(-1)?.correctionId ?? null,
  }))
  return { journal, readings, units, verified }
}

export async function batchFacts(tx: PoolClient, org: string, operationId: string, batch: BatchFacts) {
  const { journal, readings, units, verified } = await observations(tx, org, operationId, batch)
  const { measurements } = journal
  const coverage = await remainingCoverage(tx, org, operationId, batch.startVersion, batch.effective.version)
  const drawIds = typeof coverage !== 'string' && coverage.balanced
    ? coverage.sources.map(source => source.eventId) : undefined
  const materials = await materialEvidence(tx, org, coverage, batch.startVersion, batch.transition)
  const materialVersionsValid = materials !== null
  const snapshot = hashSecret(canonicalJson({ operationId, start: batch.id, version: batch.startVersion,
    ...(batch.transition && {
      transition: batch.transition.eventId, effectiveAt: batch.transition.effectiveAt, requirements: batch.effective.version, readings,
      sources: measurements.map(row => [row.measurementId, row.versionId]),
      materials,
    }),
    observations: measurements.map(row => [row.measurementId, row.corrections.at(-1)?.correctionId ?? null]),
    consumption: typeof coverage === 'string' ? coverage : [coverage.drawEvents, coverage.confirmations] })).toString('hex')
  const { rows: [submission] } = await tx.query(`
    WITH latest AS (
      SELECT *, coalesce((original::jsonb->>'revision')::integer,1) AS revision FROM server_events
      WHERE org_id=$1 AND kind='mixing_submitted' AND (original::jsonb->>'startAuthorizationId')::uuid=$2
      ORDER BY revision DESC LIMIT 1
    )
    SELECT e.event_id AS "eventId", e.author_id AS "authorId", e.received_at AS "receivedAt", e.revision,
      e.original::jsonb->>'snapshot' AS snapshot, (e.original::jsonb->'readings')=$5::jsonb AS "matchesSubmittedReadings",
      (e.original::jsonb->'latestDrawIds')=$6::jsonb AS "matchesSubmittedDraws"
    FROM latest e JOIN event_processing p USING(event_id)
    JOIN command_idempotency c ON (c.org_id,c.operation,c.actor_scope)=
      (e.org_id,e.kind,e.author_id::text||':'||e.device_id::text)
      AND c.request_id::text=lower(e.original::jsonb->>'requestId')
    WHERE c.status_code=201 AND c.response @> jsonb_build_object('eventId',e.event_id,'authorId',e.author_id,
        'operationId',$3::text,'versionId',$4::text,'startAuthorizationId',$2::uuid)
      AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND e.original::jsonb @> jsonb_build_object('type',e.kind,'eventId',e.event_id,
        'authorId',e.author_id,'deviceId',e.device_id)
      AND lower(e.original::jsonb#>>'{payload,startAuthorizationId}')=$2::uuid::text
      AND lower(e.original::jsonb#>>'{payload,versionId}')=$4::text
      AND (e.original::jsonb->>'snapshot' IS NULL OR e.original::jsonb->>'snapshot'=e.original::jsonb#>>'{payload,snapshot}')
      AND jsonb_typeof(e.original::jsonb->'readings')='array'
      AND jsonb_typeof(e.original::jsonb->'latestDrawIds')='array'
      AND e.org_id=$1 AND e.kind='mixing_submitted' AND p.status='applied'
      AND (e.original::jsonb->>'startAuthorizationId')::uuid=$2
      AND e.original::jsonb->>'operationId'=$3 AND e.original::jsonb->>'versionId'=$4`,
  [org, batch.id, operationId, batch.effective.version, JSON.stringify(readings), JSON.stringify(drawIds)])
  const current = verified && materialVersionsValid && submission?.snapshot === snapshot && submission.matchesSubmittedDraws === true &&
    submission.matchesSubmittedReadings === true && typeof coverage !== 'string' && !!coverage.chargedMg &&
    !coverage.missingConfirmationHandlingUnitIds.length
  return { journal, readings, units, coverage, snapshot, submission, current, verified: verified && materialVersionsValid }
}

export async function closedDensity(tx: PoolClient, org: string, resultEventId: string, stale: () => never) {
  const { rows: changes } = await tx.query(`
    SELECT e.original::jsonb - ARRAY['requestId','deviceId'] AS body, to_jsonb(e.received_at) AS at, encode(e.original_hash,'hex') AS hash,
      (p.status='applied' AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
        AND e.original::jsonb @> jsonb_build_object('eventId',e.event_id,'type',e.kind,'authorId',e.author_id,'deviceId',e.device_id)
        AND lower(e.original::jsonb->>'resultEventId')=e.dependency_id::text
        AND EXISTS (SELECT FROM command_idempotency c WHERE c.org_id=e.org_id AND c.operation=e.kind
          AND c.status_code=201 AND c.response->>'eventId'=e.event_id::text AND e.original::jsonb @> c.response)
        AND NOT EXISTS (SELECT FROM event_variants v WHERE v.event_id=e.event_id)) AS valid
    FROM server_events e LEFT JOIN event_processing p USING(event_id)
    WHERE e.org_id=$1 AND e.dependency_id=$2 AND e.kind IN ('density_proposed','density_approved')
    ORDER BY e.kind DESC`, [org, resultEventId])
  const [proposal, approval] = changes
  if (!proposal) return
  if (changes.some(step => !step.valid) || proposal.body.type !== 'density_proposed' ||
      (approval && (approval.body.proposalId !== proposal.body.eventId || approval.body.proposalHash !== proposal.hash ||
        approval.body.authorId === proposal.body.authorId))) return stale()
  return { proposal, ...(approval && { approval }) }
}
