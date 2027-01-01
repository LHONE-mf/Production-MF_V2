CREATE TABLE submission_resolutions (
  org_id uuid NOT NULL,
  event_id uuid PRIMARY KEY,
  conflict_id uuid NOT NULL UNIQUE,
  author_id uuid NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  evidence jsonb NOT NULL,
  FOREIGN KEY (org_id,event_id) REFERENCES server_events (org_id,event_id),
  FOREIGN KEY (org_id,author_id) REFERENCES employees (org_id,id)
);
