CREATE TABLE incoming_quality_versions (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  item_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  effective_at timestamptz NOT NULL,
  author_id uuid NOT NULL,
  required boolean NOT NULL,
  criteria jsonb NOT NULL CHECK (jsonb_typeof(criteria) = 'array'),
  program text NOT NULL,
  reason text NOT NULL,
  CHECK ((required AND jsonb_array_length(criteria) > 0 AND program <> '') OR
         (NOT required AND criteria = '[]'::jsonb AND program = '')),
  FOREIGN KEY (org_id, item_id) REFERENCES items (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, item_id, id),
  UNIQUE (org_id, item_id, revision),
  UNIQUE (org_id, item_id, effective_at)
);

CREATE TABLE incoming_quality_cases (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  lot_id uuid NOT NULL,
  item_id uuid NOT NULL,
  action_id uuid,
  author_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL CHECK (kind IN ('none', 'required', 'review', 'legacy', 'assigned')),
  version_id uuid,
  reason text NOT NULL,
  CHECK (kind NOT IN ('required', 'assigned') OR version_id IS NOT NULL),
  FOREIGN KEY (org_id, lot_id) REFERENCES lots (org_id, id),
  FOREIGN KEY (org_id, action_id) REFERENCES physical_actions (org_id, action_id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  FOREIGN KEY (org_id, item_id, version_id) REFERENCES incoming_quality_versions (org_id, item_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, id, item_id),
  UNIQUE (org_id, action_id)
);
CREATE INDEX incoming_quality_cases_lot ON incoming_quality_cases (org_id, lot_id);

CREATE TABLE incoming_quality_reviews (
  org_id uuid NOT NULL,
  case_id uuid PRIMARY KEY,
  item_id uuid NOT NULL,
  version_id uuid,
  author_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_arrived_at timestamptz,
  reason text NOT NULL,
  FOREIGN KEY (org_id, case_id, item_id) REFERENCES incoming_quality_cases (org_id, id, item_id),
  FOREIGN KEY (org_id, item_id, version_id) REFERENCES incoming_quality_versions (org_id, item_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id)
);

CREATE TABLE quality_holds (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  position_id uuid NOT NULL,
  incoming_case_id uuid,
  reason text NOT NULL,
  FOREIGN KEY (org_id, position_id) REFERENCES stock_positions (org_id, id),
  FOREIGN KEY (org_id, incoming_case_id) REFERENCES incoming_quality_cases (org_id, id),
  UNIQUE (org_id, incoming_case_id, position_id)
);
CREATE INDEX quality_holds_position ON quality_holds (org_id, position_id);

CREATE TABLE quality_reports (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  case_id uuid NOT NULL,
  item_id uuid NOT NULL,
  version_id uuid NOT NULL,
  number text NOT NULL,
  inspected_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  author_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt > 0),
  program text NOT NULL,
  observation_note text NOT NULL,
  observations jsonb NOT NULL CHECK (jsonb_typeof(observations) = 'array'),
  results jsonb NOT NULL CHECK (jsonb_typeof(results) = 'array'),
  FOREIGN KEY (org_id, case_id, item_id) REFERENCES incoming_quality_cases (org_id, id, item_id),
  FOREIGN KEY (org_id, item_id, version_id) REFERENCES incoming_quality_versions (org_id, item_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, case_id, attempt),
  UNIQUE (org_id, number)
);

CREATE TABLE quality_decisions (
  org_id uuid NOT NULL,
  report_id uuid PRIMARY KEY,
  author_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  conclusion text NOT NULL CHECK (conclusion IN ('positive', 'negative')),
  reason text NOT NULL,
  FOREIGN KEY (org_id, report_id) REFERENCES quality_reports (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id)
);

