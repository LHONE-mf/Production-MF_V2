CREATE TABLE tech_cards (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id),
  code text NOT NULL CHECK (code = btrim(code) AND char_length(code) BETWEEN 1 AND 80),
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX tech_cards_org_code ON tech_cards (org_id, lower(code));

CREATE TABLE tech_card_versions (
  org_id uuid NOT NULL,
  id uuid PRIMARY KEY,
  card_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  base_version_id uuid,
  proposal boolean NOT NULL,
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL,
  requirements jsonb NOT NULL CHECK (jsonb_typeof(requirements) = 'object'),
  FOREIGN KEY (org_id, card_id) REFERENCES tech_cards (org_id, id),
  FOREIGN KEY (org_id, card_id, base_version_id) REFERENCES tech_card_versions (org_id, card_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  UNIQUE (org_id, card_id, id),
  UNIQUE (org_id, id),
  UNIQUE (card_id, version)
);

CREATE TABLE tech_card_version_decisions (
  org_id uuid NOT NULL,
  version_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('published', 'withdrawn')),
  severity text CHECK (severity IN ('critical', 'noncritical')),
  reason text NOT NULL,
  author_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, version_id) REFERENCES tech_card_versions (org_id, id),
  FOREIGN KEY (org_id, author_id) REFERENCES employees (org_id, id),
  PRIMARY KEY (version_id, status),
  CHECK ((status = 'withdrawn') = (severity IS NOT NULL))
);
