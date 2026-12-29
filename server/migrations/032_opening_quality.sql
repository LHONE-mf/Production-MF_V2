ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory','opening_quality_decided') AND draft_id IS NULL));

CREATE UNIQUE INDEX one_opening_decision ON server_events
  (org_id, ((original::jsonb->'payload'->>'lotId')::uuid)) WHERE kind='opening_quality_decided';
CREATE UNIQUE INDEX one_opening_protocol ON server_events
  (org_id, (original::jsonb->'payload'->>'number')) WHERE kind='opening_quality_decided';

-- The same filter applies to availability and to restrictions carried to another location.
CREATE VIEW transferable_quality_holds AS
SELECT h.* FROM quality_holds h
WHERE h.reason <> 'opening_unverified' OR h.incoming_case_id IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM server_events e JOIN event_processing ep USING(event_id)
  JOIN opening_rows r ON r.org_id=e.org_id AND r.lot_id::text=e.original::jsonb->'payload'->>'lotId'
  JOIN stock_positions p ON (p.org_id,p.lot_id)=(r.org_id,r.lot_id)
  WHERE e.kind='opening_quality_decided' AND ep.status='applied'
    AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
    AND (p.org_id,p.id)=(h.org_id,h.position_id)
    AND e.original::jsonb->'payload' @> jsonb_build_object(
      'stageId',r.stage_id,'rowNumber',r.row_number,'actNumber',r.act_number,
      'conclusion','positive','validity','valid','holdIds',jsonb_build_array(h.id))
);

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
  SELECT e.org_id,(e.original::jsonb->>'holdId')::uuid AS hold_id,e.original::jsonb->>'conclusion' AS conclusion
  FROM server_events e JOIN event_processing p USING(event_id)
  WHERE e.kind='production_quality_decided' AND p.status='applied'
    AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
) qc ON h.reason='production_pending' AND h.incoming_case_id IS NULL AND (qc.org_id,qc.hold_id)=(h.org_id,h.id)
WHERE qc.conclusion IS DISTINCT FROM 'positive'
  AND d.conclusion IS DISTINCT FROM 'positive'
  AND (v.case_id IS NULL OR requirements.required IS TRUE);
