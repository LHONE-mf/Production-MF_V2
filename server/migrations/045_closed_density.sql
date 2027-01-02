ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory','opening_quality_decided','reserve_reconciled','conflict_reviewed','accounting_adjusted','reserve_released','quality_hold_recorded','quality_decided',
                       'operation_version_acknowledged','mixing_submission','operation_version_apply','production_recheck','density_proposed','density_approved') AND draft_id IS NULL));

CREATE UNIQUE INDEX one_density_step ON server_events(org_id,kind,dependency_id)
  WHERE kind IN ('density_proposed','density_approved');
