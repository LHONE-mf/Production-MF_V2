ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory') AND draft_id IS NULL));

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_check,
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
    (kind = 'consumption' AND quantity < 0 AND reservation_id IS NOT NULL AND consumed_at IS NOT NULL
      AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NULL)
  );

-- One sealed act and at most one posting, even with fresh command keys.
CREATE UNIQUE INDEX one_opening_per_org ON server_events (org_id,kind)
  WHERE kind IN ('opening_staged','opening_inventory');

CREATE TABLE opening_rows (
  org_id uuid NOT NULL,
  act_number text NOT NULL CHECK (act_number=btrim(act_number) AND char_length(act_number) BETWEEN 1 AND 120),
  row_number integer NOT NULL CHECK (row_number>0),
  stage_id uuid NOT NULL,
  lot_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  PRIMARY KEY (org_id,act_number,row_number),
  FOREIGN KEY (org_id,stage_id) REFERENCES server_events (org_id,event_id)
);
