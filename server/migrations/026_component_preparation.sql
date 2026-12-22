ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded') AND draft_id IS NULL));

CREATE UNIQUE INDEX one_preparation_per_component
  ON server_events (org_id, ((original::jsonb->>'startAuthorizationId')::uuid),
                    ((original::jsonb->>'itemId')::uuid))
  WHERE kind='component_preparation_recorded';
