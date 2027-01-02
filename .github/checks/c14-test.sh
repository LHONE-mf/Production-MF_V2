#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

state=$(mktemp -d)
project="mf-c14-smoke-$$"
port=${C14_SMOKE_PORT:-3443}
origin="https://127.0.0.1:$port"
snapshot=
test_compose() { docker compose -f compose.test.yml --env-file "$state/test.env" "$@"; }
source_test() { test_compose -p "$project" "$@"; }
restore_test() { test_compose -p "$project-restore" "$@"; }
cleanup() {
  if [[ -n "$snapshot" ]]; then
    source_test exec -T db rm -r -- "$snapshot" || true
  fi
  restore_test down --volumes || true
  source_test down --volumes || true
  rm -rf -- "$state"
}
trap cleanup EXIT

mkdir "$state"/{tls,backups}
chmod 755 "$state/tls"
openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj '/CN=C1.4 synthetic smoke' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$state/tls/key.pem" -out "$state/tls/cert.pem" 2>/dev/null
chmod 644 "$state/tls/"{key,cert}.pem # The parent is mode 0700 and only this service mounts tls/.
cat > "$state/test.env" <<EOF
TEST_DB_OWNER_PASSWORD=$(openssl rand -hex 32)
TEST_DB_APP_PASSWORD=$(openssl rand -hex 32)
TEST_APP_SECRET=$(openssl rand -base64 48)
TEST_ORIGIN=$origin
TEST_BIND_IP=127.0.0.1
TEST_HTTPS_PORT=$port
TEST_TLS_DIR=$state/tls
TEST_BACKUP_DIR=$state/backups
EOF

