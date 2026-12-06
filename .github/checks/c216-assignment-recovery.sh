#!/usr/bin/env bash
# Run only from the repository root against a disposable, loopback PostgreSQL container.
set -euo pipefail
umask 077

container=${1:?Specify the disposable PostgreSQL container}
[[ ${APP_ENV:?} == test ]]
db_port=$(docker port "$container" 5432/tcp)
[[ $db_port =~ ^127\.0\.0\.1:[0-9]+$ ]]
for url in "${DATABASE_URL:?}" "${MIGRATION_DATABASE_URL:?}"; do
  [[ "${url%/*}" == *"@$db_port" && "${url##*/}" =~ ^[a-zA-Z0-9_]+$ ]]
done
runtime_url=${DATABASE_URL%/*}
owner_url=${MIGRATION_DATABASE_URL%/*}
export HOST=127.0.0.1 PORT=${PORT:-3454} WEB_ORIGIN="https://127.0.0.1:${PORT:-3454}"
export APP_SECRET=$(openssl rand -base64 32)
previous_sha=9a4cdb785e28410e843715ce78dd58df77d298d3
current_sha=2529ba867f2f524c790c7295db173e2e7aed5716
recovery_source=cf5d73de6df2c14003e1ac34a73d5d1da2d1275b7e224a151efc4574ff676917
state=$(mktemp -d)
server_pid=

stop_server() {
  if [[ -n $server_pid ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid"
    server_pid=
  fi
}
trap 'stop_server; rm -rf "$state"' EXIT

archive_server() {
  local name=$1 sha=$2
  mkdir "$state/$name"
  git archive "$sha" server | tar -x -C "$state/$name"
  ln -s "$PWD/node_modules" "$state/$name/node_modules"
  ln -s "$PWD/web" "$state/$name/web"
}

start_server() {
  node "$state/$1/server/dist/main.js" >"$state/server.log" 2>&1 &
  server_pid=$!
  if ! curl --noproxy '*' -fsS --retry 8 --retry-connrefused --retry-delay 1 --max-time 3 \
    --cacert "$TLS_CERT_FILE" "$WEB_ORIGIN/api/v1/environment" |
    jq -er 'select(.environment == "test").instanceId' >"$state/instance"; then
    cat "$state/server.log" >&2
    return 1
  fi
}

select_db() {
  export DATABASE_URL="$runtime_url/$1"
  export MIGRATION_DATABASE_URL="$owner_url/$1"
}

query() {
  local db=$1
  shift
  docker exec -i "$container" psql -XqAt -U postgres -v ON_ERROR_STOP=1 -d "$db" "$@"
}

# Include original bytes in the digest, and omit the new default revision only for the 012 comparison.
fingerprint() {
  query "$1" -v initial_only="${2:-false}" <<'SQL'
SELECT encode(sha256(convert_to(jsonb_build_object(
  'assignments', (SELECT jsonb_agg(to_jsonb(a) - 'revision' ORDER BY operation_id, at) FROM operation_assignments a
    WHERE NOT :initial_only OR COALESCE(to_jsonb(a)->>'revision','1')='1'),
  'originals', (SELECT jsonb_agg(to_jsonb(e) ORDER BY event_id) FROM server_events e),
  'receipts', (SELECT jsonb_agg(to_jsonb(c) ORDER BY org_id,actor_scope,operation,request_id) FROM command_idempotency c
    WHERE NOT :initial_only OR operation <> 'operation_reassign'),
  'audit', (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM security_audit s
    WHERE NOT :initial_only OR action <> 'operation_reassigned'),
  'snapshots', (SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM production_order_versions v),
  'issues', (SELECT jsonb_agg(to_jsonb(i) ORDER BY operation_id) FROM operation_issues i),
  'stock', (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM stock_movements s)
)::text, 'UTF8')), 'hex');
SQL
}

assignment_revisions() {
  query "$1" <<'SQL'
SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(a) ORDER BY operation_id,revision)::text,'UTF8')),'hex')
FROM operation_assignments a;
SELECT (SELECT count(*) FROM operation_assignments),
       (SELECT count(*) FROM current_operation_assignments),
       (SELECT count(*) FROM command_idempotency WHERE operation='operation_reassign'),
       (SELECT count(*) FROM security_audit WHERE action='operation_reassigned');
SQL
}

restore_copy() {
  docker exec "$container" createdb -U postgres "$1"
  docker exec -i "$container" pg_restore --exit-on-error -U postgres -d "$1" <"$state/$2.dump"
}

git diff --quiet "$previous_sha" "$current_sha" -- web package-lock.json
git diff --quiet "$current_sha" -- web package-lock.json
npm run build --workspace web
archive_server previous "$previous_sha"
archive_server current "$current_sha"
archive_server recovery "$current_sha"
source_file="$state/recovery/server/src/orders/operation-assignments.ts"
# On the pinned source, PATCH is the final route registration. Verify the exact resulting source.
sed '/^  api.patch<{ Params: Params; Body: { employeeId: string; baseRevision: number } }>(path, {$/,$d' "$source_file" >"$state/recovery.ts"
printf '}\n' >>"$state/recovery.ts"
printf '%s  %s\n' "$recovery_source" "$state/recovery.ts" | sha256sum --check --status
mv "$state/recovery.ts" "$source_file"
for name in previous current recovery; do
  node_modules/.bin/tsc -p "$state/$name/server/tsconfig.json"
done
printf 'Recovery source %s + %s\n' "$current_sha" "$recovery_source"
sha256sum "$state/recovery/server/dist/orders/operation-assignments.js"

export TLS_KEY_FILE="$state/key.pem" TLS_CERT_FILE="$state/cert.pem"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$TLS_KEY_FILE" -out "$TLS_CERT_FILE" 2>"$state/tls.log"
source_db="mf_013_source_$$"
before_db="mf_013_before_$$"
after_db="mf_013_after_$$"
docker exec "$container" createdb -U postgres "$source_db"
select_db "$source_db"
node "$state/previous/server/dist/admin.js" migrate
# This shared fixture only seeds SQL. Its emulator-shaped origin is not used by the HTTPS runner.
for fixture in fixture foreign; do
  WEB_ORIGIN="https://10.0.2.2:$PORT" node .github/checks/c216-android-queue-fixture.mjs >"$state/$fixture.json"
done
rest() { node .github/checks/c216-assignment-recovery.mjs "$1" "$state"; }
start_server previous
cp "$state/instance" "$state/expected.instance"
rest initial
stop_server
before=$(fingerprint "$source_db")
docker exec "$container" pg_dump -U postgres -Fc "$source_db" >"$state/before.dump"

node "$state/current/server/dist/admin.js" migrate
[[ $(fingerprint "$source_db") == "$before" ]]
if node "$state/previous/server/dist/admin.js" migrate >"$state/previous-refusal.log" 2>&1; then
  printf '%s\n' '012 unexpectedly accepted the 013 database' >&2
  exit 1
fi
grep -Fxq 'Database has a migration unknown to this build' "$state/previous-refusal.log"
[[ $(fingerprint "$source_db") == "$before" ]]
restore_copy "$before_db" before
select_db "$before_db"
node "$state/previous/server/dist/admin.js" migrate
start_server previous
cmp "$state/expected.instance" "$state/instance"
rest before
stop_server
[[ $(fingerprint "$before_db") == "$before" ]]

select_db "$source_db"
start_server current
rest accept
stop_server
accepted=$(fingerprint "$source_db")
history=$(assignment_revisions "$source_db")
[[ "$accepted" != "$before" && "${history##*$'\n'}" == '2|1|1|1' ]]
[[ $(fingerprint "$source_db" true) == "$before" ]]
docker exec "$container" pg_dump -U postgres -Fc "$source_db" >"$state/after.dump"

restore_copy "$after_db" after
select_db "$after_db"
node "$state/recovery/server/dist/admin.js" migrate
if APP_ENV=production timeout 8s node "$state/recovery/server/dist/main.js" >"$state/wrong-environment.log" 2>&1; then
  printf '%s\n' 'The synthetic database unexpectedly opened in production mode' >&2
  exit 1
fi
grep -Fxq 'Database belongs to a different environment or needs migration' "$state/wrong-environment.log"
start_server recovery
cmp "$state/expected.instance" "$state/instance"
rest recovery
stop_server
[[ $(fingerprint "$after_db") == "$accepted" && $(assignment_revisions "$after_db") == "$history" ]]

node "$state/current/server/dist/admin.js" migrate
start_server current
cmp "$state/expected.instance" "$state/instance"
rest resume
stop_server
[[ $(fingerprint "$after_db") == "$accepted" && $(assignment_revisions "$after_db") == "$history" ]]
printf 'Recovered history / projection / replacement receipts / replacement audit: %s\n' "$history"
printf 'Recovered facts digest: %s\n' "$accepted"
