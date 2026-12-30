ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory','opening_quality_decided','reserve_reconciled','conflict_reviewed','accounting_adjusted') AND draft_id IS NULL));

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_check,
  ADD COLUMN late_event_id uuid UNIQUE,
  ADD FOREIGN KEY (org_id, late_event_id) REFERENCES server_events (org_id, event_id),
  ADD CONSTRAINT adjustment_source CHECK ((kind='accounting_adjusted') = (late_event_id IS NOT NULL)),
  ADD CHECK (
    (reservation_id IS NULL AND consumed_at IS NULL AND (
      (kind = 'inventory_inbound' AND quantity > 0 AND supplier IS NOT NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
      OR
      (kind = 'opening_inventory' AND quantity > 0 AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NULL)
      OR
      (kind = 'warehouse_dispatch' AND quantity < 0 AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NOT NULL)
      OR
      (kind IN ('warehouse_transfer_receipt','output') AND quantity > 0 AND supplier IS NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
    ))
    OR
    (kind IN ('consumption','accounting_adjusted') AND quantity < 0 AND reservation_id IS NOT NULL AND consumed_at IS NOT NULL
      AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NULL)
  );
