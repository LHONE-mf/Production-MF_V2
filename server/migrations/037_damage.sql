ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected','remaining_confirmed','mixing_submitted','component_preparation_recorded',
                       'preparation_mode_added','operation_result','operation_closed','production_quality_decided',
                       'opening_staged','opening_inventory','opening_quality_decided','reserve_reconciled','conflict_reviewed','accounting_adjusted','reserve_released','quality_hold_recorded','quality_decided') AND draft_id IS NULL));
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_check,
  ADD CHECK (
    (reservation_id IS NULL AND consumed_at IS NULL AND (
      (kind = 'inventory_inbound' AND quantity > 0 AND supplier IS NOT NULL AND arrived_at IS NOT NULL AND dispatched_at IS NULL)
      OR
      (kind = 'writeoff' AND quantity < 0 AND supplier IS NULL AND arrived_at IS NULL AND dispatched_at IS NULL) OR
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

CREATE UNIQUE INDEX one_writeoff_per_damage ON server_events(org_id,dependency_id)
  WHERE kind='quality_decided' AND original::jsonb#>>'{payload,kind}'='writeoff';

CREATE VIEW received_damage AS
WITH sources AS (
  SELECT r.org_id,r.position_id,r.action_id AS hold_id,
    (e.original::jsonb#>>'{payload,damagedQuantity}')::numeric AS quantity,
    e.original::jsonb#>>'{payload,damageDescription}' AS reason
  FROM warehouse_transfer_receipts r JOIN server_events e ON (e.org_id,e.event_id)=(r.org_id,r.action_id)
  UNION ALL
  SELECT r.org_id,r.position_id,e.event_id,(e.original::jsonb#>>'{payload,quantity}')::numeric,
    e.original::jsonb#>>'{payload,reason}'
  FROM warehouse_transfer_receipts r JOIN server_events e ON (e.org_id,e.dependency_id)=(r.org_id,r.action_id)
  JOIN event_processing ep USING(event_id)
  WHERE e.kind='quality_hold_recorded' AND ep.status='applied'
)
SELECT s.*, w.event_id AS writeoff_id FROM sources s LEFT JOIN (
  SELECT e.org_id,e.dependency_id,e.event_id,m.position_id,-m.quantity AS quantity
  FROM server_events e JOIN event_processing ep USING(event_id)
  JOIN stock_movements m ON (m.org_id,m.action_id)=(e.org_id,e.event_id)
  WHERE e.kind='quality_decided' AND ep.status='applied' AND m.kind='writeoff'
) w ON (w.org_id,w.position_id,w.dependency_id,w.quantity)=(s.org_id,s.position_id,s.hold_id,s.quantity)
WHERE s.quantity>0;
