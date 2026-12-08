ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt') AND draft_id IS NULL));

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_check,
  ADD CHECK (
    (kind = 'inventory_inbound' AND quantity > 0 AND supplier IS NOT NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
    OR
    (kind = 'warehouse_dispatch' AND quantity < 0 AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NOT NULL)
    OR
    (kind = 'warehouse_transfer_receipt' AND quantity > 0 AND supplier IS NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
  );

ALTER TABLE transfers ADD UNIQUE (org_id, id);

CREATE TABLE warehouse_transfer_receipts (
  org_id uuid NOT NULL,
  transfer_id uuid PRIMARY KEY,
  action_id uuid NOT NULL,
  position_id uuid NOT NULL,
  FOREIGN KEY (org_id, transfer_id) REFERENCES transfers (org_id, id),
  FOREIGN KEY (org_id, action_id, position_id) REFERENCES stock_movements (org_id, action_id, position_id)
);
