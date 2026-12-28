ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed') AND draft_id IS NULL));

CREATE UNIQUE INDEX one_result_and_close_per_operation ON server_events
  (org_id, kind, ((original::jsonb#>>'{payload,operationId}')::uuid))
  WHERE kind IN ('operation_result','operation_closed');

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_check,
  ADD CHECK (
    (reservation_id IS NULL AND consumed_at IS NULL AND (
      (kind = 'inventory_inbound' AND quantity > 0 AND supplier IS NOT NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
      OR
      (kind = 'warehouse_dispatch' AND quantity < 0 AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NOT NULL)
      OR
      (kind IN ('warehouse_transfer_receipt','output') AND quantity > 0 AND supplier IS NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
    ))
    OR
    (kind = 'consumption' AND quantity < 0 AND reservation_id IS NOT NULL AND consumed_at IS NOT NULL
      AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NULL)
  );
CREATE UNIQUE INDEX one_output_per_action ON stock_movements (org_id, action_id) WHERE kind='output';

CREATE VIEW closed_operations AS
  SELECT org_id, (original::jsonb#>>'{payload,operationId}')::uuid AS operation_id, event_id
  FROM server_events WHERE kind='operation_closed';
