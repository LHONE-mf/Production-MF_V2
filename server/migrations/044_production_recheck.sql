ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory','opening_quality_decided','reserve_reconciled','conflict_reviewed','accounting_adjusted','reserve_released','quality_hold_recorded','quality_decided',
                       'operation_version_acknowledged','mixing_submission','operation_version_apply','production_recheck') AND draft_id IS NULL));

CREATE UNIQUE INDEX one_recheck_successor ON server_events(org_id,dependency_id)
  WHERE kind='production_recheck';

-- Only an uninterrupted chain of applied originals can supersede a negative decision.
CREATE VIEW production_quality_history AS
WITH RECURSIVE history AS (
  SELECT org_id,event_id AS root_id,event_id,original_hash,received_at,0 AS step,
    original::jsonb AS source,original::jsonb AS body
  FROM server_events JOIN event_processing USING(event_id)
  WHERE kind='production_quality_decided' AND status='applied'
    AND original_hash=sha256(convert_to(original,'UTF8'))
  UNION ALL
  SELECT h.org_id,h.root_id,e.event_id,e.original_hash,e.received_at,h.step+1,h.source,e.original::jsonb
  FROM history h JOIN server_events e ON (e.org_id,e.dependency_id)=(h.org_id,h.event_id)
  JOIN event_processing p ON p.event_id=e.event_id AND p.status='applied'
  WHERE e.kind='production_recheck' AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
    AND e.original::jsonb @> jsonb_build_object('decisionId',h.root_id,'previousId',h.event_id,
      'previousHash',encode(h.original_hash,'hex'),'scope','full')
)
SELECT * FROM history;

CREATE OR REPLACE VIEW active_quality_holds AS
SELECT h.org_id, h.position_id, h.incoming_case_id,
  CASE WHEN qc.conclusion='negative' THEN 'production_negative'
       WHEN h.incoming_case_id IS NULL THEN h.reason
       WHEN d.conclusion = 'negative' THEN 'incoming_negative'
       WHEN c.kind = 'review' AND v.case_id IS NULL THEN 'incoming_time_review'
       WHEN c.kind = 'legacy' AND v.case_id IS NULL THEN 'incoming_legacy_review'
       ELSE 'incoming_pending' END AS reason
FROM transferable_quality_holds h
LEFT JOIN incoming_quality_cases c ON (c.org_id, c.id) = (h.org_id, h.incoming_case_id)
LEFT JOIN incoming_quality_reviews v ON (v.org_id, v.case_id) = (c.org_id, c.id)
LEFT JOIN incoming_quality_versions requirements ON (requirements.org_id, requirements.id) = (v.org_id, v.version_id)
LEFT JOIN LATERAL (
  SELECT q.conclusion FROM quality_reports r JOIN quality_decisions q ON (q.org_id, q.report_id) = (r.org_id, r.id)
  WHERE (r.org_id, r.case_id) = (c.org_id, c.id)
  ORDER BY r.attempt DESC LIMIT 1
) d ON true
LEFT JOIN (
  SELECT DISTINCT ON (org_id,root_id) org_id,(source->>'holdId')::uuid AS hold_id,body->>'conclusion' AS conclusion
  FROM production_quality_history WHERE body ? 'conclusion'
  ORDER BY org_id,root_id,step DESC
) qc ON h.reason='production_pending' AND h.incoming_case_id IS NULL AND (qc.org_id,qc.hold_id)=(h.org_id,h.id)
WHERE qc.conclusion IS DISTINCT FROM 'positive'
  AND d.conclusion IS DISTINCT FROM 'positive'
  AND (v.case_id IS NULL OR requirements.required IS TRUE);
