import { verify } from 'node:crypto'
import type { PoolClient } from 'pg'
import { canonicalJson } from '../../db.js'

export function signedByDevice(event: object, deviceSignature: string, key: Buffer) {
  if (typeof deviceSignature !== 'string') return false
  const signature = Buffer.from(deviceSignature, 'base64')
  return signature.toString('base64') === deviceSignature &&
    verify('sha256', Buffer.from(canonicalJson(event)), { key, type: 'spki', format: 'der' }, signature)
}

// A historical receipt proves delivery only. Never renew a permit or infer activation from it.
export async function storedVersionAck(tx: PoolClient, org: string, start: string, operation: string,
  base: string, proposal: string, through?: string, apply = false) {
  const { rows } = await tx.query(`
    SELECT e.original, d.public_key, e.event_id AS "eventId", e.author_id AS "authorId", encode(e.original_hash,'hex') AS hash,
      e.original::jsonb#>>'{payload,completed}' AS completed, e.original::jsonb#>>'{payload,reason}' AS reason,
      e.original::jsonb#>'{payload,evidence,diff}' AS diff, to_jsonb(e.received_at) AS "receivedAt"
    FROM ${apply ? 'operation_version_applications' : 'operation_version_acknowledgements'} a JOIN server_events e USING(org_id,event_id)
    JOIN devices d ON (d.org_id,d.id)=(e.org_id,e.device_id)
    JOIN event_processing p USING(event_id)
    JOIN start_authorizations s ON (s.org_id,s.order_id,s.order_version_id,s.operation_id,s.employee_id)=
      (a.org_id,a.order_id,a.base_version_id,a.operation_id,a.employee_id)
    JOIN command_idempotency c ON (c.org_id,c.operation,c.actor_scope,c.request_id)=
      (e.org_id,e.kind,e.author_id::text||':'||e.device_id::text,e.event_id)
    WHERE (a.org_id,s.id,a.operation_id,a.base_version_id,a.version_id)=($1,$2,$3,$4,$5)
      AND e.kind=$7 AND e.author_id=a.employee_id AND p.status=$8
      AND NOT EXISTS (SELECT FROM event_variants v WHERE v.event_id=e.event_id)
      AND ($6::timestamptz IS NULL OR e.received_at <= $6) AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND (NOT $9 OR NOT EXISTS (
        SELECT FROM jsonb_array_elements(e.original::jsonb#>'{payload,evidence,facts}') fact
        LEFT JOIN server_events src ON src.org_id=e.org_id AND src.event_id=(fact->>'eventId')::uuid
        LEFT JOIN event_processing sp ON sp.event_id=src.event_id
        WHERE sp.status IS DISTINCT FROM 'applied' OR src.received_at>=e.received_at
          OR to_jsonb(src.received_at)<>fact->'receivedAt' OR src.original_hash<>sha256(convert_to(src.original,'UTF8'))
          OR encode(src.original_hash,'hex')<>fact->>'hash'
          OR EXISTS (SELECT FROM event_variants v WHERE v.event_id=src.event_id)))
      AND lower(e.original::jsonb->>'eventId')=e.event_id::text
      AND e.original::jsonb @> jsonb_build_object('type',e.kind,'authorId',e.author_id,
        'deviceId',e.device_id,'startAuthorizationId',s.id,'versionId',a.base_version_id,
        'payload',jsonb_build_object('operationId',a.operation_id,'versionId',a.version_id))
      AND c.status_code=200 AND c.response = jsonb_build_object('eventId',e.original::jsonb->>'eventId','authorId',e.author_id,
        'deviceId',e.device_id,'receivedAt',to_char(e.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'operationId',a.operation_id,'startAuthorizationId',s.id,'proposalId',a.version_id,
        'baseVersionId',a.base_version_id,'originalHash',encode(e.original_hash,'hex'),'applied',$9::boolean)`,
  [org, start, operation, base, proposal, through, apply ? 'operation_version_apply' : 'operation_version_acknowledged',
    apply ? 'applied' : 'received', apply])
  if (rows.length !== 1) return
  const { original, public_key, ...ack } = rows[0]
  const { deviceSignature, ...event } = JSON.parse(original)
  if (!signedByDevice(event, deviceSignature, public_key)) return
  if (apply) {
    const evidence = event.payload.evidence
    const decision = await approvedChange(tx, org, evidence.orderId, base)
    if (!decision || decision.id !== proposal || canonicalJson(decision) !== canonicalJson(evidence.decision) ||
        ack.diff.field !== 'viscosityTarget' || ack.diff.viscosity !== null || ack.diff.operationId !== operation ||
        ack.diff.proposalId !== proposal || ack.diff.baseVersionId !== base) return
  }
  return ack
}

export async function approvedChange(tx: PoolClient, org: string, order: string, base: string) {
  const { rows: [decision] } = await tx.query(`
    SELECT v.id, v.reason, v.author_id AS "authorId", to_jsonb(v.at) AS "proposedAt",
      d.applicability, d.action, d.reason AS "decisionReason", d.author_id AS "approvedBy", to_jsonb(d.at) AS "approvedAt"
    FROM production_order_versions v JOIN order_decisions d ON (d.org_id,d.order_id,d.version_id)=(v.org_id,v.order_id,v.id)
    WHERE (v.org_id,v.order_id,v.base_version_id)=($1,$2,$3) AND v.proposal AND d.action IN ('approve','force_approve')
      AND d.applicability IS NOT NULL AND EXISTS (
        SELECT FROM command_idempotency c
        JOIN production_order_versions b ON (b.org_id,b.order_id,b.id)=(v.org_id,v.order_id,v.base_version_id)
        WHERE c.org_id=d.org_id AND c.actor_scope=d.author_id::text
          AND c.response->>'approvedVersionId'=b.id::text
          AND c.response#>'{versions,0,snapshot}'=v.snapshot
          AND c.response#>'{versions,0}' @> jsonb_build_object('versionId',v.id,'baseVersionId',b.id,
            'version',v.version,'proposal',true,'authorId',v.author_id,'at',v.at,'reason',v.reason,'cardVersionId',v.tech_card_version_id)
          AND EXISTS (SELECT FROM jsonb_array_elements(c.response->'versions') original
            WHERE original->>'versionId'=b.id::text AND original->'snapshot'=b.snapshot)
          AND c.operation='production_order_decide_mix' AND c.status_code=200 AND c.response->>'orderId'=d.order_id::text
          AND c.response->'decisions' @> jsonb_build_array(jsonb_build_object(
            'versionId',d.version_id,'action',d.action,'reason',d.reason,'authorId',d.author_id,'at',d.at,'applicability',d.applicability)))
    ORDER BY v.version DESC LIMIT 1`, [org, order, base])
  return decision
}
