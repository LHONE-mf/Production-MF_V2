CREATE TABLE route_confirmations (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  version_id uuid NOT NULL,
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, order_id, version_id),
  FOREIGN KEY (org_id, order_id, version_id) REFERENCES production_order_versions (org_id, order_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id)
);

CREATE TABLE operations (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_version_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  workshop_id uuid NOT NULL,
  stage text NOT NULL CHECK (btrim(stage) <> ''),
  FOREIGN KEY (org_id, order_id, order_version_id) REFERENCES route_confirmations (org_id, order_id, version_id),
  FOREIGN KEY (org_id, workshop_id) REFERENCES workshops (org_id, id),
  UNIQUE (org_id, order_id, order_version_id, id),
  UNIQUE (org_id, order_id, order_version_id, stage)
);

CREATE TABLE operation_dependencies (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_version_id uuid NOT NULL,
  predecessor_id uuid NOT NULL,
  successor_id uuid NOT NULL,
  PRIMARY KEY (org_id, order_id, order_version_id, successor_id, predecessor_id),
  FOREIGN KEY (org_id, order_id, order_version_id, predecessor_id) REFERENCES operations (org_id, order_id, order_version_id, id),
  FOREIGN KEY (org_id, order_id, order_version_id, successor_id) REFERENCES operations (org_id, order_id, order_version_id, id),
  CHECK (predecessor_id <> successor_id)
);
