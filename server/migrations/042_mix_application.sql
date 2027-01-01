ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory','opening_quality_decided','reserve_reconciled','conflict_reviewed','accounting_adjusted','reserve_released','quality_hold_recorded','quality_decided',
                       'operation_version_acknowledged','mixing_submission','operation_version_apply') AND draft_id IS NULL));

CREATE TABLE operation_version_applications (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  base_version_id uuid NOT NULL,
  version_id uuid NOT NULL CHECK (version_id <> base_version_id),
  event_id uuid NOT NULL UNIQUE,
  PRIMARY KEY (org_id, operation_id),
  FOREIGN KEY (org_id, order_id, base_version_id, operation_id)
    REFERENCES operations (org_id, order_id, order_version_id, id),
  FOREIGN KEY (org_id, employee_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, order_id, version_id) REFERENCES production_order_versions (org_id, order_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id)
);
