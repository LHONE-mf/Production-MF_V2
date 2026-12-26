ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added') AND draft_id IS NULL));

CREATE UNIQUE INDEX one_added_mode_per_step
  ON server_events (org_id, ((original::jsonb->>'observationEventId')::uuid),
                    ((original::jsonb->>'stepNumber')::int))
  WHERE kind='preparation_mode_added';
