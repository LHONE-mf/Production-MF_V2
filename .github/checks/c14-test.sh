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
source_test run --rm -T --entrypoint node admin --input-type=module - <<'JS'
import assert from 'node:assert/strict'
import { bootstrap, connect, required } from './server/dist/db.js'
const db = connect(required('MIGRATION_DATABASE_URL'))
try {
  const result = await bootstrap(db, 'test', 'Smoke TEST', 'chief', 'Chief TEST', ['Workshop TEST'])
  assert.equal(result.login, 'chief')
  await assert.rejects(bootstrap(db, 'test', 'Other TEST', 'chief', 'Chief TEST', ['Workshop TEST']), /empty installation/)
} finally {
  await db.end()
}
JS
db_query() { "$1" exec -T db psql -X -U postgres -d mf_test -At -v ON_ERROR_STOP=1 -c "$2"; }
[[ "$(db_query source_test 'SELECT count(*) FROM c11_migrations')" = 3 ]]
[[ "$(db_query source_test "SELECT role || ':' || must_change_password FROM employees")" = chief:true ]]
[[ "$(db_query source_test "SELECT NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)
  AND NOT has_schema_privilege(oid,'public','CREATE') AND NOT has_database_privilege(oid,'mf_test','TEMP')
  FROM pg_roles WHERE rolname='mf_test_app'")" = t ]]
docker inspect --format '{{json .HostConfig.PortBindings}}' "$(source_test ps -q db)" | jq -e 'length == 0' >/dev/null
source_test up -d --wait app

verified_curl() {
  curl --noproxy '*' --fail --silent --show-error --max-time 5 --cacert "$state/tls/cert.pem" "$@"
}
environment() { verified_curl --retry 10 --retry-connrefused --retry-delay 1 "$origin/api/v1/environment"; }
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
[[ "$(db_query restore_test "SELECT role || ':' || must_change_password FROM employees")" = chief:true ]]
restore_test up -d --wait app
[[ "$(environment | jq -er 'select(.environment == "test") | .instanceId')" = "$instance" ]]
printf '%s\n' 'TEST backup and fresh-volume restore passed. Installation ID preserved and cursor epoch changed.'
