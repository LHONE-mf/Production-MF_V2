ALTER TABLE employees ADD COLUMN access_revision bigint NOT NULL DEFAULT 0;

CREATE FUNCTION bump_employee_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.role, NEW.blocked_at, NEW.password_hash, NEW.must_change_password)
      IS DISTINCT FROM (OLD.role, OLD.blocked_at, OLD.password_hash, OLD.must_change_password) THEN
    NEW.access_revision := OLD.access_revision + 1;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER bump_employee_access BEFORE UPDATE ON employees
FOR EACH ROW EXECUTE FUNCTION bump_employee_access();

CREATE TABLE server_events (
  org_id uuid NOT NULL, event_id uuid PRIMARY KEY, author_id uuid NOT NULL,
  device_id uuid, draft_id uuid NOT NULL, dependency_id uuid, original text NOT NULL, original_hash bytea NOT NULL,
  scope_revision bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);

CREATE TABLE event_processing (
  event_id uuid PRIMARY KEY REFERENCES server_events,
  status text NOT NULL CHECK (status IN ('received', 'waiting_dependency', 'applied', 'rejected', 'conflict')),
  revision integer NOT NULL DEFAULT 1, reason_code text, conflict_id uuid,
  CHECK ((reason_code IS NULL) = (status IN ('received', 'applied'))),
  CHECK (conflict_id IS NULL OR status = 'conflict')
);

CREATE INDEX event_processing_pending ON event_processing (event_id) WHERE status IN ('received', 'waiting_dependency');

CREATE TABLE event_variants (
  id uuid PRIMARY KEY, event_id uuid NOT NULL REFERENCES server_events,
  original text NOT NULL, original_hash bytea NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (event_id, original_hash)
);

CREATE TABLE production_order_drafts (
  org_id uuid NOT NULL, id uuid PRIMARY KEY, owner_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0), spec jsonb NOT NULL,
  updated_at timestamptz NOT NULL, event_id uuid NOT NULL UNIQUE REFERENCES server_events,
  FOREIGN KEY (org_id, owner_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, owner_id, id)
);

CREATE TABLE draft_devices (
  org_id uuid NOT NULL, owner_id uuid NOT NULL, draft_id uuid NOT NULL, device_id uuid NOT NULL,
  first_revision integer NOT NULL CHECK (first_revision > 0),
  PRIMARY KEY (org_id, owner_id, draft_id, device_id),
  FOREIGN KEY (org_id, owner_id, draft_id) REFERENCES production_order_drafts (org_id, owner_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);

CREATE TABLE server_changes (
  org_id uuid NOT NULL, owner_id uuid NOT NULL, sequence bigint NOT NULL,
  draft_id uuid NOT NULL, draft_revision integer NOT NULL, data jsonb NOT NULL,
  FOREIGN KEY (org_id, owner_id, draft_id) REFERENCES production_order_drafts (org_id, owner_id, id),
  PRIMARY KEY (org_id, owner_id, sequence), UNIQUE (draft_id, draft_revision)
);

CREATE TABLE device_sync_state (
  org_id uuid NOT NULL, owner_id uuid NOT NULL, device_id uuid NOT NULL, scope text NOT NULL,
  stream text NOT NULL CHECK (stream IN ('critical', 'regular')), sequence bigint NOT NULL,
  PRIMARY KEY (org_id, owner_id, device_id, scope, stream),
  FOREIGN KEY (org_id, owner_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, device_id) REFERENCES devices (org_id, id)
);
