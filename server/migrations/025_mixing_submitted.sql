ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted') AND draft_id IS NULL));

CREATE UNIQUE INDEX one_mixing_submission_per_start
  ON server_events (org_id, ((original::jsonb->>'startAuthorizationId')::uuid))
  WHERE kind='mixing_submitted';
