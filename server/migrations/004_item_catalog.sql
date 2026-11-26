CREATE TABLE items (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id),
  sku text NOT NULL CHECK (sku = btrim(sku) AND char_length(sku) BETWEEN 1 AND 80),
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 160),
  kind text NOT NULL CHECK (kind IN ('raw','material','intermediate','finished')),
  unit text NOT NULL CHECK (unit = btrim(unit) AND char_length(unit) BETWEEN 1 AND 32),
  created_by uuid NOT NULL,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, created_by) REFERENCES employees (org_id, id),
  UNIQUE (org_id, id)
);

CREATE UNIQUE INDEX items_org_sku ON items (org_id, lower(sku));
