ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed') AND draft_id IS NULL));

ALTER TABLE reservations ADD UNIQUE (org_id, position_id, id);
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_check,
  ADD COLUMN reservation_id uuid,
  ADD COLUMN consumed_at timestamptz,
  ADD FOREIGN KEY (org_id, position_id, reservation_id) REFERENCES reservations (org_id, position_id, id),
  ADD CHECK (
    (reservation_id IS NULL AND consumed_at IS NULL AND (
      (kind = 'inventory_inbound' AND quantity > 0 AND supplier IS NOT NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
      OR
      (kind = 'warehouse_dispatch' AND quantity < 0 AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NOT NULL)
      OR
      (kind = 'warehouse_transfer_receipt' AND quantity > 0 AND supplier IS NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
    ))
    OR
    (kind = 'consumption' AND quantity < 0 AND reservation_id IS NOT NULL AND consumed_at IS NOT NULL
      AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NULL)
  );
