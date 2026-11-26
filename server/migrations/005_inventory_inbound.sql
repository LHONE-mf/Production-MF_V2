ALTER TABLE server_events ALTER COLUMN draft_id DROP NOT NULL;
ALTER TABLE server_events ADD COLUMN kind text NOT NULL DEFAULT 'draft_saved',
  ADD CHECK ((kind = 'draft_saved' AND draft_id IS NOT NULL) OR
             (kind = 'inventory_inbound' AND draft_id IS NULL)),
  ADD UNIQUE (org_id, event_id);

CREATE DOMAIN finite_quantity AS numeric
  CHECK (VALUE::text NOT IN ('NaN', 'Infinity', '-Infinity'));

CREATE TABLE locations (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  workshop_id uuid NOT NULL,
  code text NOT NULL CHECK (code = btrim(code) AND char_length(code) BETWEEN 1 AND 120),
  FOREIGN KEY (org_id, workshop_id) REFERENCES workshops (org_id, id),
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX locations_workshop_code ON locations (workshop_id, lower(code));

CREATE TABLE lots (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  item_id uuid NOT NULL,
  number text NOT NULL,
  manufacturer text NOT NULL,
  manufactured_on date,
  original_expires_at timestamptz,
  input_check_required boolean NOT NULL,
  created_event_id uuid NOT NULL,
  FOREIGN KEY (org_id, item_id) REFERENCES items (org_id, id),
  FOREIGN KEY (org_id, created_event_id) REFERENCES server_events (org_id, event_id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, item_id, manufacturer, number)
);

CREATE TABLE handling_units (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  lot_id uuid NOT NULL,
  code text NOT NULL,
  kind text NOT NULL,
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  UNIQUE (org_id, lot_id, id)
);
CREATE UNIQUE INDEX handling_units_org_code ON handling_units (org_id, lower(code));

CREATE TABLE stock_positions (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  lot_id uuid NOT NULL,
  handling_unit_id uuid NOT NULL,
  location_id uuid NOT NULL,
  physical_quantity finite_quantity NOT NULL CHECK (physical_quantity >= 0),
  FOREIGN KEY (org_id, lot_id, handling_unit_id) REFERENCES handling_units (org_id, lot_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, handling_unit_id, location_id)
);
CREATE INDEX stock_positions_location ON stock_positions (org_id, location_id);

CREATE TABLE physical_actions (
  org_id uuid NOT NULL,
  action_id uuid NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  input_hash bytea NOT NULL,
  PRIMARY KEY (org_id, action_id),
  FOREIGN KEY (org_id, event_id) REFERENCES server_events (org_id, event_id)
);

CREATE TABLE stock_movements (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  position_id uuid NOT NULL,
  action_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind = 'inventory_inbound'),
  quantity finite_quantity NOT NULL CHECK (quantity > 0),
  supplier text NOT NULL,
  arrived_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, position_id) REFERENCES stock_positions (org_id, id),
  FOREIGN KEY (org_id, action_id) REFERENCES physical_actions (org_id, action_id),
  UNIQUE (org_id, action_id, position_id)
);
CREATE INDEX stock_movements_recent ON stock_movements (org_id, arrived_at DESC, id);