source_test build app
source_test up -d --wait db
source_test run --rm -T admin migrate
source_test run --rm -T admin migrate
bootstrap_result=$(source_test run --rm -T --entrypoint node admin --input-type=module - <<'JS'
import assert from 'node:assert/strict'
import { bootstrap, connect, required } from './server/dist/db.js'
const db = connect(required('MIGRATION_DATABASE_URL'))
try {
  const result = await bootstrap(db, 'test', 'Smoke TEST', 'chief', 'Chief TEST', ['Workshop TEST'])
  assert.equal(result.login, 'chief')
  await assert.rejects(bootstrap(db, 'test', 'Other TEST', 'chief', 'Chief TEST', ['Workshop TEST']), /empty installation/)
  process.stdout.write(JSON.stringify(result))
} finally {
  await db.end()
}
JS
)
db_query() { "$1" exec -T db psql -X -U postgres -d mf_test -At -v ON_ERROR_STOP=1 -c "$2"; }
[[ "$(db_query source_test 'SELECT count(*) FROM c11_migrations')" = 45 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='018_warehouse_dispatch.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='019_warehouse_transfer_receipts.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='020_critical_start.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='021_mixing_measurements.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='022_mixing_consumption.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='023_measurement_corrections.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='024_remaining_confirmed.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='025_mixing_submitted.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='026_component_preparation.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='027_preparation_mode.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='030_production_quality.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='031_opening_inventory.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='032_opening_quality.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='033_reserve_reconciled.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='034_conflict_reviewed.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='035_accounting_adjusted.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='036_reserve_released.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='037_damage.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='038_version_ack.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='039_late_submission.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='040_submission_resolutions.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='042_mix_application.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='043_mix_errors.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='044_production_recheck.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='045_closed_density.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='041_mix_applicability.sql'")" = 1 ]]
[[ "$(db_query source_test "SELECT count(*) FROM c11_migrations WHERE filename='008_production_orders.sql'")" = 1 ]]
[[ "$(db_query source_test 'SELECT count(*) FROM route_confirmations')" = 0 ]]
[[ "$(db_query source_test 'SELECT count(*) FROM operation_issues')" = 0 ]]
[[ "$(db_query source_test 'SELECT count(*) FROM production_orders')" = 0 ]]
[[ "$(db_query source_test 'SELECT count(*) FROM workshop_rooms')" = 0 ]]
# Inspect actual rows across all organizations, including any newly migrated table.
check_empty_facts() {
  db_query "$1" "DO \$\$
    DECLARE relation regclass; populated boolean;
    BEGIN
      FOR relation IN SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace
        AND relkind IN ('r','p','m') AND relname NOT IN
          ('c11_migrations','app_installation','organizations','workshops','employees','security_audit'$2)
      LOOP
        EXECUTE format('SELECT EXISTS (SELECT FROM %s)', relation) INTO populated;
        IF populated THEN RAISE EXCEPTION 'Unexpected Test rows in %', relation; END IF;
      END LOOP;
    END \$\$;"
}
check_empty_facts source_test ""
[[ "$(db_query source_test "SELECT id FROM organizations")" = "$(jq -er .organizationId <<< "$bootstrap_result")" ]]
[[ "$(db_query source_test "SELECT code FROM workshops")" = 'Workshop TEST' ]]
[[ "$(db_query source_test "SELECT action FROM security_audit")" = chief_bootstrapped ]]
[[ "$(db_query source_test "SELECT role || ':' || must_change_password FROM employees")" = chief:true ]]
[[ "$(db_query source_test "SELECT NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)
  AND NOT has_schema_privilege(oid,'public','CREATE') AND NOT has_database_privilege(oid,'mf_test','TEMP')
  FROM pg_roles WHERE rolname='mf_test_app'")" = t ]]
docker inspect --format '{{json .HostConfig.PortBindings}}' "$(source_test ps -q db)" | jq -e 'length == 0' >/dev/null
source_test up -d --wait app

verified_curl() {
  curl --noproxy '*' --fail --silent --show-error --max-time 5 --cacert "$state/tls/cert.pem" "$@"
}
environment() { verified_curl --retry 10 --retry-all-errors --retry-delay 1 "$origin/api/v1/environment"; }
instance=$(environment | jq -er 'select(.environment == "test") | .instanceId | strings | select(length == 36)')
[[ "$(db_query source_test 'SELECT id FROM app_installation')" = "$instance" ]]
verified_curl "$origin/" | grep 'id="root"' >/dev/null
if curl --noproxy '*' --fail --silent --max-time 5 "$origin/api/v1/environment"; then
  printf '%s\n' 'TLS unexpectedly accepted an untrusted certificate' >&2
  exit 1
else
  [[ $? = 60 ]]
fi
if verified_curl --resolve "wrong-name.invalid:$port:127.0.0.1" "https://wrong-name.invalid:$port/api/v1/environment" 2>/dev/null; then
  printf '%s\n' 'TLS unexpectedly accepted a mismatched name' >&2
  exit 1
else
  [[ $? = 60 ]]
fi
printf '%s\n' 'TEST HTTPS and web, restricted role, migrations and single-chief bootstrap passed.'

check_empty_facts source_test ""
cookie_jar="$state/session.cookies"
json_request() {
  verified_curl --cookie "$cookie_jar" --cookie-jar "$cookie_jar" \
    --header "Origin: $origin" --header 'Content-Type: application/json' "$@"
}
activate_account() {
  temporary_csrf=$(json_request --data-binary @- "$origin/api/v1/auth/login" |
    jq -er 'select(.status == "password_change_required").csrfToken')
  csrf=$(jq -cn --arg password "$password" '{newPassword: $password}' |
    json_request --header "X-CSRF-Token: $temporary_csrf" --data-binary @- "$origin/api/v1/auth/password" |
    jq -er --arg role "$1" 'select(.status == "active" and .role == $role).csrfToken')
}
password=$(openssl rand -hex 24)
activate_account chief <<< "$(jq -c '{organizationId, login, password: .temporaryPassword}' <<< "$bootstrap_result")"
draft_id=$(db_query source_test 'SELECT gen_random_uuid()')
event_id=$(db_query source_test 'SELECT gen_random_uuid()')
draft_url="$origin/api/v1/production-orders/drafts/$draft_id"
draft_body='{"baseRevision":0,"spec":{"title":"Synthetic restart check","description":"SYNTHETIC V2 sheet A82-01"}}'
save_draft() {
  printf '%s' "$draft_body" | json_request --request PUT --header "X-CSRF-Token: $csrf" \
    --header "Idempotency-Key: $event_id" --data-binary @- "$draft_url" | jq -cS .
}
saved=$(save_draft)
jq -e --arg id "$draft_id" --argjson body "$draft_body" '.draftId == $id and .revision == 1 and .spec == $body.spec' <<< "$saved" >/dev/null
check_empty_facts source_test ",'sessions','production_order_drafts','server_events','event_processing','server_changes'"
source_test stop app db
source_test up -d --wait db app
environment >/dev/null
[[ "$(verified_curl --cookie "$cookie_jar" "$draft_url" | jq -cS .)" = "$saved" ]]
[[ "$(save_draft)" = "$saved" ]]
[[ "$(db_query source_test 'SELECT count(*) FROM server_events')" = 1 ]]
[[ "$(db_query source_test 'SELECT count(*) FROM server_changes')" = 1 ]]
source_test logs --no-color app db > "$state/service.log"
{ printf '%s\n' "$password" "$csrf" "$temporary_csrf"; jq -r .temporaryPassword <<< "$bootstrap_result";
  awk '$6 == "mf_session" {print $7}' "$cookie_jar";
  sed -nE 's/^(TEST_DB_OWNER_PASSWORD|TEST_DB_APP_PASSWORD|TEST_APP_SECRET)=//p' "$state/test.env";
} > "$state/patterns"
if grep -qFf "$state/patterns" "$state/service.log"; then
  printf '%s\n' 'Unexpected synthetic credential in service logs' >&2
  exit 1
else
  [[ $? = 1 ]]
fi
printf '%s\n' 'TEST login, password change, persisted draft, idempotent replay and log redaction passed.'

source_test stop app
snapshot=$(source_test exec -T -e PGUSER=postgres -e PGDATABASE=mf_test db bash /usr/local/bin/mf-test-backup create /test-backups)
source_test exec -T db bash /usr/local/bin/mf-test-backup verify "$snapshot"
epoch=$(db_query source_test 'SELECT sync_epoch FROM app_installation')
restore_test up -d --wait db
restore_test exec -T db pg_restore --exit-on-error --single-transaction -U postgres -d mf_test "$snapshot/database.dump"
restore_test run --rm -T admin migrate
[[ "$(db_query restore_test 'SELECT sync_epoch FROM app_installation')" = "$epoch" ]]
restored_epoch=$(db_query restore_test "WITH updated AS (UPDATE app_installation SET sync_epoch=gen_random_uuid()
  WHERE environment='test' RETURNING sync_epoch) SELECT sync_epoch FROM updated")
[[ -n "$restored_epoch" && "$restored_epoch" != "$epoch" ]]
[[ "$(db_query restore_test "SELECT role || ':' || must_change_password FROM employees")" = chief:false ]]
restore_test up -d --wait app
[[ "$(environment | jq -er 'select(.environment == "test") | .instanceId')" = "$instance" ]]
[[ "$(verified_curl --cookie "$cookie_jar" "$draft_url" | jq -cS .)" = "$saved" ]]
[[ "$(save_draft)" = "$saved" ]]
[[ "$(db_query restore_test 'SELECT count(*) FROM server_events')" = 1 ]]
[[ "$(db_query restore_test 'SELECT count(*) FROM server_changes')" = 1 ]]
printf '%s\n' 'TEST backup and fresh-volume restore passed. Installation ID preserved and cursor epoch changed.'

# A8.2 control only. A source reference in a private draft grants no review or stock.
expect_error() {
  local status=$1 code=$2
  shift 2
  local actual
  actual=$(curl --noproxy '*' --silent --show-error --max-time 5 --cacert "$state/tls/cert.pem" \
    --cookie "$cookie_jar" --header "Origin: $origin" --output "$state/error.json" --write-out '%{http_code}' "$@" "$draft_url")
  [[ "$actual" = "$status" ]]
  jq -e --arg code "$code" '.code == $code' "$state/error.json" >/dev/null
}
stale_id=$(db_query restore_test 'SELECT gen_random_uuid()')
expect_error 409 version_stale --request PUT --header 'Content-Type: application/json' \
  --header "X-CSRF-Token: $csrf" --header "Idempotency-Key: $stale_id" \
  --data "$(jq -c '.spec.description = "SYNTHETIC V2 stale"' <<< "$draft_body")"
conflict=$(jq -er '.conflictId | strings' "$state/error.json")
[[ "$conflict" = "$stale_id" ]]
[[ "$(save_draft)" = "$saved" ]]
[[ "$(verified_curl --cookie "$cookie_jar" "$draft_url" | jq -cS .)" = "$saved" ]]

temporary=$(openssl rand -hex 24)
employee_key=$(db_query restore_test 'SELECT gen_random_uuid()')
technologist=$(jq -cn --arg password "$temporary" \
  '{login:"tech",name:"Tech TEST",role:"technologist",temporaryPassword:$password,workshopIds:[]}' |
  json_request --header "X-CSRF-Token: $csrf" --header "Idempotency-Key: $employee_key" \
    --data-binary @- "$origin/api/v1/employees" | jq -er 'select(.role == "technologist").employeeId')
cookie_jar="$state/tech.cookies"
password=$(openssl rand -hex 24)
activate_account technologist <<< "$(jq -c --arg password "$temporary" '{organizationId, login:"tech", password:$password}' <<< "$bootstrap_result")"
expect_error 403 permission_denied

check_empty_facts restore_test ",'sessions','command_idempotency','production_order_drafts','server_events','event_processing','server_changes'"
chief=$(db_query restore_test "SELECT id FROM employees WHERE role='chief'")
[[ "$(db_query restore_test "SELECT count(*) FROM server_events")" = 2 ]]
[[ "$(db_query restore_test "SELECT count(*) FROM server_changes")" = 1 ]]
[[ "$(db_query restore_test "SELECT id FROM production_order_drafts")" = "$draft_id" ]]
[[ "$(db_query restore_test "SELECT count(*) FROM server_events e JOIN event_processing p USING(event_id)
  JOIN production_order_drafts d ON (d.org_id,d.id,d.owner_id)=(e.org_id,e.draft_id,e.author_id)
  JOIN server_changes c ON (c.org_id,c.draft_id,c.owner_id,c.draft_revision)=(d.org_id,d.id,d.owner_id,d.revision)
  WHERE d.owner_id='$chief' AND d.event_id='$event_id' AND d.revision=1 AND c.data->'spec'=d.spec
    AND d.spec->>'description'='SYNTHETIC V2 sheet A82-01'
    AND e.original::jsonb->>'eventId'=e.event_id::text AND e.original::jsonb->>'authorId'='$chief' AND e.original::jsonb->'payload'->>'draftId'='$draft_id'
    AND ((e.event_id=d.event_id AND p.status='applied' AND e.original::jsonb->'payload'->'spec'=d.spec)
      OR (e.event_id='$stale_id' AND p.status='conflict' AND p.reason_code='version_stale'
        AND p.conflict_id='$conflict' AND e.original::jsonb->'payload'->'spec'->>'description'='SYNTHETIC V2 stale'))")" = 2 ]]
echo "A8.2 TEST instance=$instance draft=$draft_id chief=$chief applied=$event_id stale=$stale_id conflict=$conflict denied=$technologist"
