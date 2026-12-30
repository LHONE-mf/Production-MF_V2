ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory','opening_quality_decided','reserve_reconciled','conflict_reviewed','accounting_adjusted','reserve_released') AND draft_id IS NULL));

-- Preserve opening controls. Only the original dispute can be discharged, never a transferred hold.
CREATE OR REPLACE VIEW transferable_quality_holds AS
SELECT h.* FROM quality_holds h
WHERE (h.reason <> 'opening_unverified' OR h.incoming_case_id IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM server_events e JOIN event_processing ep USING(event_id)
  JOIN opening_rows r ON r.org_id=e.org_id AND r.lot_id::text=e.original::jsonb->'payload'->>'lotId'
  JOIN stock_positions p ON (p.org_id,p.lot_id)=(r.org_id,r.lot_id)
  WHERE e.kind='opening_quality_decided' AND ep.status='applied'
    AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
    AND (p.org_id,p.id)=(h.org_id,h.position_id)
    AND e.original::jsonb->'payload' @> jsonb_build_object(
      'stageId',r.stage_id,'rowNumber',r.row_number,'actNumber',r.act_number,
      'conclusion','positive','validity','valid','holdIds',jsonb_build_array(h.id))
))
AND (h.reason <> 'reserve_dispute' OR h.incoming_case_id IS NOT NULL OR NOT EXISTS (
  SELECT FROM server_events e JOIN event_processing ep USING(event_id)
  JOIN stock_movements m ON (m.org_id,m.id)=(e.org_id,e.dependency_id)
  JOIN server_events k ON (k.org_id,k.dependency_id)=(e.org_id,h.id)
  JOIN server_events measurement ON (measurement.org_id,measurement.event_id)=(h.org_id,h.id)
  CROSS JOIN LATERAL (SELECT e.original::jsonb->'payload' AS request) body
  WHERE e.org_id=h.org_id AND e.kind='reserve_released' AND ep.status='applied'
    AND m.kind='accounting_adjusted' AND m.position_id=h.position_id AND k.kind='reserve_reconciled'
    AND request @> jsonb_build_object('reconciliationEventId',k.event_id,'reservationId',m.reservation_id,
      'conflictId',m.late_event_id,'accountingOnly',true)
    -- New conflict IDs and variants are outside the chief's verified evidence set.
    AND NOT EXISTS (SELECT FROM server_events late WHERE late.org_id=e.org_id
      AND ((late.kind='material_consumed' AND late.dependency_id=measurement.dependency_id)
        OR (late.kind='remaining_confirmed'
          AND lower(late.original::jsonb#>>'{payload,consumptionEventId}')=measurement.dependency_id::text))
      AND NOT (request->'sources' ? late.event_id::text))
    AND NOT EXISTS (SELECT FROM event_variants v WHERE
      (v.event_id=e.event_id OR request->'sources' ? v.event_id::text)
      AND NOT (request->'variants' ? v.id::text))
));
