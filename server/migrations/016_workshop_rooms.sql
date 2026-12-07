ALTER TABLE locations ADD UNIQUE (org_id, workshop_id, id);

CREATE TABLE workshop_rooms (
  org_id uuid NOT NULL,
  workshop_id uuid NOT NULL,
  location_id uuid NOT NULL,
  PRIMARY KEY (org_id, workshop_id),
  FOREIGN KEY (org_id, workshop_id, location_id) REFERENCES locations (org_id, workshop_id, id)
);
