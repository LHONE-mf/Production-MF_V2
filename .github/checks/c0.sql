-- Synthetic data only. Run after the C0 DDL on a temporary database.
BEGIN;
CREATE FUNCTION pg_temp.c0_id(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

CREATE FUNCTION pg_temp.expect_violation(command text, expected text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE command;
  RAISE EXCEPTION 'Expected SQLSTATE %: %', expected, command;
EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE <> expected THEN RAISE; END IF;
END
$$;

-- Any FK between tenant tables must carry the tenant on both sides.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint AS fk
    JOIN pg_attribute AS source ON source.attrelid = fk.conrelid AND source.attnum = fk.conkey[1]
    JOIN pg_attribute AS target ON target.attrelid = fk.confrelid AND target.attnum = fk.confkey[1]
    WHERE fk.contype = 'f' AND fk.connamespace = 'public'::regnamespace
      AND fk.confrelid <> 'public.organizations'::regclass
      AND (source.attname <> 'org_id' OR target.attname <> 'org_id')
  ) THEN RAISE EXCEPTION 'Foreign key without organization scope'; END IF;
END
$$;

INSERT INTO organizations VALUES (pg_temp.c0_id(1), 'synthetic A'), (pg_temp.c0_id(2), 'synthetic B');
INSERT INTO workshops (id, org_id, code) VALUES (pg_temp.c0_id(11), pg_temp.c0_id(1), 'A'), (pg_temp.c0_id(12), pg_temp.c0_id(2), 'B');
INSERT INTO employees (id, org_id, login, name, role, password_hash, must_change_password) VALUES
  (pg_temp.c0_id(21), pg_temp.c0_id(1), 'demo', 'synthetic A', 'chief', '$argon2id$synthetic', true),
  (pg_temp.c0_id(22), pg_temp.c0_id(2), 'demo', 'synthetic B', 'chief', '$argon2id$synthetic', true);
INSERT INTO employee_workshops VALUES (pg_temp.c0_id(1), pg_temp.c0_id(21), pg_temp.c0_id(11));
SELECT pg_temp.expect_violation($q$INSERT INTO employee_workshops VALUES (pg_temp.c0_id(1), pg_temp.c0_id(21), pg_temp.c0_id(12))$q$, '23503');
INSERT INTO devices (id, org_id, public_key, status, approval_epoch) VALUES
  (pg_temp.c0_id(31), pg_temp.c0_id(1), '\x01', 'approved', 1), (pg_temp.c0_id(32), pg_temp.c0_id(2), '\x02', 'approved', 1);
SELECT pg_temp.expect_violation($q$INSERT INTO sessions (org_id, id, employee_id, device_id, token_hash, expires_at)
  VALUES (pg_temp.c0_id(1), pg_temp.c0_id(33), pg_temp.c0_id(21), pg_temp.c0_id(32), '\x01', now())$q$, '23503');
INSERT INTO offline_permits (org_id,id,employee_id,device_id,approval_epoch,issued_at,expires_at,key_id,claims)
  VALUES (pg_temp.c0_id(1),pg_temp.c0_id(34),pg_temp.c0_id(21),pg_temp.c0_id(31),1,now(),now() + interval '24 hours','synthetic','{}');
SELECT pg_temp.expect_violation($q$UPDATE offline_permits SET expires_at = expires_at + interval '1 millisecond'$q$, '23514');

INSERT INTO server_events (org_id, event_id, author_id, event_type, physical_action_id, occurred_at, envelope_version, original, content_hash)
SELECT pg_temp.c0_id(1), pg_temp.c0_id(event), pg_temp.c0_id(21), kind, pg_temp.c0_id(action), now(), 1, '\x00', decode(repeat('00',32),'hex')
FROM (VALUES (41,'material_consumed',45),(42,'material_consumed',45),(43,'dispatch',46),(44,'receipt',47)) AS facts(event,kind,action);
-- Pending and replayed originals can coexist; only the canonical applied event can claim a key.
INSERT INTO event_processing (org_id, event_id, revision, status, reason_code) VALUES
  (pg_temp.c0_id(1), pg_temp.c0_id(42), 1, 'waiting_file', 'file_required'),
  (pg_temp.c0_id(1), pg_temp.c0_id(44), 1, 'waiting_dependency', 'dependency_missing');
INSERT INTO event_dependencies VALUES (pg_temp.c0_id(1), pg_temp.c0_id(44), pg_temp.c0_id(99));
INSERT INTO physical_actions SELECT pg_temp.c0_id(1), pg_temp.c0_id(45), pg_temp.c0_id(41), decode(repeat('00',32),'hex');
SELECT pg_temp.expect_violation($q$INSERT INTO physical_actions SELECT pg_temp.c0_id(1), pg_temp.c0_id(45), pg_temp.c0_id(42), decode(repeat('00',32),'hex')$q$, '23505');
SELECT pg_temp.expect_violation($q$INSERT INTO physical_actions SELECT pg_temp.c0_id(1), pg_temp.c0_id(48), pg_temp.c0_id(42), decode(repeat('00',32),'hex')$q$, '23503');

INSERT INTO production_orders (id,org_id,number,priority,status,created_by) VALUES
  (pg_temp.c0_id(51),pg_temp.c0_id(1),'PZ',0,'approved',pg_temp.c0_id(21));
INSERT INTO production_order_versions (id,org_id,order_id,version,author_id,at,reason,requirements,planned_result) VALUES
  (pg_temp.c0_id(52),pg_temp.c0_id(1),pg_temp.c0_id(51),1,pg_temp.c0_id(21),now(),'synthetic','{}','{}');
INSERT INTO operations (id,org_id,order_id,workshop_id,order_version_id,stage,status,critical) VALUES
  (pg_temp.c0_id(53),pg_temp.c0_id(1),pg_temp.c0_id(51),pg_temp.c0_id(11),pg_temp.c0_id(52),'mix','active',true);
SELECT pg_temp.expect_violation($q$INSERT INTO operations (id,org_id,order_id,workshop_id,order_version_id,stage,status,critical) VALUES
  (pg_temp.c0_id(54),pg_temp.c0_id(1),pg_temp.c0_id(51),pg_temp.c0_id(12),pg_temp.c0_id(52),'mix','active',true)$q$, '23503');

INSERT INTO items (id,org_id,sku,name,kind,unit,published_at) VALUES (pg_temp.c0_id(61),pg_temp.c0_id(1),'SKU','synthetic','raw','kg',now());
INSERT INTO lots (id,org_id,item_id,number,created_event_id,attributes) VALUES (pg_temp.c0_id(62),pg_temp.c0_id(1),pg_temp.c0_id(61),'lot',pg_temp.c0_id(41),'{}');
INSERT INTO handling_units (id,org_id,lot_id,code,kind,indivisible) VALUES (pg_temp.c0_id(63),pg_temp.c0_id(1),pg_temp.c0_id(62),'box','box',true);
SELECT pg_temp.expect_violation($q$INSERT INTO handling_units (id,org_id,lot_id,code,kind,indivisible) VALUES
  (pg_temp.c0_id(64),pg_temp.c0_id(2),pg_temp.c0_id(62),'box','box',true)$q$, '23503');
INSERT INTO locations (id,org_id,workshop_id,code) VALUES
  (pg_temp.c0_id(65),pg_temp.c0_id(1),pg_temp.c0_id(11),'from'), (pg_temp.c0_id(66),pg_temp.c0_id(1),pg_temp.c0_id(11),'to'), (pg_temp.c0_id(67),pg_temp.c0_id(2),pg_temp.c0_id(12),'other');
INSERT INTO stock_positions (id,org_id,lot_id,handling_unit_id,location_id,physical_quantity,quality_state,revision) VALUES
  (pg_temp.c0_id(71),pg_temp.c0_id(1),pg_temp.c0_id(62),pg_temp.c0_id(63),pg_temp.c0_id(65),10,'eligible',1),
  (pg_temp.c0_id(72),pg_temp.c0_id(1),pg_temp.c0_id(62),pg_temp.c0_id(63),pg_temp.c0_id(66),0,'unknown',1);
SELECT pg_temp.expect_violation($q$UPDATE stock_positions SET location_id=pg_temp.c0_id(67) WHERE id=pg_temp.c0_id(71)$q$, '23503');
SELECT pg_temp.expect_violation($q$UPDATE stock_positions SET physical_quantity='NaN' WHERE id=pg_temp.c0_id(71)$q$, '23514');
SELECT pg_temp.expect_violation($q$UPDATE stock_positions SET physical_quantity='Infinity' WHERE id=pg_temp.c0_id(71)$q$, '23514');
INSERT INTO start_authorizations (id,org_id,event_id,operation_id,order_version_id,employee_id,max_quantity,unit,authorized_at) VALUES
  (pg_temp.c0_id(81),pg_temp.c0_id(1),pg_temp.c0_id(41),pg_temp.c0_id(53),pg_temp.c0_id(52),pg_temp.c0_id(21),4,'kg',now());
INSERT INTO reservations (id,org_id,position_id,operation_id,authorization_id,quantity,remaining,status) VALUES
  (pg_temp.c0_id(82),pg_temp.c0_id(1),pg_temp.c0_id(71),pg_temp.c0_id(53),pg_temp.c0_id(81),4,4,'active');
SELECT pg_temp.expect_violation($q$UPDATE reservations SET remaining=5 WHERE id=pg_temp.c0_id(82)$q$, '23514');
INSERT INTO stock_movements (id,org_id,event_id,line,position_id,reservation_id,kind,delta) VALUES
  (pg_temp.c0_id(83),pg_temp.c0_id(1),pg_temp.c0_id(41),1,pg_temp.c0_id(71),pg_temp.c0_id(82),'consumption',-1);
SELECT pg_temp.expect_violation($q$INSERT INTO stock_movements (id,org_id,event_id,line,position_id,reservation_id,kind,delta) VALUES
  (pg_temp.c0_id(84),pg_temp.c0_id(1),pg_temp.c0_id(42),1,pg_temp.c0_id(71),pg_temp.c0_id(82),'consumption',-1)$q$, '23503');
SELECT pg_temp.expect_violation($q$INSERT INTO stock_movements (id,org_id,event_id,line,position_id,reservation_id,kind,delta) VALUES
  (pg_temp.c0_id(84),pg_temp.c0_id(1),pg_temp.c0_id(41),2,pg_temp.c0_id(72),pg_temp.c0_id(82),'consumption',-1)$q$, '23503');
SELECT pg_temp.expect_violation($q$INSERT INTO stock_movements (id,org_id,event_id,line,position_id,reservation_id,kind,delta) VALUES
  (pg_temp.c0_id(84),pg_temp.c0_id(1),pg_temp.c0_id(41),1,pg_temp.c0_id(71),pg_temp.c0_id(82),'consumption',-1)$q$, '23505');
SELECT pg_temp.expect_violation($q$UPDATE stock_movements SET delta=1 WHERE id=pg_temp.c0_id(83)$q$, '23514');

INSERT INTO physical_actions SELECT pg_temp.c0_id(1), pg_temp.c0_id(action), pg_temp.c0_id(event), decode(repeat('00',32),'hex')
  FROM (VALUES (46,43),(47,44)) AS effects(action,event);
INSERT INTO transfers (id,org_id,number,dispatch_event_id,source_position_id,destination_id,lot_id,sent_quantity) VALUES
  (pg_temp.c0_id(46),pg_temp.c0_id(1),'transfer',pg_temp.c0_id(43),pg_temp.c0_id(71),pg_temp.c0_id(66),pg_temp.c0_id(62),2);
SELECT pg_temp.expect_violation($q$INSERT INTO transfer_receipts
  (id,org_id,transfer_id,event_id,position_id,lot_id,destination_id,quantity,damaged_quantity) VALUES
  (pg_temp.c0_id(46),pg_temp.c0_id(1),pg_temp.c0_id(46),pg_temp.c0_id(43),pg_temp.c0_id(72),pg_temp.c0_id(62),pg_temp.c0_id(66),1,0)$q$, '23514');
SELECT pg_temp.expect_violation($q$INSERT INTO transfer_receipts
  (id,org_id,transfer_id,event_id,position_id,lot_id,destination_id,quantity,damaged_quantity) VALUES
  (pg_temp.c0_id(47),pg_temp.c0_id(1),pg_temp.c0_id(46),pg_temp.c0_id(44),pg_temp.c0_id(71),pg_temp.c0_id(62),pg_temp.c0_id(66),1,0)$q$, '23503');
INSERT INTO transfer_receipts (id,org_id,transfer_id,event_id,position_id,lot_id,destination_id,quantity,damaged_quantity) VALUES
  (pg_temp.c0_id(47),pg_temp.c0_id(1),pg_temp.c0_id(46),pg_temp.c0_id(44),pg_temp.c0_id(72),pg_temp.c0_id(62),pg_temp.c0_id(66),1,0);
SELECT pg_temp.expect_violation($q$UPDATE transfer_receipts SET damaged_quantity=2 WHERE id=pg_temp.c0_id(47)$q$, '23514');
ROLLBACK;
