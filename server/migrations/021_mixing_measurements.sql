ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded') AND draft_id IS NULL));

-- One used authorization identifies the batch and pins its operation and order version.
CREATE TABLE measurements (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  authorization_id uuid NOT NULL,
  lot_id uuid,
  occurred_at timestamptz NOT NULL,
  parameter text NOT NULL CHECK (btrim(parameter) <> ''),
  original_value text NOT NULL CHECK (original_value ~ '^-?(0|[1-9][0-9]*)([.][0-9]+)?$'),
  unit text NOT NULL CHECK (btrim(unit) <> ''),
  sample_context jsonb NOT NULL CHECK (jsonb_typeof(sample_context) = 'object'),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  FOREIGN KEY (org_id, authorization_id) REFERENCES start_authorizations (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id)
);
CREATE INDEX measurements_batch ON measurements (org_id, authorization_id, occurred_at);