-- Backfill the restriction actually in effect at upgrade. Previously available positions stay as recorded.
INSERT INTO incoming_quality_cases (org_id, id, lot_id, item_id, action_id, author_id, kind, reason)
SELECT DISTINCT lot.org_id, a.action_id, lot.id, lot.item_id, a.action_id, e.author_id, 'legacy', 'legacy_required'
FROM lots lot
JOIN stock_positions p ON (p.org_id, p.lot_id) = (lot.org_id, lot.id)
JOIN stock_movements m ON (m.org_id, m.position_id) = (p.org_id, p.id)
JOIN physical_actions a ON (a.org_id, a.action_id) = (m.org_id, m.action_id)
JOIN server_events e ON (e.org_id, e.event_id) = (a.org_id, a.event_id)
WHERE lot.input_check_required;

INSERT INTO quality_holds (org_id, position_id, incoming_case_id, reason)
SELECT m.org_id, m.position_id, c.id, 'incoming_quality'
FROM stock_movements m
JOIN incoming_quality_cases c ON (c.org_id, c.action_id) = (m.org_id, m.action_id);

-- One availability projection for the warehouse and incoming quality. A release is scoped to its own case.
CREATE VIEW active_quality_holds AS
SELECT h.org_id, h.position_id, h.incoming_case_id,
  CASE WHEN h.incoming_case_id IS NULL THEN h.reason
       WHEN d.conclusion = 'negative' THEN 'incoming_negative'
       WHEN c.kind = 'review' AND v.case_id IS NULL THEN 'incoming_time_review'
       WHEN c.kind = 'legacy' AND v.case_id IS NULL THEN 'incoming_legacy_review'
       ELSE 'incoming_pending' END AS reason
FROM quality_holds h
LEFT JOIN incoming_quality_cases c ON (c.org_id, c.id) = (h.org_id, h.incoming_case_id)
LEFT JOIN incoming_quality_reviews v ON (v.org_id, v.case_id) = (c.org_id, c.id)
LEFT JOIN incoming_quality_versions requirements ON (requirements.org_id, requirements.id) = (v.org_id, v.version_id)
LEFT JOIN LATERAL (
  SELECT q.conclusion FROM quality_reports r JOIN quality_decisions q ON (q.org_id, q.report_id) = (r.org_id, r.id)
  WHERE (r.org_id, r.case_id) = (c.org_id, c.id)
  ORDER BY r.attempt DESC LIMIT 1
) d ON true
WHERE d.conclusion IS DISTINCT FROM 'positive'
  AND (v.case_id IS NULL OR requirements.required IS TRUE);

-- C2.1.3 reads existing active reservations without granting a reservation workflow.
CREATE TABLE reservations (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  position_id uuid NOT NULL,
  quantity finite_quantity NOT NULL CHECK (quantity > 0),
  remaining finite_quantity NOT NULL CHECK (remaining >= 0 AND remaining <= quantity),
  FOREIGN KEY (org_id, position_id) REFERENCES stock_positions (org_id, id)
);
CREATE INDEX reservations_position ON reservations (org_id, position_id) WHERE remaining > 0;

CREATE TABLE file_attachments (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  case_id uuid NOT NULL,
  author_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('supplier', 'qa')),
  name text NOT NULL,
  media_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  verified_at timestamptz,
  FOREIGN KEY (org_id, case_id) REFERENCES incoming_quality_cases (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, id)
);
CREATE INDEX file_attachments_case ON file_attachments (org_id, case_id);

CREATE TABLE file_chunks (
  org_id uuid NOT NULL,
  file_id uuid NOT NULL,
  part integer NOT NULL CHECK (part >= 0),
  contents bytea NOT NULL CHECK (octet_length(contents) BETWEEN 1 AND 262144),
  FOREIGN KEY (org_id, file_id) REFERENCES file_attachments (org_id, id),
  PRIMARY KEY (org_id, file_id, part)
);

CREATE TABLE quality_report_files (
  org_id uuid NOT NULL,
  report_id uuid NOT NULL,
  file_id uuid NOT NULL,
  FOREIGN KEY (org_id, report_id) REFERENCES quality_reports (org_id, id),
  FOREIGN KEY (org_id, file_id) REFERENCES file_attachments (org_id, id),
  PRIMARY KEY (org_id, report_id, file_id)
);
