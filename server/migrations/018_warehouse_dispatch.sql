ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch') AND draft_id IS NULL));

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_check,
  DROP CONSTRAINT stock_movements_quantity_check,
  ALTER COLUMN supplier DROP NOT NULL,
  ALTER COLUMN arrived_at DROP NOT NULL,
  ADD COLUMN dispatched_at timestamptz,
  ADD CHECK (
    (kind = 'inventory_inbound' AND quantity > 0 AND supplier IS NOT NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
    OR
    (kind = 'warehouse_dispatch' AND quantity < 0 AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NOT NULL)
  );

ALTER TABLE operations ADD UNIQUE (org_id, id, workshop_id);
ALTER TABLE material_requests ADD UNIQUE (org_id, operation_id);

-- Each shipped whole package has one stable transfer ID. Actual placement belongs to a later receipt.
CREATE TABLE transfers (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  operation_id uuid NOT NULL,
  source_position_id uuid NOT NULL,
  destination_workshop_id uuid NOT NULL,
  sent_quantity finite_quantity NOT NULL CHECK (sent_quantity > 0),
  dispatched_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, operation_id) REFERENCES material_requests (org_id, operation_id),
  FOREIGN KEY (org_id, operation_id, destination_workshop_id) REFERENCES operations (org_id, id, workshop_id),
  FOREIGN KEY (org_id, id, source_position_id) REFERENCES stock_movements (org_id, action_id, position_id)
);
CREATE INDEX transfers_request ON transfers (org_id, operation_id);
