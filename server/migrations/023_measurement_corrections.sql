ALTER TABLE server_events DROP CONSTRAINT server_events_check,
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind IN ('inventory_inbound','warehouse_dispatch','warehouse_transfer_receipt',
                       'critical_start_authorized','measurement_recorded','material_consumed',
                       'measurement_corrected') AND draft_id IS NULL));

-- Corrections belong to one observation. Its parameter, unit and time never move.
CREATE TABLE measurement_corrections (
  org_id uuid NOT NULL,
  measurement_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  previous_id uuid,
  revision integer NOT NULL CHECK (revision > 0),
  old_value text NOT NULL,
  new_value text NOT NULL CHECK (new_value ~ '^-?(0|[1-9][0-9]*)([.][0-9]+)?$'),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  occurred_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, measurement_id) REFERENCES measurements (org_id, id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id),
  UNIQUE (org_id, measurement_id, id),
  FOREIGN KEY (org_id, measurement_id, previous_id) REFERENCES measurement_corrections (org_id, measurement_id, id),
  CHECK ((revision = 1) = (previous_id IS NULL)),
  UNIQUE (org_id, measurement_id, revision),
  UNIQUE (org_id, measurement_id, previous_id)
);
