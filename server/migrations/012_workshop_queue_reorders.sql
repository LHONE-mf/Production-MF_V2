ALTER TABLE operations ADD UNIQUE (org_id, workshop_id, id);

CREATE TABLE workshop_queue_reorders (
  org_id uuid NOT NULL,
  workshop_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  first_operation_id uuid NOT NULL REFERENCES operation_issues (operation_id),
  second_operation_id uuid NOT NULL REFERENCES operation_issues (operation_id),
  first_position uuid NOT NULL,
  second_position uuid NOT NULL,
  PRIMARY KEY (org_id, workshop_id, revision),
  FOREIGN KEY (org_id, workshop_id, first_operation_id) REFERENCES operations (org_id, workshop_id, id),
  FOREIGN KEY (org_id, workshop_id, second_operation_id) REFERENCES operations (org_id, workshop_id, id),
  CHECK (first_operation_id <> second_operation_id AND first_position <> second_position)
);

CREATE INDEX workshop_queue_reorders_first_idx ON workshop_queue_reorders (first_operation_id);
CREATE INDEX workshop_queue_reorders_second_idx ON workshop_queue_reorders (second_operation_id);
