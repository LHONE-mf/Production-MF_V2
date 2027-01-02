#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

state=$(mktemp -d)
database="mf-android-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
debug_config=android/app/src/debug/res/xml/network_security_config.xml
debug_ca=android/app/src/debug/res/raw/mf_c14_test_ca.pem
fixture=android/app/src/androidTest/assets/mf-c14-server.json
cp "$debug_config" "$state/network_security_config.xml"
server_pid=
proxy_pid=
probe_pid=
room_pid=
cleanup() {
  if [[ -n $room_pid ]]; then kill "$room_pid" 2>/dev/null || true; fi
  if [[ -n $probe_pid ]]; then kill "$probe_pid" 2>/dev/null || true; fi
  if [[ -n $proxy_pid ]]; then kill "$proxy_pid" 2>/dev/null || true; fi
  if [[ -n $server_pid ]]; then kill "$server_pid" 2>/dev/null || true; fi
  docker stop "$database" >/dev/null 2>&1 || true
  cp "$state/network_security_config.xml" "$debug_config"
  rm -f "$debug_ca" "$fixture"
}
trap cleanup EXIT

# Fresh anonymous volume and credentials per disposable cluster. Only loopback is published.
start_database() {
  local owner_password app_password endpoint
  owner_password=$(openssl rand -hex 24)
  app_password=$(openssl rand -hex 24)
  docker run --rm -d --name "$database" --mount type=volume,target=/var/lib/postgresql/data \
    -p 127.0.0.1::5432 -e "POSTGRES_PASSWORD=$owner_password" -e POSTGRES_DB=mf_android postgres:15 >/dev/null
  for attempt in {1..30}; do
    if docker exec "$database" pg_isready -h 127.0.0.1 -U postgres -d mf_android >/dev/null; then break; fi
    sleep 1
  done
  printf "CREATE ROLE mf_android_app LOGIN PASSWORD '%s'\n" "$app_password" |
    docker exec -i "$database" psql -X -U postgres -d mf_android -v ON_ERROR_STOP=1 >/dev/null
  endpoint=$(docker port "$database" 5432/tcp)
  [[ $endpoint =~ ^127[.]0[.]0[.]1:[0-9]+$ ]]
  export DATABASE_URL="postgres://mf_android_app:$app_password@$endpoint/mf_android"
  export MIGRATION_DATABASE_URL="postgres://postgres:$owner_password@$endpoint/mf_android"
}
export APP_ENV=test APP_DB_ROLE=mf_android_app HOST=127.0.0.1 PORT=3443
start_database
export APP_SECRET=$(openssl rand -base64 48)
export WEB_ORIGIN="https://10.0.2.2:$PORT"
export TLS_CERT_FILE="$state/server.pem" TLS_KEY_FILE="$state/server.key"
mkdir -p "$(dirname "$debug_ca")" "$(dirname "$fixture")"
openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj '/CN=Android emulator Test CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$state/ca.key" -out "$debug_ca" 2>/dev/null
openssl req -new -newkey rsa:2048 -noenc -subj '/CN=Android emulator Test' \
  -keyout "$TLS_KEY_FILE" -out "$state/server.csr" 2>/dev/null
printf '%s\n' 'subjectAltName=IP:10.0.2.2' 'extendedKeyUsage=serverAuth' > "$state/server.ext"
openssl x509 -req -in "$state/server.csr" -CA "$debug_ca" -CAkey "$state/ca.key" -CAcreateserial \
  -CAserial "$state/ca.srl" -days 1 -extfile "$state/server.ext" -out "$TLS_CERT_FILE" 2>/dev/null
# Trust the ephemeral CA only in the emulator run, after building the unchanged artifact.
sed -i '/<certificates src="user"/a\        <certificates src="@raw/mf_c14_test_ca" />' "$debug_config"
npm ci --no-audit --no-fund
npm run build
bootstrap_android() {
node server/dist/admin.js migrate
node --input-type=module - <<'JS' > "$1"
import { randomUUID } from 'node:crypto'
import { bootstrap, connect, required } from './server/dist/db.js'
const db = connect(required('MIGRATION_DATABASE_URL'))
try {
  const result = await bootstrap(db, 'test', 'Android CI', 'chief', 'Android CI Chief', ['Test'])
  const workshopId = (await db.query('SELECT id FROM workshops')).rows[0].id
  process.stdout.write(JSON.stringify({ ...result, workshopId, chiefPassword: randomUUID(), qaPassword: randomUUID(), warehousePassword: randomUUID(), origin: required('WEB_ORIGIN') }))
} finally {
  await db.end()
}
JS
}
start_server() {
  node server/dist/main.js >> "$state/server.log" 2>&1 &
  server_pid=$!
  curl --noproxy '*' --fail --silent --show-error --retry 10 --retry-connrefused --retry-delay 1 \
    --cacert "$debug_ca" --connect-to "10.0.2.2:$PORT:127.0.0.1:$PORT" "$WEB_ORIGIN/api/v1/environment" |
    jq -e '.environment == "test"' >/dev/null
}
queue_database() {
  docker exec "$database" psql -XAt -U postgres -d "$queue_db" -v ON_ERROR_STOP=1 -c "$1"
}

run_recovery() {
  bash .github/checks/c216-android-room-rollback.sh "$database" "$state" "$debug_ca"

  # Rollback finished with a clean emulator. Run T13 against the current build in a fresh database.
  queue_db=mf_android_pull
  docker exec "$database" createdb -U postgres "$queue_db"
  export DATABASE_URL="${DATABASE_URL%/*}/$queue_db"
  export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL%/*}/$queue_db"
  bootstrap_android "$state/pull.json"
  start_server
  MF_T13=1 node .github/checks/c216-android-queue-proxy.mjs "$debug_ca" 3444 &
  proxy_pid=$!
  curl --noproxy '*' --fail --silent --show-error --retry 10 --retry-connrefused --retry-delay 1 \
    --cacert "$debug_ca" --connect-to '10.0.2.2:3444:127.0.0.1:3444' 'https://10.0.2.2:3444/api/v1/environment' |
    jq -e '.environment == "test"' >/dev/null
  adb shell am instrument -w -e class 'ru.productionmf.v2.ServerFlowTest#interruptedRegularPull' \
    -e mfPullFixture "$(base64 -w 0 "$state/pull.json")" ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner |
    tr -d '\r' | tee "$state/pull.txt"
  grep -Fxq 'OK (1 test)' "$state/pull.txt"
  expected=$(adb shell run-as ru.productionmf.v2 cat files/t13-originals | tr -d '\r')
  actual=$(queue_database "SELECT event_id,author_id,encode(sha256(convert_to(original,'UTF8')),'hex')
    FROM server_events ORDER BY event_id")
  [[ -n "$expected" && "$actual" == "$expected" ]]
  [[ $(queue_database "SELECT (SELECT count(*) FROM server_events),
    (SELECT count(*) FROM event_processing WHERE status='applied'),
    (SELECT count(*) FROM server_changes), (SELECT count(DISTINCT draft_id) FROM server_changes),
    (SELECT sequence FROM device_sync_state WHERE stream='regular')") == '2|2|2|2|2' ]]
  echo 'T13: truncated regular, no ACK, retry 2 drafts, one ACK 204, SQL sequence 2, replay preserved authors and SHA-256'

  # Keep the two confirmed drafts, credentials and proxy from the pull test. No refresh
  # can race the SQL checkpoint: the instrumentation process has exited.
  ack_phase() {
    local phase=$1 events=$2 sequence=$3
    adb shell am instrument -w -e class 'ru.productionmf.v2.ServerFlowTest#regularAckRecovery' \
      -e mfAckPhase "$phase" ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner |
      tr -d '\r' | tee "$state/ack-$phase.txt"
    grep -Fxq 'OK (1 test)' "$state/ack-$phase.txt"
    expected=$(adb shell run-as ru.productionmf.v2 cat files/t13-originals | tr -d '\r' | LC_ALL=C sort)
    actual=$(queue_database "SELECT event_id,author_id,encode(sha256(convert_to(original,'UTF8')),'hex')
      FROM server_events ORDER BY event_id")
    [[ -n "$expected" && "$actual" == "$expected" ]]
    [[ $(queue_database "SELECT
      (SELECT sequence FROM device_sync_state WHERE stream='regular'),
      (SELECT max(sequence) FROM server_changes), (SELECT count(*) FROM server_changes),
      (SELECT count(*) FROM server_events), (SELECT count(*) FROM event_processing WHERE status='applied'),
      (SELECT count(*) FROM security_audit WHERE action='draft_event_applied'),
      (SELECT count(DISTINCT detail->>'eventId') FROM security_audit WHERE action='draft_event_applied'),
      (SELECT count(*) FROM event_variants), (SELECT count(*) FROM stock_movements),
      (SELECT count(*) FROM stock_positions), (SELECT count(*) FROM reservations)") == \
      "$sequence|$events|$events|$events|$events|$events|$events|0|0|0|0" ]]
    [[ $(queue_database "SELECT (SELECT count(*) FROM draft_devices), count(*)
      FROM server_events e JOIN draft_devices d
        ON (d.org_id,d.owner_id,d.device_id,d.draft_id)=(e.org_id,e.author_id,e.device_id,e.draft_id)
      JOIN device_sync_state s ON (s.org_id,s.owner_id,s.device_id)=(d.org_id,d.owner_id,d.device_id)
      WHERE s.stream='regular'") == "2|$events" ]]
    echo "T13 ACK $phase: Room and originals verified, SQL applied=$events regular=$sequence, private device links=2, no stock effects"
  }
  ack_phase request 3 2
  ack_phase retry 3 3
  ack_phase response 4 4
  ack_phase retry 4 4
  ack_phase next 5 5
  check_retention
  adb shell pm clear ru.productionmf.v2 | grep -Fxq Success
}

loss_phase() {
  local phase=$1 package=$2
  adb shell am instrument -w -e class 'ru.productionmf.v2.ServerFlowTest#lostDeviceRecovery' \
    -e lossPhase "$phase" -e lossFixture "$(base64 -w 0 "$state/loss.json")" \
    "$package.test/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r' | tee "$state/loss-$phase.txt"
  grep -Fxq 'OK (1 test)' "$state/loss-$phase.txt"
}

check_replacement() {
  local saved=$1 missing=$2 digest=$3 author=$4 device=$5
  local package=ru.productionmf.v2.replacement build="$state/android" old_uid new_uid
  loss_phase revoke ru.productionmf.v2
  # Different package and UID on the same API 35 emulator. Copy only tracked sources and the temporary trust config.
  git archive HEAD android | tar -x -C "$state"
  mkdir -p "$build/app/src/debug/res/raw"
  cp "$debug_ca" "$build/app/src/debug/res/raw/"
  cp "$debug_config" "$build/app/src/debug/res/xml/"
  sed -i "s/applicationId = \"ru.productionmf.v2\"/applicationId = \"$package\"/" "$build/app/build.gradle.kts"
  (cd "$build" && ./gradlew --no-daemon :app:assembleDebug :app:assembleDebugAndroidTest)
  adb install "$build/app/build/outputs/apk/debug/app-debug.apk"
  adb install "$build/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk"
  old_uid=$(adb shell run-as ru.productionmf.v2 id -u)
  new_uid=$(adb shell run-as "$package" id -u)
  [[ $old_uid =~ ^[0-9]+$ && $new_uid =~ ^[0-9]+$ && $old_uid != "$new_uid" ]]
  loss_phase replace "$package"
  [[ $(queue_database "SELECT e.event_id,e.author_id,e.device_id,encode(sha256(convert_to(e.original,'UTF8')),'hex'),
      p.status,p.reason_code FROM server_events e JOIN event_processing p USING(event_id)
      WHERE e.event_id IN ('$saved','$missing')") == "$saved|$author|$device|$digest|conflict|device_not_approved" ]]
  [[ $(queue_database "SELECT
      (SELECT count(*) FROM private_device_backups WHERE owner_id='$author'),
      (SELECT count(*) FROM event_variants),
      count(*) FILTER (WHERE action='inventory_inbound_received'),
      count(*) FILTER (WHERE action='inventory_inbound_conflict'),
      count(*) FILTER (WHERE action='inventory_inbound_applied')
      FROM security_audit WHERE detail->>'eventId'='$saved'") == '1|0|1|1|0' ]]
  [[ $(queue_database "SELECT count(*) FROM security_audit r
      JOIN employees c ON c.id=r.actor_id AND c.org_id=r.org_id AND c.role='chief'
      JOIN devices d ON d.id=r.device_id AND d.org_id=r.org_id AND d.status='revoked'
      JOIN security_audit a ON a.org_id=r.org_id AND a.actor_id=r.actor_id AND a.action='device_approved' AND a.at>r.at
      JOIN devices n ON n.id=a.device_id AND n.org_id=a.org_id AND n.status='approved' AND n.public_key<>d.public_key
      WHERE r.device_id='$device' AND r.action='device_revoked'
        AND r.reason='T16 permanent loss, possible unsynced data, reconciliation open'") == 1 ]]
  echo "T16: distinct Android UID and key, original $saved conflict, local-only $missing absent, revocation reason retained"
}

check_retention() {
  # Same approved device, separate instrumentation processes. Capture accounting after the fixture receipt.
  local workshop ledger snapshot identity case_id author device file verified
  local saved missing digest owner source loss
  workshop=$(jq -er .workshopId "$state/pull.json")
  retention_phase() {
    adb shell am instrument -w -e class 'ru.productionmf.v2.ServerFlowTest#retainedOriginal' \
      -e warehousePassword "$(jq -er .warehousePassword "$state/pull.json")" -e retentionPhase "$1" -e workshop "$workshop" ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner |
      tr -d '\r' | tee "$state/retention-$1.txt"
    grep -Fxq 'OK (1 test)' "$state/retention-$1.txt"
  }
  retention_ledger() {
    local table filter
    for table in server_events event_processing stock_movements stock_positions reservations incoming_quality_cases quality_holds quality_reports; do
      filter=
      if [[ -n ${1:-} && ( $table == server_events || $table == event_processing ) ]]; then
        filter="WHERE event_id<>'$1'"
      fi
      printf "SELECT '%s', count(*), encode(sha256(convert_to(coalesce(string_agg(row_data,'' ORDER BY row_data),''),'UTF8')),'hex') FROM (SELECT to_jsonb(t)::text row_data FROM %s t %s) s;\n" "$table" "$table" "$filter"
    done | docker exec -i "$database" psql -XAt -U postgres -d "$queue_db" -v ON_ERROR_STOP=1
  }
  retention_phase stage
  ledger=$(retention_ledger)
  [[ -n "$ledger" && $(queue_database "SELECT count(*) FROM file_attachments") == 0 ]]
  identity=$(adb shell run-as ru.productionmf.v2 cat files/retention | tr -d '\r')
  [[ $identity =~ ^[0-9a-f-]{36}(\|[0-9a-f-]{36}){3}$ ]]
  IFS='|' read -r case_id author device file <<< "$identity"
  retention_state() {
    queue_database "SELECT f.verified_at, f.sha256, (SELECT count(*) FROM file_chunks WHERE file_id=f.id),
      (SELECT count(*) FROM security_audit WHERE action='incoming_file_verified'),
      (SELECT count(*) FROM security_audit WHERE action='incoming_file_verified' AND actor_id=f.author_id
        AND device_id='$device' AND detail->>'caseId'=f.case_id::text AND detail->>'fileId'=f.id::text)
      FROM file_attachments f WHERE f.id='$file' AND f.case_id='$case_id' AND f.author_id='$author'
        AND f.source='supplier' AND (SELECT count(*) FROM file_attachments)=1"
  }
  retention_phase partial
  [[ $(retention_state) =~ ^\|[0-9a-f]{64}\|1\|0\|0$ && $(retention_ledger) == "$ledger" ]]
  retention_phase lost
  verified=$(retention_state)
  [[ $verified =~ ^[^\|]+\|[0-9a-f]{64}\|2\|1\|1$ && $(retention_ledger) == "$ledger" ]]
  retention_phase confirm
  [[ $(retention_state) == "$verified" && $(retention_ledger) == "$ledger" ]]
  echo "T13 retention before backup: case=$case_id author=$author device=$device file=$file verified|sha256|parts|audits|matched=$verified"

  cp "$state/pull.json" "$state/loss.json"
  loss_phase stage ru.productionmf.v2
  loss=$(adb shell run-as ru.productionmf.v2 cat files/loss | tr -d '\r')
  [[ $loss =~ ^[0-9a-f-]{36}\|[0-9a-f-]{36}\|[0-9a-f]{64}(\|[0-9a-f-]{36}){2}$ ]]
  IFS='|' read -r saved missing digest owner source <<< "$loss"
  [[ $author == "$owner" && $source == "$device" && $saved != "$missing" ]]
  jq --arg saved "$saved" --arg missing "$missing" --arg digest "$digest" --arg author "$author" --arg source "$source" \
    '. + {$saved,$missing,$digest,$author,$source}' "$state/pull.json" > "$state/loss.json"
  [[ $(queue_database "SELECT id,status FROM private_device_backups WHERE owner_id='$author' AND source_device_id='$device'") == "$saved|verified" ]]
  [[ $(retention_ledger) == "$ledger" ]]

  kill "$server_pid"
  wait "$server_pid" || true
  server_pid=
  snapshot=$(docker exec -i -e PGUSER=postgres -e PGDATABASE="$queue_db" "$database" \
    bash -s -- create /tmp < scripts/c13-server-backup.sh)
  docker exec -i "$database" bash -s -- verify "$snapshot" < scripts/c13-server-backup.sh
  queue_db=mf_android_retention
  docker exec "$database" createdb -U postgres "$queue_db"
  docker exec "$database" pg_restore --exit-on-error --single-transaction -U postgres -d "$queue_db" "$snapshot/database.dump"
  export DATABASE_URL="${DATABASE_URL%/*}/$queue_db"
  start_server
  retention_phase restored
  [[ $(retention_state) == "$verified" && $(retention_ledger) == "$ledger" ]]
  echo "T13 retention: both local frames and authenticated GETs match after Test restore, ledger unchanged, no second disk proof"
  check_replacement "$saved" "$missing" "$digest" "$author" "$device"
  [[ $(retention_state) == "$verified" && $(retention_ledger "$saved") == "$ledger" ]]
}

readonly ci_phase=${1:-all}
adb shell svc wifi enable
case "$ci_phase" in
  android-recovery)
    (cd android && ./gradlew --no-daemon :app:assembleDebug :app:assembleDebugAndroidTest)
    run_recovery
    exit 0
    ;;
  android|android-route|all) ;;
  *) exit 2 ;;
esac
bootstrap_android "$fixture"
start_server
connected_status=0
# The upload/restore checks need the original inbound from ServerFlowTest on their own cluster.
runner=(-Pandroid.testInstrumentationRunnerArguments.mfOriginalProof=required)
if [[ $ci_phase != android-route ]]; then
  if [[ $ci_phase == android ]]; then
    for suite in OfflinePermitTest ReserveInputTest WifiPolicyTest; do
      report="android/app/build/test-results/testDebugUnitTest/TEST-ru.productionmf.v2.$suite.xml"
      grep '<testcase ' "$report"
      for count in skipped failures errors; do grep -q "$count=\"0\"" "$report"; done
    done
  fi
  # Same emulator host, independent self-signed certificate absent from the debug trust store.
  openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj '/CN=SYNTHETIC' \
    -addext 'subjectAltName=IP:10.0.2.2' -keyout "$state/probe.key" -out "$state/probe.pem" 2>/dev/null
  node --input-type=module - "$state" <<'JS' > "$state/probe.log" &
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
const read = ext => readFileSync(process.argv[2] + '/probe.' + ext)
const probe = createServer({ key: read('key'), cert: read('pem') }, (_, response) => {
  console.log('HTTP')
  response.end('{}')
})
probe.on('connection', () => console.log('TCP'))
probe.on('secureConnection', () => console.log('TLS accepted'))
probe.on('tlsClientError', () => console.log('TLS rejected'))
probe.listen(0, '127.0.0.1', () => console.log(probe.address().port))
JS
  probe_pid=$!
  for attempt in {1..50}; do [[ -s $state/probe.log ]] && break; sleep 0.1; done
  probe_port=$(head -1 "$state/probe.log")
  [[ $probe_port =~ ^[0-9]+$ ]]
  runner+=("-Pandroid.testInstrumentationRunnerArguments.mfUntrustedPort=$probe_port")
else
  runner=(-Pandroid.testInstrumentationRunnerArguments.class=ru.productionmf.v2.ServerFlowTest#enrollSignInAndRecoverOfflineDraftOnTestServer)
fi
(cd android && ./gradlew --no-daemon :app:connectedDebugAndroidTest "${runner[@]}") || connected_status=$?
# Only the fixed-format diagnostics from the synthetic inbound test, including on failure.
adb logcat -d -v raw -s MFInboundTrace:I | sed -n '/^inbound /p'
if [[ -n $probe_pid ]]; then
  kill -0 "$probe_pid"
  cat "$state/probe.log"
  [[ $(tail -n +2 "$state/probe.log") == $'TCP\nTLS rejected' ]]
  echo 'T10 Wi-Fi off/on: one TCP connection, rejected TLS, HTTP requests=0'
fi
# This isolated database has only one inbound before the queue fixture is installed.
inbound_counts=$(docker exec "$database" psql -XAt -U postgres -d mf_android -v ON_ERROR_STOP=1 -c "
  SELECT (SELECT count(*) FROM server_events WHERE kind='inventory_inbound'),
         (SELECT count(*) FROM stock_movements WHERE kind='inventory_inbound'),
         count(*) FILTER (WHERE a.action='inventory_inbound_received'),
         count(*) FILTER (WHERE a.action='inventory_inbound_applied')
  FROM security_audit a JOIN server_events e ON a.org_id=e.org_id AND a.detail->>'eventId'=e.event_id::text
  WHERE e.kind='inventory_inbound'")
echo "Inbound SQL events|movements|received|applied $inbound_counts"
if (( connected_status != 0 )); then exit "$connected_status"; fi
[[ "$inbound_counts" == '1|2|1|1' ]]
# Exercise the operator UI through the installed test APK and the same restricted HTTPS server.
if ! command -v certutil >/dev/null; then
  sudo apt-get -qq update
  sudo apt-get -y install --no-install-recommends libnss3-tools
fi
queue_db=mf_android
package=ru.productionmf.v2
completed_preparations=()
start_queue_proxy() {
  node .github/checks/c216-android-queue-proxy.mjs "$debug_ca" 3444 "$state/receipt-keys" "$1" "$state/follow.json" > "$state/queue-proxy.log" 2>&1 &
  proxy_pid=$!
  curl --noproxy '*' --fail --silent --show-error --retry 10 --retry-connrefused --retry-delay 1 \
    --cacert "$debug_ca" --connect-to '10.0.2.2:3444:127.0.0.1:3444' 'https://10.0.2.2:3444/api/v1/environment' |
    jq -e '.environment == "test"' >/dev/null
  if [[ $1 == --preparation ]]; then return 0; fi
  jq '.officeOrigin = .origin | .origin = "https://10.0.2.2:3444"' "$state/operator-queue.json" > "$state/proxy-queue.json"
}

# Capture synthetic evidence even when instrumentation fails, before any restore or emulator cleanup.
queue_window_log() {
  timeout 10s adb logcat -d -v epoch -s MFQueueWindow:I '*:S' || true
  timeout 10s adb logcat -d -b events -v epoch |
    grep -E 'wm_(on_(resume|pause|stop|destroy|create)_called|resume_activity|pause_activity)|am_(crash|anr|proc_died)' |
    grep -F "$package" | tail -40 || true
  timeout 10s adb logcat -d -b crash -v threadtime | grep -E 'FATAL EXCEPTION|Process: ru.productionmf|at ru.productionmf|Caused by:' >&2 || true
  grep '^T15 HTTP ' "$state/queue-proxy.log" || true
}

run_consumption_ui() {
  local mode=$1
  local log="$state/consumption-$mode.txt"
  timeout -k 5s 120s adb shell am instrument -w -r -e class ru.productionmf.v2.MixingConsumptionTest \
    -e mfPartial "$mode" -e mfConsumptionFixture "$(base64 -w 0 "$state/proxy-queue.json")" \
    ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$log" || return 1
  grep -Fxq 'OK (1 test)' "$log"
}

order_stock() {
  queue_database "SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM stock_positions p WHERE org_id='$queue_org';
    SELECT jsonb_agg(to_jsonb(m) ORDER BY id) FROM stock_movements m WHERE org_id='$queue_org';
    SELECT jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM reservations r WHERE org_id='$queue_org';
    SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM transfers t WHERE org_id='$queue_org'"
}

# Each preparation case uses a separate organization and a fresh emulator profile.
preparation_case() {
  node .github/checks/c216-android-queue-fixture.mjs --preparation "$1" |
    jq '.officeOrigin = .origin | .origin = "https://10.0.2.2:3444"' > "$state/proxy-queue.json"
  queue_org=$(jq -er .organizationId "$state/proxy-queue.json")
  critical_operation=$(jq -er .criticalOperation "$state/proxy-queue.json")
  queue_operator=$(jq -er .first "$state/proxy-queue.json")
  [[ $(adb get-serialno) == emulator-* ]]
  adb shell pm clear ru.productionmf.v2 | grep -Fxq Success
  echo "T15 preparation enrollment $1 org=$queue_org"
  run_consumption_ui preparationStart || {
    queue_window_log
    queue_database "SELECT now(),status,count(*) FROM devices WHERE org_id='$queue_org' GROUP BY status"
    return 1
  }
  before_preparation=$(order_stock)
  run_consumption_ui "$1"
  [[ "$(order_stock)" == "$before_preparation" ]]
  local expected=1
  if [[ $1 == preparationConflict ]]; then expected=2; fi
  [[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='component_preparation_recorded'") == "$expected" ]]
  [[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='component_preparation_recorded'") == "$expected" ]]
  local item
  item=$(jq -er .item "$state/proxy-queue.json")
  if [[ $1 == preparationConflict ]]; then
    check_preparation_event "$(jq -er .second "$state/proxy-queue.json")" "$item"
    item=$(jq -er .itemB "$state/proxy-queue.json")
  fi
  check_preparation_event "$queue_operator" "$item"
  completed_preparations+=("$1")
}

check_preparation_event() {
  [[ $(queue_database "SELECT count(*) FROM server_events e JOIN event_processing ep USING(event_id)
      JOIN security_audit s ON s.org_id=e.org_id AND s.detail->>'eventId'=e.event_id::text AND s.action=e.kind
      WHERE e.org_id='$queue_org' AND e.author_id='$1' AND e.original::jsonb->>'itemId'='$2' AND e.kind='component_preparation_recorded'
        AND s.actor_id=e.author_id AND ep.status='applied' AND e.original::jsonb->>'operationId'='$critical_operation'
        AND e.original_hash=sha256(convert_to(e.original,'UTF8'))") == 1 ]]
}

independent_preparations() {
  # Keep the second employee's first login in this scenario independent of T09 cursors.
  preparation_case preparationPreflight
  echo "Preparation preflight: 503 before POST, isolated pending, one authorized POST and audit, stock unchanged"
  [[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='preparation_mode_added'") == 1 ]]
  [[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='preparation_mode_added' AND actor_id='$queue_operator'") == 1 ]]
  echo "Preparation mode: original step 2 supplemented after preflight recovery, one event and audit, master readback, stock unchanged"
  preparation_case preparationConflict
  echo "Preparation conflict: unsent original archived, two components by two assigned authors, stock unchanged"
  preparation_case preparationPackages
  # order_stock already compared every position, reservation, movement and transfer with the pre-input snapshot.
  local split_item
  split_item=$(jq -er .item "$state/proxy-queue.json")
  [[ $(queue_database "SELECT array_agg(h.code ORDER BY h.code) = ARRAY['Android mix','Android mix B']
    AND count(DISTINCT h.id)=2 AND count(DISTINCT a.id)=1
    AND bool_and(r.quantity=9 AND r.remaining=9 AND p.physical_quantity=9)
  FROM start_authorizations a
  JOIN reservations r ON (r.org_id,r.authorization_id)=(a.org_id,a.id)
  JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
  JOIN handling_units h ON (h.org_id,h.lot_id,h.id)=(p.org_id,p.lot_id,p.handling_unit_id)
  JOIN lots l ON (l.org_id,l.id)=(h.org_id,h.lot_id)
  JOIN server_events e ON e.org_id=a.org_id AND e.kind='component_preparation_recorded'
    AND e.original::jsonb->>'startAuthorizationId'=a.id::text
    AND e.original::jsonb->>'versionId'=a.order_version_id::text
  WHERE a.org_id='$queue_org' AND a.operation_id='$critical_operation' AND a.used_at IS NOT NULL
    AND a.max_quantity=18 AND a.unit='kg' AND r.remaining>0 AND l.item_id='$split_item'") == t ]]
  echo "Preparation packages: 2 x 9 kg reserved and unchanged, one component, replay, one event and audit, supervisor readback"
}

for nss in "$state/browser/.pki/nssdb" "$state/browser/.local/share/pki/nssdb"; do
  mkdir -p "$nss"
  certutil -N --empty-password -d "sql:$nss"
  certutil -A -d "sql:$nss" -n mf-test -t 'C,,' -i "$debug_ca"
done
if [[ $ci_phase == android || $ci_phase == all ]]; then
  adb install -r android/app/build/outputs/apk/debug/app-debug.apk >/dev/null
  adb install -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk >/dev/null
  adb shell pm clear ru.productionmf.v2 | grep -Fxq Success
  PATH="/usr/lib/postgresql/16/bin:$PATH" CHROME_BIN="$(command -v google-chrome)" \
  T14_CLIENTS=android T14_CA="$debug_ca" T14_KEY="$state/ca.key" scripts/c211-thirty.sh --t02
  adb shell pm clear ru.productionmf.v2 | grep -Fxq Success
  PATH="/usr/lib/postgresql/16/bin:$PATH" CHROME_BIN="$(command -v google-chrome)" \
  T14_CLIENTS=android T14_CA="$debug_ca" T14_KEY="$state/ca.key" scripts/c211-thirty.sh --t12
  if [[ $ci_phase == android ]]; then
    # Use the installed test APK and the original HTTPS server. Each case seeds its own organization.
    start_queue_proxy --preparation
    independent_preparations
    [[ ${completed_preparations[*]} == 'preparationPreflight preparationConflict preparationPackages' ]]
  fi
  adb shell pm clear ru.productionmf.v2 | grep -Fxq Success
  if [[ $ci_phase == android ]]; then
    kill "$proxy_pid" "$server_pid"
    wait "$proxy_pid" || true
    wait "$server_pid"
    proxy_pid= server_pid=
    source .github/checks/density-android.sh
    exit 0
  fi
fi
HOME="$state/browser" CHROME_BIN="$(command -v google-chrome)" node .github/checks/c216-android-queue-fixture.mjs --opening > "$state/operator-queue.json"
queue_org=$(jq -er .organizationId "$state/operator-queue.json")
queue_operation=$(jq -er .operation "$state/operator-queue.json")
queue_operator=$(jq -er .first "$state/operator-queue.json")
# The preparation fixture switches queue_org before the second backup.
readonly request_org="$queue_org"
request_snapshot() {
  queue_database "SELECT jsonb_agg(to_jsonb(r) ORDER BY operation_id)
    FROM material_requests r WHERE org_id='$request_org'"
}
create_backup() {
  saved_requests=$(request_snapshot)
  [[ -n "$saved_requests" ]]
  snapshot=$(docker exec -i -e PGUSER=postgres -e PGDATABASE="$queue_db" "$database" \
    bash -s -- create /tmp < scripts/c13-server-backup.sh)
  docker exec -i "$database" bash -s -- verify "$snapshot" < scripts/c13-server-backup.sh
}
rotate_epoch() {
  new_epoch=$(queue_database "WITH changed AS (UPDATE app_installation SET sync_epoch=gen_random_uuid()
    WHERE environment='test' RETURNING sync_epoch) SELECT sync_epoch FROM changed")
  [[ -n "$old_epoch" && -n "$new_epoch" && "$old_epoch" != "$new_epoch" ]]
}
queue_stock_digest() {
  # The receipt assertions below account for the expected new position and movement.
  queue_database "SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, ',' ORDER BY to_jsonb(t)::text), ''))
    FROM stock_positions t WHERE org_id='$queue_org' AND NOT EXISTS (
      SELECT 1 FROM warehouse_transfer_receipts r WHERE (r.org_id,r.position_id)=(t.org_id,t.id))" || return
  queue_database "SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, ',' ORDER BY to_jsonb(t)::text), ''))
    FROM stock_movements t WHERE org_id='$queue_org' AND kind<>'warehouse_transfer_receipt'" || return
}
[[ $(queue_database "SELECT count(*) FROM reservations WHERE org_id='$queue_org'") == 0 ]]
[[ $(queue_database "SELECT count(*) FROM start_authorizations WHERE org_id='$queue_org'") == 0 ]]
[[ $(queue_database "SELECT count(*) FROM transfers WHERE org_id='$queue_org'") == 2 ]]
[[ $(queue_database "SELECT count(*) FROM warehouse_transfer_receipts WHERE org_id='$queue_org'") == 0 ]]
[[ $(queue_database "SELECT count(*) FROM stock_positions placed JOIN locations l ON (l.org_id,l.id)=(placed.org_id,placed.location_id)
  JOIN transfers t ON (t.org_id,t.destination_workshop_id)=(l.org_id,l.workshop_id)
  JOIN stock_positions sent ON (sent.org_id,sent.id)=(t.org_id,t.source_position_id)
  WHERE placed.org_id='$queue_org' AND placed.handling_unit_id=sent.handling_unit_id") == 0 ]]
stock_before=$(queue_stock_digest)
check_web_journal() {
  HOME="$state/browser" timeout -k 5s 120s node .github/checks/c210-measurement-web.mjs "$state/operator-queue.json" "$(command -v google-chrome)" "$@"
}
source_cluster=$(queue_database "SELECT system_identifier FROM pg_control_system()")
check_web_journal initial
critical_operation=$(jq -er .criticalOperation "$state/operator-queue.json")
initial_order=$(jq -er .initialOrder "$state/operator-queue.json")
initial_version=$(jq -er .initialVersion "$state/operator-queue.json")
initial_draft=$(jq -er .initialDraft "$state/operator-queue.json")
[[ $(queue_database "SELECT count(*) FROM production_orders o
  JOIN production_order_drafts d ON (d.org_id,d.id,d.revision,d.owner_id)=(o.org_id,o.draft_id,o.draft_revision,o.created_by)
  JOIN route_confirmations c ON (c.org_id,c.order_id,c.version_id,c.author_id)=(o.org_id,o.id,o.approved_version_id,o.created_by)
  JOIN operation_issues i ON (i.org_id,i.order_id,i.order_version_id,i.author_id)=(c.org_id,c.order_id,c.version_id,c.author_id)
  WHERE o.org_id='$queue_org' AND o.id='$initial_order' AND d.id='$initial_draft' AND d.revision=1
    AND o.status='approved' AND o.current_version_id='$initial_version' AND o.approved_version_id='$initial_version'
    AND i.operation_id='$critical_operation'") == 1 ]]
mix_workshop=$(jq -er .source "$state/operator-queue.json")
assignment_key=$(jq -er .assignmentKey "$state/operator-queue.json")
source_card=$(jq -er .cardId "$state/operator-queue.json")
source_version=$(jq -er .cardVersionId "$state/operator-queue.json")
card_state() {
  queue_database "SELECT to_jsonb(v),to_jsonb(d)
    FROM tech_cards c JOIN tech_card_versions v ON (v.org_id,v.card_id)=(c.org_id,c.id)
    JOIN tech_card_version_decisions d ON (d.org_id,d.version_id)=(v.org_id,v.id)
    JOIN production_orders o ON o.org_id=c.org_id AND o.id='$initial_order'
    WHERE c.org_id='$queue_org' AND c.code='T15' AND c.id='$source_card'
      AND v.id='$source_version' AND v.version=1 AND v.author_id=o.created_by
      AND d.author_id=v.author_id AND d.status='published'
      AND (SELECT count(*) FROM tech_card_versions WHERE card_id=c.id)=1
      AND (SELECT count(*) FROM tech_card_version_decisions WHERE version_id=v.id)=1
      AND (SELECT count(*) FROM production_order_versions p
        WHERE p.org_id=c.org_id AND p.order_id=o.id AND p.tech_card_version_id=v.id
          AND p.snapshot#>'{plan,requirements}'=(v.requirements - 'applicability'))=2"
}
original_card=$(card_state)
[[ -n $original_card ]]
echo "T15 Chromium chief: card=$source_card version=$source_version draft → published, QA 403, both PZ versions"
check_mix_assignment() {
  [[ $(queue_database "SELECT count(*), count(*) FILTER (WHERE x.revision=1 AND x.employee_id='$queue_operator'
      AND x.crew_employee_ids IS NULL AND x.responsible_employee_id IS NULL
      AND x.order_id='$initial_order' AND x.order_version_id='$initial_version'
      AND x.author_id=o.created_by AND x.reason='Учебный критический замес'
      AND c.request_id='$assignment_key' AND c.actor_scope=x.author_id::text AND c.status_code=200
      AND a.actor_id=x.author_id AND a.employee_id=x.employee_id AND a.reason=x.reason
      AND a.detail=jsonb_build_object('orderId',x.order_id,'versionId',x.order_version_id,
        'operationId',x.operation_id,'workshopId',op.workshop_id) AND op.workshop_id='$mix_workshop')
    FROM operation_assignments x
    JOIN production_orders o ON (o.org_id,o.id)=(x.org_id,x.order_id)
    JOIN operations op ON (op.org_id,op.id)=(x.org_id,x.operation_id)
    LEFT JOIN command_idempotency c ON c.org_id=x.org_id AND c.operation='operation_assign'
      AND c.response->>'operationId'=x.operation_id::text
    LEFT JOIN security_audit a ON a.org_id=x.org_id AND a.action='operation_assigned'
      AND a.detail->>'operationId'=x.operation_id::text
    WHERE x.org_id='$queue_org' AND x.operation_id='$critical_operation'") == '1|1' ]]
  echo "T15 chief assignment: operation=$critical_operation employee=$queue_operator key=$assignment_key one revision, command and audit"
}
check_mix_assignment
[[ "$stock_before" == "$(queue_stock_digest)" ]]
[[ $(queue_database "SELECT count(*) FROM reservations WHERE org_id='$queue_org'") == 0 ]]
[[ $(queue_database "SELECT count(*) FROM start_authorizations WHERE org_id='$queue_org'") == 0 ]]
echo 'T15 Chromium HTTPS: private draft v3 rev1, 403, chief submit, technologist v2 approval, route and issue, unchanged stock'
start_queue_proxy ""
[[ $(adb get-serialno) == emulator-* ]]
adb install -r android/app/build/outputs/apk/debug/app-debug.apk >/dev/null
adb install -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk >/dev/null
adb shell pm clear ru.productionmf.v2 | grep -Fxq Success
# The first QA file belongs to the manual recovery test in the same disposable database.
upload_case=$(queue_database "SELECT case_id FROM file_attachments WHERE source='qa' AND verified_at IS NOT NULL")
[[ $upload_case =~ ^[0-9a-f-]{36}$ ]]
timeout -k 5s 150s adb shell am instrument -w -r -e class "$package.ServerFlowTest#interruptOriginalUpload" \
  -e uploadCase "$upload_case" "$package.test/androidx.test.runner.AndroidJUnitRunner" > "$state/upload.log" &
instrument=$!
for attempt in {1..120}; do
  ready=$(adb shell run-as "$package" cat files/upload-ready 2>/dev/null | tr -d '\r') && [[ -n $ready ]] && break
  if ! kill -0 "$instrument" 2>/dev/null; then cat "$state/upload.log"; exit 1; fi
  sleep 1
done
IFS='|' read -r file other author device pid <<< "$ready"
for value in "$file" "$other" "$author" "$device"; do [[ $value =~ ^[0-9a-f-]{36}$ ]]; done
[[ $pid =~ ^[0-9]+$ && $(adb shell pidof "$package") == "$pid" ]]
upload_prefix() {
  queue_database "SELECT part,xmin,sha256(contents) FROM file_chunks WHERE file_id='$file' ORDER BY part"
}
prefix=$(upload_prefix)
[[ $prefix == 0\|* && $prefix != *$'\n'* ]]
adb shell am force-stop "$package"
wait "$instrument" || true
[[ -z $(adb shell pidof "$package" || true) ]]
adb shell am start -W -n "$package/.MainActivity" >/dev/null
restarted=$(adb shell pidof "$package")
[[ $restarted =~ ^[0-9]+$ && $restarted != "$pid" && $(upload_prefix) == "$prefix" ]]
echo "A5.10 Wi-Fi down, part 0 retained, force-stop PID $pid -> absent -> offline app restart $restarted"
adb shell svc wifi enable
for attempt in {1..180}; do
  [[ $(queue_database "SELECT verified_at IS NOT NULL FROM file_attachments WHERE id='$file'") == t ]] && break
  sleep 1
done
sha=351d840ecf1d340d9e09a9e54972c02563cb0f271369967e59cbaeed0bd30d0e
[[ $(upload_prefix) == "$prefix"$'\n1|'* ]]
[[ $(queue_database "SELECT count(*) FROM file_attachments WHERE id='$other'") == 0 ]]
[[ $(queue_database "SELECT count(*) FROM file_attachments f JOIN security_audit a ON a.org_id=f.org_id
    AND a.action='incoming_file_verified' AND a.detail->>'fileId'=f.id::text AND a.detail->>'caseId'=f.case_id::text
    WHERE f.id='$file' AND f.case_id='$upload_case' AND f.source='qa' AND f.author_id='$author'
    AND a.actor_id=f.author_id AND a.device_id='$device' AND f.verified_at IS NOT NULL
    AND f.size_bytes=262145 AND f.sha256='$sha' AND (SELECT count(*)=2
      AND string_agg(contents,''::bytea ORDER BY part)=convert_to(repeat('a',262144)||'b','UTF8')
      AND encode(sha256(string_agg(contents,''::bytea ORDER BY part)),'hex')=f.sha256
      FROM file_chunks WHERE file_id=f.id AND org_id=f.org_id)") == 1 ]]
echo "A5.10 qa case=$upload_case file=$file author=$author device=$device bytes=262145 sha256=$sha chunks=2 verified=1 wrong-source=0"
adb shell am force-stop "$package"
[[ $(queue_database "UPDATE sessions SET expires_at=clock_timestamp() WHERE device_id='$device' AND revoked_at IS NULL") == 'UPDATE 1' ]]
timeout -k 5s 120s adb shell am instrument -w -r -e class "$package.ServerFlowTest#originalSessionIsolation" \
  -e uploadCase "$upload_case" "$package.test/androidx.test.runner.AndroidJUnitRunner" |
  tr -d '\r' | tee "$state/held.log"
grep -Fxq 'OK (1 test)' "$state/held.log"
held=$(adb shell run-as "$package" cat files/held-id | tr -d '\r')
[[ $held =~ ^[0-9a-f-]{36}$ ]]
[[ $(queue_database "SELECT count(*) FROM file_attachments WHERE id IN ('$held','$other')") == 0 ]]
echo "A5.10 held=$held expired session, logout, switch, invalid permit, changed role, revoked device, SQL manifests=0"
adb shell pm clear "$package" | grep -Fxq Success
timeout -k 5s 120s adb shell am instrument -w -r -e class "$package.OperatorQueueTest" \
  -e mfRequestInputs true -e mfOperatorQueueFixture "$(base64 -w 0 "$state/proxy-queue.json")" \
  "$package.test/androidx.test.runner.AndroidJUnitRunner" > "$state/master.log" &
instrument=$!
# Keep the same Activity and the original 120s deadline across the browser handoff.
for attempt in {1..120}; do
  participant=$(adb shell run-as "$package" cat files/pending-device 2>/dev/null | tr -d '\r') &&
    [[ $participant =~ ^[0-9a-f-]{36}$ ]] && break
  if ! kill -0 "$instrument" 2>/dev/null; then cat "$state/master.log"; exit 1; fi
  sleep 1
done
[[ $participant =~ ^[0-9a-f-]{36}$ ]]
[[ $(queue_database "SELECT status,approval_epoch FROM devices WHERE org_id='$queue_org' AND id='$participant'") == 'pending|0' ]]
check_web_journal approve-device "$participant" "$fixture" "$state/approval-key"
approval_key=$(cat "$state/approval-key")
[[ $approval_key =~ ^[0-9a-f-]{36}$ ]]
check_device_approval() {
  [[ $(queue_database "SELECT count(*), count(*) FILTER (WHERE d.status='approved' AND d.approval_epoch=1
      AND a.actor_id=o.created_by AND a.reason='Synthetic operator queue' AND a.detail=jsonb_build_object('approvalEpoch',1)
      AND c.actor_scope=a.actor_id::text AND c.request_id='$approval_key' AND c.status_code=200
      AND c.response=jsonb_build_object('deviceId',d.id,'status',d.status,'approvalEpoch',d.approval_epoch))
    FROM devices d JOIN production_orders o ON o.org_id=d.org_id AND o.id='$initial_order'
    LEFT JOIN security_audit a ON a.org_id=d.org_id AND a.device_id=d.id AND a.action='device_approved'
    LEFT JOIN command_idempotency c ON c.org_id=d.org_id AND c.operation='device_decision'
      AND c.response->>'deviceId'=d.id::text
    WHERE d.org_id='$queue_org' AND d.id='$participant'") == '1|1' ]]
  echo "T15 device=$participant chief approval key=$approval_key epoch=1 one command and audit"
}
check_device_approval
adb shell run-as "$package" touch "files/browser-done-$participant"
wait "$instrument" || { cat "$state/master.log"; exit 1; }
tr -d '\r' < "$state/master.log" | tee "$state/master-result.log"
grep -Fxq 'OK (1 test)' "$state/master-result.log"
adb shell run-as "$package" cat files/master-request.json > "$state/master-request.json"
[[ $(jq -er .deviceId "$state/master-request.json") == "$participant" ]]
kill "$proxy_pid"
wait "$proxy_pid" || true
proxy_pid=
[[ "$stock_before" == "$(queue_stock_digest)" ]]
[[ $(queue_database "SELECT count(*) FROM reservations WHERE org_id='$queue_org'") == 0 ]]
[[ $(queue_database "SELECT count(*) FROM start_authorizations WHERE org_id='$queue_org'") == 0 ]]
[[ $(queue_database "SELECT count(*) FROM transfers WHERE org_id='$queue_org'") == 2 ]]
# The application can append audit entries but cannot read them.
queue_database "SELECT jsonb_agg(jsonb_build_object('actor',a.actor_id,'device',a.device_id,
    'status',d.status,'detail',a.detail))
  FROM security_audit a LEFT JOIN devices d ON (d.org_id,d.id)=(a.org_id,a.device_id)
  WHERE a.org_id='$queue_org' AND a.action='material_request_created'" |
  jq -e --slurpfile fixture "$state/operator-queue.json" --slurpfile proof "$state/master-request.json" '
    $fixture[0] as $f | . == [{actor: $f.supervisor, device: $proof[0].deviceId, status: "approved",
      detail: {orderId: $f.initialOrder, versionId: $f.initialVersion,
        operationId: $f.criticalOperation, workshopId: $f.source}}]' >/dev/null
check_web_journal inputs "$state/master-request.json"
[[ $(queue_database "SELECT count(*) FROM transfers WHERE org_id='$queue_org' AND operation_id='$critical_operation'") == 2 ]]
[[ $(queue_database "SELECT count(*) FROM warehouse_transfer_receipts WHERE org_id='$queue_org'") == 0 ]]
control=$(jq -er '.opening[2].positionId' "$state/operator-queue.json")
[[ $(queue_database "SELECT count(*), count(*) FILTER (WHERE id='$control' AND physical_quantity=3)
  FROM stock_positions WHERE org_id='$queue_org' AND physical_quantity<>0") == '1|1' ]]
stock_before=$(queue_stock_digest)
lost_input=$(jq -er '.inputs[0].transferId' "$state/operator-queue.json")
start_queue_proxy "$lost_input"
echo 'Starting server-backed OperatorQueueTest (240-second limit)'
queue_status=0
queue_tests=ru.productionmf.v2.OperatorQueueTest,ru.productionmf.v2.OperatorQueueSessionTest
timeout -k 5s 240s adb shell am instrument -w -r -e class "$queue_tests" \
  -e mfOperatorQueueFixture "$(base64 -w 0 "$state/proxy-queue.json")" \
  ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/operator-queue.txt" || queue_status=$?
echo "Server-backed OperatorQueueTest exit: $queue_status (124 = timeout)"

queue_window_log
queue_database "SELECT now(),'T15 input',t.id,r.action_id,m.arrived_at,m.quantity,l.code,p.physical_quantity
  FROM transfers t LEFT JOIN warehouse_transfer_receipts r ON (r.org_id,r.transfer_id)=(t.org_id,t.id)
  LEFT JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(r.org_id,r.action_id,r.position_id)
  LEFT JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
  LEFT JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
  WHERE t.org_id='$queue_org' AND t.operation_id='$critical_operation';
  SELECT now(),'T15 measurement',m.occurred_at,m.event_id,ep.status FROM measurements m
  JOIN event_processing ep USING(event_id) JOIN start_authorizations a ON (a.org_id,a.id)=(m.org_id,m.authorization_id)
  WHERE a.org_id='$queue_org' AND a.operation_id='$critical_operation';"
if (( queue_status != 0 )) || ! grep -Fxq 'OK (4 tests)' "$state/operator-queue.txt"; then
  timeout 10s adb logcat -d -v threadtime -s MFQueueTest:I TestRunner:I '*:S' |
    grep -E 'MFQueueTest.*stage=|TestRunner.*(started:|finished:|failed:)' | tail -100 >&2 || true
  grep -E '^Queue receipt (Проверка порядка|Отзыв участка|Запрос материалов|criticalContext|criticalCheck|criticalConfirm|measurement): [0-9]{3}$' \
    "$state/queue-proxy.log" | tail -30 >&2 || true
  exit 1
fi
# Match the two targets read by Android to the credited positions, independently of the queue response.
targets=$(sed -n 's/^INSTRUMENTATION_STATUS: mfDamageTarget=//p' "$state/operator-queue.txt" | LC_ALL=C sort)
[[ $(grep -c '^INSTRUMENTATION_STATUS: mfDamageTarget=' "$state/operator-queue.txt") == 2 ]]
expected_targets=$(queue_database "SELECT t.id,r.position_id,p.location_id,r.action_id FROM transfers t
  JOIN warehouse_transfer_receipts r ON (r.org_id,r.transfer_id)=(t.org_id,t.id)
  JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
  WHERE t.org_id='$queue_org' AND t.operation_id='$critical_operation' ORDER BY t.id")
[[ "$targets" == "$expected_targets" ]]
assignment_state() {
  queue_database "SELECT md5(string_agg(data, ',' ORDER BY data)) FROM (
    SELECT to_jsonb(e)::text AS data FROM server_events e WHERE org_id='$queue_org'
    UNION ALL SELECT to_jsonb(p)::text FROM event_processing p JOIN server_events e USING (event_id) WHERE e.org_id='$queue_org'
    UNION ALL SELECT to_jsonb(r)::text FROM reservations r WHERE org_id='$queue_org'
    UNION ALL SELECT to_jsonb(a)::text FROM start_authorizations a WHERE org_id='$queue_org'
    UNION ALL SELECT to_jsonb(m)::text FROM stock_movements m WHERE org_id='$queue_org'
    UNION ALL SELECT to_jsonb(s)::text FROM stock_positions s WHERE org_id='$queue_org'
    UNION ALL SELECT to_jsonb(o)::text FROM operation_assignments o WHERE org_id='$queue_org' AND revision=1
  ) facts"
}
before_assignment=$(assignment_state)
timeout -k 5s 150s adb shell am instrument -w -r -e class "$package.ServerFlowTest#livePersonalMarkAndMissedRemoval" \
  -e mfAssignment "$(base64 -w 0 "$state/operator-queue.json")" \
  "$package.test/androidx.test.runner.AndroidJUnitRunner" | tr -d '\r' | tee "$state/assignment.txt"
grep -Fxq 'OK (1 test)' "$state/assignment.txt"
[[ -n $before_assignment && $before_assignment == "$(assignment_state)" ]]
echo 'A5.8 held/released WSS, personal queue gained and lost, missed removal recovered, originals/statuses/reserve/stock unchanged'
check_web_journal
[[ $(docker exec "$database" psql -XAt -U postgres -d mf_android -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM workshop_queue_reorders') == 3 ]]
[[ $(docker exec "$database" psql -XAt -U postgres -d mf_android -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM security_audit WHERE action = 'workshop_queue_reordered' AND reason = 'Проверка порядка'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM material_requests WHERE org_id='$queue_org'") == 3 ]]
[[ $(queue_database "SELECT count(*) FROM material_requests WHERE org_id='$queue_org' AND operation_id='$queue_operation'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='material_request_created'") == 2 ]]
stock_after=$(queue_stock_digest)
[[ "$stock_before" == "$stock_after" ]]
echo "Material request SQL: one new request, one audit entry, unchanged stock outside the tested receipt"
[[ $(queue_database "SELECT count(*) FROM start_authorizations WHERE org_id='$queue_org'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM reservations WHERE org_id='$queue_org'") == 2 ]]
[[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='critical_start_confirmed'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM start_authorizations a
  JOIN operation_assignments x ON (x.org_id,x.operation_id,x.revision,x.employee_id)=
    (a.org_id,a.operation_id,a.assignment_revision,a.employee_id)
  JOIN production_orders o ON (o.org_id,o.id,o.current_version_id,o.approved_version_id)=
    (a.org_id,a.order_id,a.order_version_id,a.order_version_id)
  JOIN reservations r ON (r.org_id,r.authorization_id)=(a.org_id,a.id)
  JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
  JOIN security_audit s ON (s.org_id,s.actor_id,s.device_id)=(a.org_id,a.employee_id,a.device_id)
  WHERE a.org_id='$queue_org' AND a.operation_id='$critical_operation' AND a.employee_id='$queue_operator'
    AND a.order_id='$initial_order' AND a.order_version_id='$initial_version'
    AND a.used_at IS NOT NULL AND a.max_quantity=1 AND a.unit='kg'
    AND r.quantity=r.remaining AND (r.quantity,p.physical_quantity) IN ((0.4,0.4),(0.6,1.6))
    AND s.action='critical_start_confirmed' AND s.detail->>'startAuthorizationId'=a.id::text") == 2 ]]
[[ $(queue_database "SELECT sum(r.remaining)=1 AND sum(p.physical_quantity)=2 FROM reservations r
  JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id) WHERE r.org_id='$queue_org'") == t ]]
[[ $(queue_database "SELECT count(*) FROM measurements WHERE org_id='$queue_org'") == 2 ]]
[[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='measurement_recorded'") == 2 ]]
[[ $(queue_database "SELECT count(DISTINCT m.original_value) FROM measurements m
  JOIN server_events e USING (org_id,event_id)
  JOIN event_processing ep USING (event_id)
  JOIN start_authorizations a ON (a.org_id,a.id)=(m.org_id,m.authorization_id)
  WHERE m.org_id='$queue_org' AND a.operation_id='$critical_operation' AND e.author_id='$queue_operator'
    AND e.kind='measurement_recorded' AND ep.status='applied' AND m.occurred_at>=a.used_at
    AND m.parameter='Проба' AND m.unit='test' AND m.sample_context->>'context'='synthetic'
    AND m.original_value IN ('0.0100','-2.500')") == 2 ]]
echo "Measurement SQL: two originals, two applied events, two audit entries after replay"
echo "Critical start SQL: one confirmation, 1 kg reserved, 2 kg physically present, no consumption"
[[ $(queue_database "SELECT count(*) FROM warehouse_transfer_receipts WHERE org_id='$queue_org'") == 3 ]]
[[ $(queue_database "SELECT count(*) FROM stock_movements WHERE org_id='$queue_org' AND kind='warehouse_transfer_receipt'") == 3 ]]
[[ $(queue_database "SELECT count(*) FROM warehouse_transfer_receipts r
  JOIN transfers t ON (t.org_id,t.id)=(r.org_id,r.transfer_id)
  JOIN stock_positions sent ON (sent.org_id,sent.id)=(t.org_id,t.source_position_id)
  JOIN stock_positions placed ON (placed.org_id,placed.id)=(r.org_id,r.position_id)
  JOIN locations l ON (l.org_id,l.id)=(placed.org_id,placed.location_id)
  JOIN handling_units u ON (u.org_id,u.id)=(placed.org_id,placed.handling_unit_id)
  JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(r.org_id,r.action_id,r.position_id)
  JOIN server_events e ON (e.org_id,e.event_id)=(r.org_id,r.action_id)
  JOIN employees receiver ON (receiver.org_id,receiver.id)=(e.org_id,e.author_id)
  WHERE r.org_id='$queue_org' AND l.workshop_id=t.destination_workshop_id AND l.code='Android mix'
    AND (placed.handling_unit_id,placed.lot_id)=(sent.handling_unit_id,sent.lot_id) AND sent.physical_quantity=0
    AND m.kind='warehouse_transfer_receipt' AND m.quantity=t.sent_quantity AND placed.physical_quantity=m.quantity
    AND m.quantity=2 AND m.arrived_at IS NOT NULL AND receiver.login='queue-a' AND u.code='Учебная упаковка A'") == 1 ]]
echo "Transfer receipt SQL: one accepted package and one credit of 2 kg, with the other package still waiting"
# Keep the no-consumption checks above independent of this explicit posting phase.
check_consumption() {
  local mode=$1 count=$2 package=$3 initial=$4 draw=$5 reserved=$6 physical=$7
  run_consumption_ui "$mode"
  [[ $(queue_database "SELECT count(*) FROM stock_movements WHERE org_id='$queue_org' AND kind='consumption'") == "$count" ]]
  [[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='material_consumed'") == "$count" ]]
  [[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='material_consumed'") == "$count" ]]
  [[ $(queue_database "SELECT count(*) FROM reservations r
    JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
    JOIN handling_units u ON (u.org_id,u.id)=(p.org_id,p.handling_unit_id)
    JOIN stock_movements m ON (m.org_id,m.position_id,m.reservation_id)=(r.org_id,p.id,r.id)
    JOIN physical_actions pa ON (pa.org_id,pa.action_id)=(m.org_id,m.action_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(pa.org_id,pa.event_id)
    WHERE a.org_id='$queue_org' AND a.operation_id='$critical_operation' AND e.author_id='$queue_operator'
      AND e.kind='material_consumed' AND m.kind='consumption' AND m.quantity=-$draw AND m.consumed_at>=a.used_at
      AND u.code='$package' AND r.quantity=$initial AND r.remaining=$reserved AND p.physical_quantity=$physical") == 1 ]]
}

# A fresh instrumentation process keeps the synthetic profile and its Vault.
run_remaining_ui() {
  local phase=$1 log="$state/remaining-$1.txt"
  local extra=()
  if [[ $phase == submission ]]; then
    local signed_hash
    signed_hash=$(queue_database "SELECT encode(sha256(convert_to(original::jsonb#>>'{payload,signedOriginal}','UTF8')),'base64')
      FROM server_events WHERE org_id='$queue_org' AND kind='mixing_submitted' AND event_id::text=original::jsonb->>'requestId'")
    [[ ${#signed_hash} == 44 ]]
    extra=(-e stoppedPid "$(cat "$state/stopped-pid")" -e signedHash "$signed_hash")
  fi
  timeout -k 5s 120s adb shell am instrument -w -r -e class ru.productionmf.v2.MixingConsumptionTest \
    "${extra[@]}" -e mfRemaining "$phase" -e mfConsumptionFixture "$(base64 -w 0 "$state/proxy-queue.json")" \
    ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$log"
  grep -Fxq 'OK (1 test)' "$log"
}
check_remaining() {
  local expected=${2:-1} movements=${3:-${2:-1}}
  run_remaining_ui "$1"
  [[ $(queue_database "SELECT count(*) FROM stock_movements WHERE org_id='$queue_org' AND kind='consumption'") == "$movements" ]]
  [[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='remaining_confirmed'") == "$expected" ]]
  [[ $(queue_database "SELECT count(*) FROM server_events e JOIN event_processing ep USING(event_id)
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.request_id::text=e.original::jsonb->>'requestId'
    JOIN security_audit s ON s.org_id=e.org_id AND s.detail->>'eventId'=e.event_id::text
    JOIN server_events draw ON draw.org_id=e.org_id AND draw.event_id::text=c.response->>'consumptionEventId'
    WHERE e.org_id='$queue_org' AND e.author_id='$queue_operator' AND e.kind='remaining_confirmed'
      AND ep.status='applied' AND c.operation=e.kind AND c.status_code=201 AND c.response->>'eventId'=e.event_id::text
      AND c.response->>'operationId'='$critical_operation' AND draw.kind='material_consumed'
      AND c.response->>'remainingObserved'=draw.original::jsonb#>>'{payload,remainingObserved}'
      AND e.original_hash=sha256(convert_to(e.original,'UTF8')) AND s.action=e.kind AND s.actor_id=e.author_id") == "$expected" ]]
}

grep -Fxq 'T15 input receipt 200 dropped' "$state/queue-proxy.log"
input_keys() {
  jq -Rn --slurpfile fixture "$state/operator-queue.json" '
    ($fixture[0].inputs | map(.transferId)) as $ids |
    [inputs | split(" ") | select(.[0] as $id | $ids | index($id))] | sort'
}
keys=$(input_keys < "$state/receipt-keys")
jq --argjson keys "$keys" '.inputReceiptKeys = ($keys | map({key: .[0], value: .[1]}) | from_entries)' \
  "$state/proxy-queue.json" > "$state/with-keys.json"
mv "$state/with-keys.json" "$state/proxy-queue.json"
input_sources() {
  node --input-type=module - "$state/proxy-queue.json" <<'JS'
import { readFileSync } from 'node:fs'
import { inputEvents } from './.github/checks/c2111-dispatch.mjs'
import { hashSecret } from './server/dist/db.js'
const fixture = JSON.parse(readFileSync(process.argv[2]))
const rows = await inputEvents(fixture, fixture.inputs, true)
console.log(hashSecret(JSON.stringify(rows)).toString('hex'))
JS
}
[[ $(queue_database "SELECT count(*) FROM transfers t
  JOIN warehouse_transfer_receipts w ON (w.org_id,w.transfer_id)=(t.org_id,t.id)
  JOIN stock_positions p ON (p.org_id,p.id)=(w.org_id,w.position_id)
  JOIN stock_positions src ON (src.org_id,src.id)=(t.org_id,t.source_position_id)
  JOIN locations l ON (l.org_id,l.id)=(p.org_id,p.location_id)
  JOIN reservations r ON (r.org_id,r.position_id)=(p.org_id,p.id)
  JOIN start_authorizations a ON (a.org_id,a.id,a.operation_id)=(r.org_id,r.authorization_id,t.operation_id)
  JOIN server_events e ON (e.org_id,e.event_id,e.device_id,e.author_id)=(w.org_id,w.action_id,a.device_id,a.employee_id)
  WHERE t.org_id='$queue_org' AND t.operation_id='$critical_operation' AND l.code='Android mix'
    AND l.workshop_id=t.destination_workshop_id AND e.original::jsonb#>>'{payload,locationId}'=l.id::text
    AND (src.lot_id,src.handling_unit_id)=(p.lot_id,p.handling_unit_id) AND src.physical_quantity=0
    AND p.physical_quantity=t.sent_quantity AND (r.quantity,t.sent_quantity) IN ((0.4,0.4),(0.6,1.6))") == 2 ]]
original_inputs=$(input_sources)
[[ $original_inputs =~ ^[0-9a-f]{64}$ && $(jq length <<< "$keys") == 2 ]]
check_consumption false 1 'Android mix' 0.4 0.4 0 0
[[ $(input_keys < "$state/receipt-keys") == "$(jq '(. + .) | sort' <<< "$keys")" ]]
[[ $(input_sources) == "$original_inputs" ]]
echo "T15 two exact Android receipt replays, unchanged sources, one debit and credit per input"
check_remaining zero
check_web_journal first
[[ $(queue_database "SELECT count(*) FROM reservations r
  JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
  JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
  JOIN handling_units u ON (u.org_id,u.id)=(p.org_id,p.handling_unit_id)
  WHERE a.org_id='$queue_org' AND a.operation_id='$critical_operation' AND u.code='Android mix B'
    AND r.quantity=0.6 AND r.remaining=0.6 AND p.physical_quantity=1.6") == 1 ]]
echo "Consumption SQL: one -0.4 kg movement, first position and reserve 0, adjacent 1.6 kg with 0.6 kg reserved"

check_consumption true 2 'Android mix B' 0.6 0.125000000000000001 0.474999999999999999 1.474999999999999999
before_journal=$(queue_stock_digest)
check_web_journal partial
[[ "$before_journal" == "$(queue_stock_digest)" ]]
# Only after the existing live Chromium checks. B has a partial draw and no confirmation yet.
check_remaining journal 2
[[ "$before_journal" == "$(queue_stock_digest)" ]]
echo "Android HTTPS: latest viscosity and history, missing remainder cleared by operator, two draws unchanged"
batch_state() {
  queue_database "SELECT to_jsonb(o) FROM operations o WHERE org_id='$queue_org' AND id='$critical_operation'"
  queue_database "SELECT to_jsonb(r) FROM reservations r WHERE org_id='$queue_org' ORDER BY id"
}
before_submission=$(batch_state)
# Report both pipeline statuses even when pipefail stops the script before the PID check.
trap 'echo "submissionStop failed rc=$? instrument/reader=${PIPESTATUS[*]}" >&2' ERR
# Only this phase must end mid-request. A normal test exit or an earlier crash cannot set the PID.
timeout -k 5s 120s adb shell am instrument -w -r -e class ru.productionmf.v2.MixingConsumptionTest \
  -e mfRemaining submissionStop -e mfConsumptionFixture "$(base64 -w 0 "$state/proxy-queue.json")" \
  ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner |
  while IFS= read -r line; do
    line=${line%$'\r'}
    echo "$line"
    if [[ $line =~ ^INSTRUMENTATION_STATUS:\ submissionPid=([0-9]+)$ ]]; then
      pid=${BASH_REMATCH[1]}
      live_pid=$(adb shell -n pidof ru.productionmf.v2)
      echo "submissionStop held=201 reported=$pid live=$live_pid"
      [[ $live_pid == "$pid" ]]
      adb shell -n "test -d /proc/$pid"
      echo "submissionStop live PID visible, issuing force-stop"
      adb shell -n am force-stop ru.productionmf.v2
      echo "$pid" > "$state/stopped-pid"
      echo "submissionStop force-stop returned for $pid"
    fi
  done
echo "submissionStop instrument/reader=${PIPESTATUS[*]}"
trap 'echo "submissionStop failed line=$LINENO rc=$?" >&2' ERR
[[ -s "$state/stopped-pid" ]]
stopped_pid=$(cat "$state/stopped-pid")
# am can return before the kernel removes the process. Only wait on the observed PID.
timeout -k 1s 5s adb shell -n "
  if test -d /proc/$stopped_pid; then
    echo 'submissionStop old PID still present after instrumentation'
    while test -d /proc/$stopped_pid; do sleep 0.02 || exit 1; done
  fi
  test ! -d /proc/$stopped_pid"
echo "submissionStop /proc/$stopped_pid absent, checking SQL"
submission_counts=$(queue_database "SELECT count(*), count(c.request_id)
  FROM server_events e JOIN event_processing ep USING(event_id)
  LEFT JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind
    AND c.actor_scope=(e.author_id::text || ':' || e.device_id::text)
    AND c.request_id::text=e.original::jsonb->>'requestId' AND c.status_code=201
    AND c.response->>'eventId'=e.event_id::text AND c.response->>'authorId'=e.author_id::text
    AND c.response->>'operationId'='$critical_operation'
  WHERE e.org_id='$queue_org' AND e.author_id='$queue_operator' AND e.kind='mixing_submitted'
    AND e.original::jsonb->>'operationId'='$critical_operation' AND ep.status='applied'")
echo "submissionStop SQL applied|matched receipts $submission_counts"
[[ $submission_counts == '1|1' ]]
trap - ERR
echo "Android HTTPS: stopped PID $stopped_pid with first 201 withheld, submission already applied"
# Restore the applied submission while the operator still has only the pending command.
submission_digest() {
  queue_database "SELECT encode(sha256(convert_to(jsonb_build_array(
    (SELECT jsonb_agg(jsonb_build_array(e,ep) ORDER BY e.event_id)
      FROM server_events e JOIN event_processing ep USING(event_id)
      WHERE e.org_id='$queue_org' AND e.kind IN ('inventory_inbound','opening_staged','opening_inventory','opening_quality_decided','warehouse_dispatch','warehouse_transfer_receipt','mixing_submitted','measurement_recorded',
        'critical_start_authorized','material_consumed','remaining_confirmed')),
    (SELECT jsonb_agg(c ORDER BY request_id) FROM command_idempotency c
      WHERE org_id='$queue_org' AND operation='mixing_submitted'),
    (SELECT jsonb_agg(s ORDER BY id) FROM security_audit s WHERE org_id='$queue_org' AND action='mixing_submitted'),
    (SELECT jsonb_agg(m ORDER BY id) FROM stock_movements m WHERE org_id='$queue_org'),
    (SELECT jsonb_agg(p ORDER BY id) FROM stock_positions p WHERE org_id='$queue_org'),
    (SELECT jsonb_agg(r ORDER BY id) FROM reservations r WHERE org_id='$queue_org')
  )::text,'UTF8')),'hex')"
}
kill "$server_pid"
wait "$server_pid"
server_pid=
old_epoch=$(queue_database "SELECT sync_epoch FROM app_installation WHERE environment='test'")
installation=$(queue_database "SELECT id FROM app_installation WHERE environment='test'")
[[ $(queue_database "SELECT system_identifier FROM pg_control_system()") == "$source_cluster" ]]
submitted=$(submission_digest)
[[ $submitted =~ ^[0-9a-f]{64}$ ]]
create_backup
docker cp "$database:$snapshot" "$state/submission"
close_inputs() {
  queue_database "SELECT to_jsonb(p) FROM stock_positions p JOIN handling_units u ON u.id=p.handling_unit_id
      WHERE p.org_id='$queue_org' AND u.code IN ('Android mix','Android mix B') ORDER BY p.id;
    SELECT to_jsonb(r) FROM reservations r WHERE r.org_id='$queue_org' ORDER BY r.id;
    SELECT original,original_hash FROM server_events WHERE org_id='$queue_org'
      AND (kind IN ('material_consumed','remaining_confirmed','measurement_recorded','critical_start_authorized')
        OR (kind='mixing_submitted' AND original::jsonb->>'revision'='1')) ORDER BY event_id"
}
check_close() {
  local login=$1 pack=$2
  [[ $(queue_database "SELECT count(*) FROM stock_movements WHERE org_id='$queue_org' AND kind='output'") == 1 ]]
  [[ $(queue_database "SELECT count(*) FROM command_idempotency c
    JOIN employees e ON e.org_id=c.org_id AND e.id::text=c.response->>'authorId'
    JOIN server_events a ON a.org_id=e.org_id AND a.author_id=e.id AND a.event_id::text=c.response->>'eventId'
    JOIN server_events b ON b.org_id=e.org_id AND b.author_id=e.id AND b.event_id::text=c.response->>'resultEventId'
    JOIN stock_movements m ON m.org_id=e.org_id AND m.id::text=c.response->>'movementId'
    JOIN stock_positions p ON p.org_id=e.org_id AND p.id=m.position_id
    JOIN handling_units u ON u.id=p.handling_unit_id
    JOIN locations l ON l.id=p.location_id
    JOIN quality_holds h ON h.position_id=p.id AND h.reason='production_pending'
    WHERE e.org_id='$queue_org' AND e.login='$login' AND c.operation='operation_closed' AND c.status_code=201
      AND c.response->>'operationId'='$critical_operation' AND a.kind='operation_closed' AND b.kind='operation_result'
      AND a.original_hash=sha256(convert_to(a.original,'UTF8')) AND b.original_hash=sha256(convert_to(b.original,'UTF8'))
      AND m.kind='output' AND m.quantity=1 AND p.physical_quantity=1 AND u.code='$pack' AND l.code='Android mix'") == 1 ]]
  [[ $(close_inputs) == "$inputs_before_close" ]]
  echo "HTTPS $login: original close + result, one 1 kg output held for QC, inputs and reservations unchanged"
}
check_qc() {
  [[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='production_quality_decided'") == 1 ]]
  [[ $(queue_database "SELECT count(*) FROM server_events q JOIN employees e ON e.org_id=q.org_id AND e.id=q.author_id
    JOIN stock_movements m ON m.org_id=q.org_id AND m.id::text=q.original::jsonb->>'movementId'
    JOIN command_idempotency c ON c.org_id=q.org_id AND c.response->>'eventId'=q.event_id::text
    WHERE q.org_id='$queue_org' AND q.kind='production_quality_decided' AND e.login='queue-qa'
      AND q.original_hash=sha256(convert_to(q.original,'UTF8')) AND q.original::jsonb->>'conclusion'='$1'
      AND q.original::jsonb#>>'{checks,0,authorId}'='$queue_operator' AND q.original::jsonb#>>'{checks,0,value}'='$2'
      AND q.original::jsonb#>>'{checks,0,criterion,method}'='QC-17' AND m.kind='output' AND m.quantity=1
      AND c.operation=q.kind AND c.status_code=201") == 1 ]]
  [[ $(close_inputs) == "$inputs_before_close" ]]
  echo "HTTPS production QC $1: signed method and author, one original decision, inputs unchanged"
}
# T15 stays on the source cluster. Only T09 uses the independent pre-close snapshot.
[[ $(queue_database "SELECT system_identifier FROM pg_control_system()") == "$source_cluster" ]]
[[ $(queue_database "SELECT count(*) FILTER (WHERE e.kind='measurement_recorded'),
    count(*) FILTER (WHERE e.kind='material_consumed'), count(*) FILTER (WHERE e.kind='remaining_confirmed')
  FROM server_events e JOIN event_processing ep USING(event_id)
  JOIN start_authorizations a ON (a.org_id,a.employee_id,a.device_id)=(e.org_id,e.author_id,e.device_id)
  WHERE a.org_id='$queue_org' AND a.operation_id='$critical_operation' AND a.employee_id='$queue_operator'
    AND a.device_id='$participant' AND ep.status='applied' AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
    AND e.original::jsonb @> jsonb_build_object('eventId',e.event_id,'deviceId',a.device_id,'authorId',a.employee_id)
    AND coalesce(e.original::jsonb->>'startAuthorizationId',e.original::jsonb#>>'{payload,startAuthorizationId}')=a.id::text") == '8|2|2' ]]
queue_database "SELECT e.original FROM server_events e
  JOIN start_authorizations a ON (a.org_id,a.employee_id,a.device_id)=(e.org_id,e.author_id,e.device_id)
  JOIN server_events start_event ON (start_event.org_id,start_event.event_id)=(a.org_id,a.event_id)
  WHERE e.org_id='$queue_org' AND e.kind='mixing_submitted' AND e.author_id='$queue_operator'
    AND a.operation_id='$critical_operation' AND a.used_at IS NOT NULL
    AND start_event.kind='critical_start_authorized'
    AND start_event.original_hash=sha256(convert_to(start_event.original,'UTF8'))
    AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
    AND e.original::jsonb @> jsonb_build_object('eventId',e.event_id,'deviceId',a.device_id,
      'authorId',a.employee_id,'startAuthorizationId',a.id,'versionId',a.order_version_id)
    AND start_event.original::jsonb @> jsonb_build_object('eventId',a.event_id,'deviceId',a.device_id,
      'authorId',a.employee_id,'startAuthorizationId',a.id,'versionId',a.order_version_id,'operationId',a.operation_id)" > "$state/handoff.json"
check_chief_output() {
  [[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='mixing_submitted'") == 1 ]]
  check_close queue-chief web-pack
  check_qc "$1" 1.2500
  [[ $(queue_database "SELECT count(*) FROM server_events q
    JOIN server_events r ON r.org_id=q.org_id AND r.event_id::text=q.original::jsonb->>'resultEventId'
    JOIN server_events c ON c.org_id=q.org_id AND c.event_id::text=q.original::jsonb->>'closeEventId'
    JOIN server_events h ON h.org_id=q.org_id AND h.event_id::text=q.original::jsonb->>'submissionEventId'
    JOIN physical_actions a ON (a.org_id,a.event_id)=(r.org_id,r.event_id)
    JOIN stock_movements m ON (m.org_id,m.action_id)=(a.org_id,a.action_id)
    WHERE q.org_id='$queue_org' AND q.kind='production_quality_decided' AND q.device_id IS NULL
      AND c.kind='operation_closed' AND r.kind='operation_result' AND h.kind='mixing_submitted'
      AND c.device_id IS NULL AND r.device_id IS NULL AND m.kind='output'
      AND q.original::jsonb @> jsonb_build_object('snapshot',h.original::jsonb->>'snapshot',
        'resultHash',encode(r.original_hash,'hex'),'closeHash',encode(c.original_hash,'hex'),
        'movementId',m.id,'positionId',m.position_id,'operationId','$critical_operation'::uuid)
      AND r.original::jsonb#>>'{payload,parameters,snapshot}'=h.original::jsonb->>'snapshot'
      AND c.original::jsonb->>'submissionEventId'=h.event_id::text
      AND NOT EXISTS (SELECT FROM reservations WHERE org_id=q.org_id AND position_id=m.position_id)") == 1 ]]
  check_mix_assignment
  check_device_approval
  [[ "$(card_state)" == "$original_card" ]]
  [[ $(input_sources) == "$original_inputs" ]]
}
restore_copy() {
  create_backup
  queue_db=$1
  export DATABASE_URL="${DATABASE_URL%/*}/$queue_db"
  docker exec "$database" createdb -U postgres "$queue_db"
  docker exec "$database" pg_restore --exit-on-error --single-transaction -U postgres -d "$queue_db" "$snapshot/database.dump"
}
output_digest() {
  submission_digest
  queue_database "SELECT jsonb_agg(jsonb_build_array(e,ep) ORDER BY e.event_id)
      FROM server_events e JOIN event_processing ep USING(event_id)
      WHERE e.org_id='$queue_org' AND e.kind IN ('operation_closed','operation_result','production_quality_decided');
    SELECT jsonb_agg(c ORDER BY request_id) FROM command_idempotency c WHERE org_id='$queue_org'
      AND operation IN ('operation_closed','production_quality_decided');
    SELECT jsonb_agg(s ORDER BY id) FROM security_audit s WHERE org_id='$queue_org'
      AND action IN ('operation_closed','production_quality_decided');
    SELECT jsonb_agg(a ORDER BY id) FROM start_authorizations a WHERE org_id='$queue_org';
    SELECT jsonb_build_array(l,u,h) FROM stock_movements m JOIN stock_positions p ON p.id=m.position_id
      JOIN lots l ON l.id=p.lot_id JOIN handling_units u ON u.id=p.handling_unit_id
      JOIN quality_holds h ON h.position_id=p.id WHERE m.org_id='$queue_org' AND m.kind='output' ORDER BY h.id"
}
(
  trap 'if [[ -n $server_pid ]]; then kill "$server_pid"; wait "$server_pid"; fi' EXIT
  start_server
  inputs_before_close=$(close_inputs)
  check_web_journal close "$state/pending.json" "$state/handoff.json"
  # Freeze the exact pending output and personal draft. Neither disposition replaces the other.
  kill "$server_pid"
  wait "$server_pid"
  server_pid=
  docker exec "$database" createdb -U postgres -T "$queue_db" mf_negative
  start_server
  check_web_journal positive "$state/pending.json" "$state/reuse.json"
  timeout -k 5s 45s adb shell am instrument -w -r -e class "$package.OrderRecipeEditorTest#selectProducedSuspension" \
    -e mfReuse "$(jq -sc 'add' "$state/operator-queue.json" "$state/reuse.json" | base64 -w 0)" \
    ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/reuse.txt"
  grep -Fxq 'OK (1 test)' "$state/reuse.txt"
  check_chief_output positive
  echo "T15 after QC: unchanged card=$source_card version=$source_version author and decision"
  echo 'T15 HTTPS API 35 → Chromium: source cluster, Android handoff → chief close → QC, one unreserved output'

  check_web_journal approve-reuse "$state/reuse.json" "$fixture" "$state/follow.json"
  competing=$(jq -er .competing.operationId "$state/follow.json")
  output=$(jq -er .positionId "$state/reuse.json")
  # Fork the exact approved selection before either writer. No second close, QC or browser setup.
  kill "$server_pid"
  wait "$server_pid"
  server_pid=
  docker exec "$database" createdb -U postgres -T "$queue_db" mf_damaged
  start_server
  # Only the competing authorization and its reservation may be added.
  unchanged() {
    queue_database "SELECT to_jsonb(o),to_jsonb(v),to_jsonb(d) FROM production_orders o
      JOIN production_order_versions v ON v.order_id=o.id JOIN order_decisions d ON d.order_id=o.id
      WHERE o.org_id='$queue_org' ORDER BY o.id,v.id,d.version_id,d.action;
      SELECT to_jsonb(a) FROM operation_assignments a WHERE org_id='$queue_org' ORDER BY operation_id,revision;
      SELECT to_jsonb(h) FROM quality_holds h WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(m) FROM stock_movements m WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(p) FROM stock_positions p WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(a),to_jsonb(r) FROM start_authorizations a LEFT JOIN reservations r ON r.authorization_id=a.id
        WHERE a.org_id='$queue_org' AND a.operation_id<>'$competing' ORDER BY a.id,r.id;
      SELECT to_jsonb(s) FROM security_audit s WHERE org_id='$queue_org'
        AND NOT (action='critical_start_authorized' AND detail->>'operationId'='$competing') ORDER BY id"
  }
  follow_start() {
    timeout -k 5s 60s adb shell am instrument -w -r -e class "$package.OrderRecipeEditorTest#approvedSuspensionStart" \
      -e mfFollowOn "$(jq -sc --argjson damage "$1" --arg phase "${2:-damage}" --arg positionId "$output" --arg proxyOrigin "$(jq -er .origin "$state/proxy-queue.json")" \
        'add + {$damage,$positionId,$proxyOrigin,$phase}' "$state/operator-queue.json" "$state/follow.json" "$state/pending.json" | base64 -w 0)" \
      ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/follow.txt"
    if ! grep -Fxq 'OK (1 test)' "$state/follow.txt"; then
      grep -E '^Material form (environment|profile) |^T15 output damage ' "$state/queue-proxy.log" | tail -15 >&2 || true
      return 1
    fi
  }
  follow_digest() {
    unchanged
    output_digest
    queue_database "SELECT to_jsonb(e),to_jsonb(ep) FROM server_events e JOIN event_processing ep USING(event_id)
        WHERE e.org_id='$queue_org' AND e.kind='production_recheck' ORDER BY e.event_id;
      SELECT to_jsonb(a) FROM physical_actions a WHERE org_id='$queue_org' ORDER BY action_id;
      SELECT to_jsonb(s) FROM security_audit s WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(c) FROM command_idempotency c WHERE org_id='$queue_org' AND operation IN ('critical_start','critical_start_confirm','production_recheck','material_consumed') ORDER BY actor_scope,operation,request_id"
  }
  reserve_and_restore() {
    before=$(unchanged)
    [[ -n "$before" ]]
    follow_start false "$2"
    [[ $(unchanged) == "$before" ]]
    [[ $(queue_database "SELECT count(*) FROM start_authorizations WHERE org_id='$queue_org'") == 2 ]]
    [[ $(queue_database "SELECT count(*) FROM reservations WHERE position_id='$output'") == 1 ]]
    [[ $(queue_database "SELECT count(*) FROM start_authorizations a JOIN reservations r ON r.authorization_id=a.id
        JOIN security_audit s ON s.org_id=a.org_id AND s.detail->>'startAuthorizationId'=a.id::text
        JOIN command_idempotency c ON c.org_id=a.org_id AND c.response->>'startAuthorizationId'=a.id::text
        WHERE a.operation_id='$competing' AND a.used_at IS NULL AND a.employee_id='$queue_operator' AND a.device_id='$participant'
          AND r.position_id='$output' AND r.quantity=1 AND r.remaining=1
          AND s.action='critical_start_authorized' AND s.actor_id=a.employee_id AND s.device_id=a.device_id
          AND c.operation='critical_start' AND c.response->'reservationIds'=jsonb_build_array(r.id)") == 1 ]]
    kill "$server_pid"
    wait "$server_pid"
    server_pid=
    reserved=$(follow_digest)
    [[ -n "$reserved" ]]
    restore_copy "$1"
    [[ $(follow_digest) == "$reserved" ]]
  }
  reserve_and_restore mf_reserved_restored original
  echo 'T15 Android: approved target 409 insufficient_quantity, one competing reserve, unchanged orders and stock, exact restore'
  queue_db=mf_damaged
  export DATABASE_URL="${DATABASE_URL%/*}/$queue_db"
  start_server
  node .github/checks/c2111-room-signal.mjs "$state/operator-queue.json" "$debug_ca" "$output" output > "$state/output.log" &
  room_pid=$!
  for attempt in {1..30}; do
    if grep -Fxq "web-pack $output 1 0 1" "$state/output.log"; then break; fi
    kill -0 "$room_pid"
    sleep 1
  done
  grep -Fxq "web-pack $output 1 0 1" "$state/output.log"
  damage_stock() {
    queue_database "SELECT to_jsonb(p) FROM stock_positions p WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(m) FROM stock_movements m WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(r) FROM reservations r WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(a) FROM start_authorizations a WHERE org_id='$queue_org' ORDER BY id;
      SELECT to_jsonb(e) FROM server_events e WHERE org_id='$queue_org' AND kind<>'quality_hold_recorded' ORDER BY event_id;
      SELECT to_jsonb(h) FROM quality_holds h WHERE org_id='$queue_org' AND reason<>'output_damage' ORDER BY id"
  }
  intact=$(damage_stock)
  [[ -n "$intact" ]]
  follow_start true
  wait "$room_pid"
  room_pid=
  grep -Fxq "web-pack $output 1 1 0" "$state/output.log"
  kill "$server_pid"
  wait "$server_pid"
  server_pid=
  [[ $(damage_stock) == "$intact" ]]
  check_chief_output positive
  [[ $(queue_database "SELECT count(*) FROM active_quality_holds WHERE org_id='$queue_org' AND position_id='$output' AND reason='output_damage'") == 1 ]]
  [[ $(queue_database "SELECT count(*) FROM server_events e JOIN event_processing ep USING(event_id)
      JOIN quality_holds h ON (h.org_id,h.id)=(e.org_id,e.event_id)
      JOIN stock_positions p ON (p.org_id,p.id)=(h.org_id,h.position_id)
      JOIN lots l ON (l.org_id,l.id,l.created_event_id)=(p.org_id,p.lot_id,e.dependency_id)
      JOIN command_idempotency c ON (c.org_id,c.operation,c.request_id)=(e.org_id,e.kind,e.event_id)
      JOIN security_audit s ON s.org_id=e.org_id AND s.action=e.kind AND s.detail->>'eventId'=e.event_id::text
      WHERE e.org_id='$queue_org' AND e.kind='quality_hold_recorded' AND ep.status='applied' AND p.id='$output'
        AND e.author_id='$queue_operator' AND e.device_id='$participant' AND h.reason='output_damage'
        AND c.response=jsonb_build_object('eventId',e.event_id,'processingStatus','applied')
        AND e.original_hash=sha256(convert_to(e.original,'UTF8')) AND e.original::jsonb->>'occurredAt' IS NOT NULL
        AND e.original::jsonb->'payload' @> jsonb_build_object('positionId',p.id,'lotId',l.id,'locationId',p.location_id,
          'handlingUnitId',p.handling_unit_id,'unit','kg','quantity','1','reason','Трещина корпуса')") == 1 ]]
  damage_digest() {
    follow_digest
    damage_stock
    queue_database "SELECT to_jsonb(e),to_jsonb(ep),to_jsonb(c) FROM server_events e JOIN event_processing ep USING(event_id)
      JOIN command_idempotency c ON (c.org_id,c.operation,c.request_id)=(e.org_id,e.kind,e.event_id)
      WHERE e.org_id='$queue_org' AND e.kind='quality_hold_recorded' ORDER BY e.event_id"
  }
  damaged=$(damage_digest)
  restore_copy mf_damaged_restored
  [[ $(damage_digest) == "$damaged" ]]
  grep -Fxq 'T15 output damage 200 dropped' "$state/queue-proxy.log"
  echo 'T15 Android damage UI: lost ACK, denied without POST, same-key retry, A5.8 critical, 1 kg isolated, 409 quality_restricted, unchanged positive QC and stock, exact restore'

  queue_db=mf_negative
  export DATABASE_URL="${DATABASE_URL%/*}/$queue_db"
  export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL%/*}/$queue_db"
  start_server
  check_web_journal negative "$state/pending.json" "$state/reuse.json" "$fixture" "$state/rejected.json"
  kill "$server_pid"
  wait "$server_pid"
  server_pid=
  check_chief_output negative
  [[ $(queue_database "SELECT count(*) FROM start_authorizations WHERE org_id='$queue_org'") == 1 ]]
  [[ $(queue_database "SELECT count(*) FROM security_audit s JOIN server_events q
      ON q.org_id=s.org_id AND q.author_id=s.actor_id AND q.event_id::text=s.detail->>'eventId'
      JOIN event_processing ep ON ep.event_id=q.event_id AND ep.status='applied'
      JOIN active_quality_holds h ON h.org_id=q.org_id AND h.position_id::text=q.original::jsonb->>'positionId'
      WHERE s.org_id='$queue_org' AND s.action=q.kind AND q.kind='production_quality_decided'
        AND h.reason='production_negative'") == 1 ]]
  rejected=$(output_digest)
  restore_copy mf_negative_restored
  [[ $(output_digest) == "$rejected" ]]
  check_chief_output negative
  [[ $(queue_database "SELECT count(*) FROM active_quality_holds WHERE org_id='$queue_org' AND reason='production_negative'") == 1 ]]
  echo 'T15 negative restore: same originals, lot, hold, receipts, audit, starts, inputs and one output'

  export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL%/*}/$queue_db"
  start_server
  follow_start false blocked
  grep -Fxq 'T15 restricted scan 404 dropped' "$state/queue-proxy.log"
  check_web_journal recheck "$state/pending.json" "$state/rejected.json" "$state/rechecked.json"
  [[ $(output_digest) == "$rejected" ]]
  [[ $(queue_database "SELECT count(*) FROM production_quality_history WHERE org_id='$queue_org'
    AND source->>'positionId'='$output' AND step=8 AND body->>'conclusion'='positive'") == 1 ]]
  check_web_journal approve-reuse "$state/rechecked.json" "$fixture" "$state/follow.json"
  competing=$(jq -er .competing.operationId "$state/follow.json")
  reserve_and_restore mf_rechecked_restored released
  echo 'T15 API 35: restricted scan reloaded, exact released package reserved once, replay and restore'

  export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL%/*}/$queue_db"
  start_server
  follow_start false draw
  kill "$server_pid"
  wait "$server_pid"
  server_pid=
  version=$(jq -er .competing.versionId "$state/follow.json")
  order=$(jq -er .competing.orderId "$state/follow.json")
  [[ $(queue_database "SELECT count(*),sum(quantity),count(*) FILTER (WHERE kind='output' AND quantity=1)
    FROM stock_movements WHERE org_id='$queue_org' AND position_id='$output'") == '2|0|1' ]]
  [[ $(queue_database "SELECT count(*) FROM reservations r
    JOIN start_authorizations a ON (a.org_id,a.id)=(r.org_id,r.authorization_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
    JOIN stock_movements m ON (m.org_id,m.position_id,m.reservation_id)=(p.org_id,p.id,r.id)
    JOIN physical_actions pa ON (pa.org_id,pa.action_id)=(m.org_id,m.action_id)
    JOIN server_events e ON (e.org_id,e.event_id)=(pa.org_id,pa.event_id)
    JOIN event_processing ep ON ep.event_id=e.event_id AND ep.status='applied'
    JOIN command_idempotency k ON k.org_id=a.org_id AND k.operation='critical_start_confirm'
      AND k.response->>'startAuthorizationId'=a.id::text AND (k.response->>'startedAt')::timestamptz=a.used_at
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind AND c.request_id::text=e.original::jsonb->>'requestId'
    JOIN security_audit s ON s.org_id=e.org_id AND s.action=e.kind AND s.detail->>'eventId'=e.event_id::text
    WHERE a.org_id='$queue_org' AND a.operation_id='$competing' AND a.order_id='$order' AND a.order_version_id='$version'
      AND a.employee_id='$queue_operator' AND a.device_id='$participant' AND a.max_quantity=1 AND a.unit='kg'
      AND p.id='$output' AND p.physical_quantity=0 AND r.quantity=1 AND r.remaining=0
      AND m.kind='consumption' AND m.quantity=-1 AND m.consumed_at>=a.used_at
      AND e.kind='material_consumed' AND e.author_id=a.employee_id AND e.device_id=a.device_id
      AND e.original_hash=sha256(convert_to(e.original,'UTF8')) AND s.actor_id=e.author_id AND s.device_id=e.device_id
      AND c.status_code=201 AND c.response->>'eventId'=e.event_id::text AND c.response->>'reservedRemaining'='0'
      AND e.original::jsonb->'payload' @> jsonb_build_object('positionId',p.id,'lotId',p.lot_id,'handlingUnitId',p.handling_unit_id,
        'operationId',a.operation_id,'versionId',a.order_version_id,'startAuthorizationId',a.id,'reservationId',r.id,
        'quantity','1','unit','kg','movementId',m.id,'physicalActionId',pa.action_id)") == 1 ]]
  [[ $(queue_database "SELECT original FROM server_events WHERE org_id='$queue_org' AND kind='mixing_submitted'") == "$(cat "$state/handoff.json")" ]]
  spent=$(follow_digest)
  [[ -n "$spent" ]]
  restore_copy mf_consumed_restored
  [[ $(follow_digest) == "$spent" ]]
  export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL%/*}/$queue_db"
  start_server
  follow_start false retry
  [[ $(follow_digest) == "$spent" ]]
  echo 'T15 API 35: fresh start, web-pack 1 kg consumed once, lost ACK, restored Vault retry, unchanged ledger'
)
docker stop "$database" >/dev/null
database="$database-submission"
start_database
target_cluster=$(queue_database "SELECT system_identifier FROM pg_control_system()")
[[ -n "$source_cluster" && -n "$target_cluster" && "$target_cluster" != "$source_cluster" ]]
docker cp "$state/submission" "$database:/tmp/submission"
docker exec -i "$database" bash -s -- verify /tmp/submission < scripts/c13-server-backup.sh
docker exec "$database" pg_restore --exit-on-error --single-transaction -U postgres -d "$queue_db" /tmp/submission/database.dump
node server/dist/admin.js migrate
[[ $(queue_database "SELECT sync_epoch FROM app_installation WHERE environment='test'") == "$old_epoch" ]]
[[ -n "$installation" && $(queue_database "SELECT id FROM app_installation WHERE environment='test'") == "$installation" ]]
[[ $(submission_digest) == "$submitted" ]]
[[ $(queue_database "SELECT original FROM server_events WHERE org_id='$queue_org' AND kind='mixing_submitted'") == "$(cat "$state/handoff.json")" ]]
[[ $(request_snapshot) == "$saved_requests" ]]
echo "Material requests: existing receipts unchanged across cluster restore (before R3-R8 request)"
rotate_epoch
start_server
echo "T09 submission: source stopped, verified restore on a distinct cluster, original events and accounting preserved, new epoch"
check_remaining submission 2
check_web_journal submitted
[[ $(submission_digest) == "$submitted" ]]
echo "T09 submission: original receipt recovered, same events, audit, stock and reservations"
[[ "$before_submission" == "$(batch_state)" ]]
[[ "$before_journal" == "$(queue_stock_digest)" ]]
[[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='mixing_submitted'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM server_events e JOIN event_processing ep USING(event_id)
  JOIN start_authorizations a ON a.org_id=e.org_id AND a.id::text=e.original::jsonb->>'startAuthorizationId'
  JOIN security_audit s ON s.org_id=e.org_id AND s.detail->>'eventId'=e.event_id::text
  WHERE e.org_id='$queue_org' AND e.author_id='$queue_operator' AND e.kind='mixing_submitted'
    AND ep.status='applied' AND a.operation_id='$critical_operation' AND a.used_at IS NOT NULL
    AND a.order_version_id::text=e.original::jsonb->>'versionId' AND s.action=e.kind AND s.actor_id=e.author_id
    AND jsonb_array_length(e.original::jsonb->'readings')=5 AND jsonb_array_length(e.original::jsonb->'latestDrawIds')=2
    AND e.original_hash=sha256(convert_to(e.original,'UTF8'))") == 1 ]]
echo "Android HTTPS: explicit submission, lost receipt recovered manually, one applied event, open operation, stock unchanged"
[[ $(queue_database "SELECT count(DISTINCT l.item_id)=2 AND sum(r.remaining)=0.474999999999999999
  FROM reservations r JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
  JOIN lots l ON (l.org_id,l.id)=(p.org_id,p.lot_id)
  WHERE r.org_id='$queue_org'") == t ]]
echo "Partial SQL: one additional movement -0.125000000000000001 kg, 0.474999999999999999 reserved, 1 kg available"
# Only B changes. Project the expected debit onto the pre-command rows, preserving every other field.
journal_state() {
  local debit=$1
  queue_database "SELECT to_jsonb(o) FROM operations o WHERE org_id='$queue_org' AND id='$critical_operation';
    SELECT to_jsonb(e),to_jsonb(ep) FROM server_events e JOIN event_processing ep USING(event_id)
      WHERE e.org_id='$queue_org' AND kind='mixing_submitted';
    SELECT to_jsonb(c) FROM command_idempotency c WHERE org_id='$queue_org' AND operation='mixing_submitted';
    SELECT to_jsonb(s) FROM security_audit s WHERE org_id='$queue_org' AND action='mixing_submitted';
    SELECT to_jsonb(p) || jsonb_build_object('physical_quantity',trim_scale(p.physical_quantity-
      CASE WHEN p.id='$position_b' THEN $debit ELSE 0 END))
      FROM stock_positions p WHERE p.org_id='$queue_org' ORDER BY p.id;
    SELECT to_jsonb(r) || jsonb_build_object('remaining',trim_scale(r.remaining-
      CASE WHEN r.position_id='$position_b' THEN $debit ELSE 0 END))
      FROM reservations r WHERE r.org_id='$queue_org' ORDER BY r.id;
    SELECT to_jsonb(m) FROM stock_movements m WHERE org_id='$queue_org'
      AND NOT (position_id='$position_b' AND kind='consumption' AND quantity=-0.1) ORDER BY id"
}
position_b=$(queue_database "SELECT p.id FROM stock_positions p JOIN handling_units u ON (u.org_id,u.id)=(p.org_id,p.handling_unit_id)
  JOIN warehouse_transfer_receipts w ON (w.org_id,w.position_id)=(p.org_id,p.id)
  WHERE p.org_id='$queue_org' AND u.code='Android mix B'")
queue_database "SELECT original FROM server_events WHERE org_id='$queue_org' AND kind='mixing_submitted'" > "$state/submitted.json"
previous_b=$(queue_database "SELECT a.event_id FROM stock_movements m JOIN physical_actions a USING(org_id,action_id)
  WHERE m.org_id='$queue_org' AND m.position_id='$position_b' AND m.kind='consumption'")
expected_journal=$(journal_state 0.1)
run_remaining_ui post:extraDraw
extra_draw=$(queue_database "SELECT e.event_id FROM stock_movements m JOIN physical_actions a USING(org_id,action_id)
  JOIN server_events e USING(org_id,event_id) JOIN event_processing ep USING(event_id)
  JOIN reservations r ON (r.org_id,r.id,r.position_id)=(m.org_id,m.reservation_id,m.position_id)
  JOIN security_audit s ON s.org_id=e.org_id AND s.detail->>'eventId'=e.event_id::text
  WHERE m.org_id='$queue_org' AND m.position_id='$position_b' AND m.kind='consumption' AND m.quantity=-0.1
    AND r.remaining=0.374999999999999999 AND e.kind='material_consumed' AND ep.status='applied'
    AND e.author_id='$queue_operator' AND s.actor_id=e.author_id AND s.action=e.kind")
[[ $extra_draw =~ ^[0-9a-f-]{36}$ ]]
after_draw=$(batch_state)
stock_after_draw=$(queue_stock_digest)
for phase in extraDraw reconfirm newReading; do
  confirmations=3
  if [[ $phase == extraDraw ]]; then confirmations=2; else run_remaining_ui "post:$phase"; fi
  before_reads=$(submission_digest)
  check_remaining "$phase" "$confirmations" 3
  check_web_journal "$phase" "$state/submitted.json" "$previous_b" "$extra_draw"
  [[ $(submission_digest) == "$before_reads" && $(journal_state 0) == "$expected_journal" ]]
  [[ $(batch_state) == "$after_draw" && $(queue_stock_digest) == "$stock_after_draw" ]]
  echo "T09 HTTPS $phase: API 35 + Chromium refreshed, original submission/receipt/audit, one B debit -0.1 kg, physical 1.374999999999999999, reserved 0.374999999999999999"
done
inputs_before_close=$(close_inputs)
# This UI phase resubmits the edited batch before the master closes it. Keep revision 1 immutable.
run_remaining_ui close
[[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='mixing_submitted'") == 2 ]]
[[ $(queue_database "SELECT count(*) FROM server_events h JOIN server_events c
    ON c.org_id=h.org_id AND c.original::jsonb->>'submissionEventId'=h.event_id::text
    WHERE h.org_id='$queue_org' AND h.kind='mixing_submitted' AND h.original::jsonb->>'revision'='2'
      AND h.original::jsonb->>'operationId'='$critical_operation' AND h.author_id='$queue_operator'
      AND h.original_hash=sha256(convert_to(h.original,'UTF8')) AND c.kind='operation_closed'") == 1 ]]
check_close queue-master master-pack
run_remaining_ui replayClose
check_close queue-master master-pack
run_remaining_ui qc
run_remaining_ui replayQc
check_close queue-master master-pack
check_qc negative 1.3500
# Reuse the approved device and the published card + draft saved by Chromium.
timeout -k 5s 120s adb shell am instrument -w -r -e class ru.productionmf.v2.LivePreparationCardTest \
  -e mfRecipeFixture "$(base64 -w 0 "$state/proxy-queue.json")" \
  ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/recipe-card.txt"
grep -Fxq 'OK (1 test)' "$state/recipe-card.txt"
# Include the already received position and all reservations during revision, approval and demand reads.
before_order=$(order_stock)
# Reopen the same technologist session before the next fixture clears the emulator profile.
form_start=$(wc -l < "$state/queue-proxy.log")
form_status=0
timeout -k 5s 120s adb shell am instrument -w -r -e class ru.productionmf.v2.LivePreparationOrderTest \
  -e mfRecipeOrder "$(base64 -w 0 "$state/proxy-queue.json")" ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/recipe-order.txt" || form_status=$?
awk -v start="$form_start" 'NR > start && /^Material form /' "$state/queue-proxy.log" | tee "$state/form-http.txt"
if ((form_status)); then exit "$form_status"; fi
grep -Fxq 'OK (1 test)' "$state/recipe-order.txt"
grep -q 'materialForm=after .*submit=1' "$state/recipe-order.txt"
awk '$3=="request" && $4=="GET" && $5==404 {missing=1}
     $3=="request" && $4=="POST" && $5=="start" {if (!missing) exit 1; posts++}
     $3=="request" && $4=="POST" && $5==201 {accepted=1}
     $3=="request" && $4=="GET" && $5==200 && accepted {readback=1}
     END {if (posts!=1 || !readback) exit 1}' "$state/form-http.txt"
[[ "$before_order" == "$(order_stock)" ]]
echo "Android order: stale demand refused, approved revision supplies six lines to supervisor request, positions/movements/reservations/transfers unchanged"
check_web_journal dispatch "$state/dispatch.json"
check_shortfall() {
  local before
  before=$(order_stock)
  check_web_journal "$1" "$state/dispatch.json"
  [[ "$before" == "$(order_stock)" ]]
  echo "R3-60 $1: shortfall read left positions, movements, reservations and transfers unchanged"
}
check_shortfall sent
# Keep the master's approved session. Only the transfer ID comes from the Chromium receipt.
dispatch_id=$(jq -er .transferId "$state/dispatch.json")
[[ $dispatch_id =~ ^[0-9a-f-]{36}$ ]]
receipt_keys() {
  awk -v id="$dispatch_id" '$1 == id {print $2}' "$state/receipt-keys"
}
receive_package() {
  local status=0 suite=LiveTransferReceiptTest
  if [[ $1 == damage ]]; then suite=LiveTransferDamageTest; fi
  timeout -k 5s 90s adb shell am instrument -w -r -e class "ru.productionmf.v2.$suite" \
    -e mfDispatch "$dispatch_id" "${@:2}" -e mfPhase "$1" \
    ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/receive-$1.txt" || status=$?
  if ((status == 0)); then grep -Fxq 'OK (1 test)' "$state/receive-$1.txt" || status=$?; fi
  if ((status != 0)); then
    echo "R3-60 $1 exit=$status"
    queue_window_log
    if [[ -f $state/room.log ]]; then cat "$state/room.log"; fi
    queue_database "SELECT 'R3-60',r.position_id,p.physical_quantity,
      (SELECT sum(quantity) FROM received_damage WHERE position_id=p.id AND writeoff_id IS NULL),
      (SELECT count(*) FROM stock_movements WHERE position_id=p.id)
      FROM warehouse_transfer_receipts r JOIN stock_positions p ON (p.org_id,p.id)=(r.org_id,r.position_id)
      WHERE r.org_id='$queue_org' AND r.transfer_id='$dispatch_id'" || echo 'R3-60 diagnostic SQL unavailable'
    return "$status"
  fi
}
before_receipt=$(queue_stock_digest)
receive_package first
receipt_key=$(receipt_keys)
[[ $receipt_key =~ ^[0-9a-f-]{36}$ ]]
[[ "$before_receipt" == "$(queue_stock_digest)" ]]
# Match the dispatched package to the applied credit, independently of the Android queue labels.
[[ $(queue_database "SELECT count(*) FROM transfers t
  JOIN physical_actions a ON (a.org_id,a.action_id)=(t.org_id,t.id)
  JOIN warehouse_transfer_receipts r ON (r.org_id,r.transfer_id)=(t.org_id,t.id)
  JOIN server_events e ON (e.org_id,e.event_id,e.dependency_id)=(r.org_id,r.action_id,a.event_id)
  JOIN event_processing ep ON ep.event_id=e.event_id
  JOIN employees receiver ON (receiver.org_id,receiver.id)=(e.org_id,e.author_id)
  JOIN stock_positions sent ON (sent.org_id,sent.id)=(t.org_id,t.source_position_id)
  JOIN stock_positions placed ON (placed.org_id,placed.id)=(r.org_id,r.position_id)
  JOIN locations l ON (l.org_id,l.id)=(placed.org_id,placed.location_id)
  JOIN stock_movements m ON (m.org_id,m.action_id,m.position_id)=(r.org_id,r.action_id,r.position_id)
  WHERE t.org_id='$queue_org' AND t.id='$dispatch_id' AND r.action_id='$receipt_key'
    AND e.kind='warehouse_transfer_receipt' AND ep.status='applied' AND receiver.login='queue-master'
    AND e.original::jsonb->'payload'=jsonb_build_object('transferId',t.id,'operationId',t.operation_id,'locationId',l.id,
      'quantity','58','damagedQuantity','5','damageDescription','Разрыв')
    AND length(e.original::jsonb->>'deviceSignature')>0
    AND (placed.lot_id,placed.handling_unit_id)=(sent.lot_id,sent.handling_unit_id)
    AND l.workshop_id=t.destination_workshop_id AND l.code='Android mix' AND sent.physical_quantity=0
    AND m.kind='warehouse_transfer_receipt' AND t.sent_quantity=60 AND m.quantity=58
    AND placed.physical_quantity=58 AND NOT EXISTS (
      SELECT FROM reservations x WHERE x.org_id=placed.org_id AND x.position_id=placed.id)") == 1 ]]
check_shortfall received
after_receipt=$(order_stock)
check_web_journal repick "$state/dispatch.json"
[[ "$after_receipt" == "$(order_stock)" ]]
echo "R3-60: reopening the warehouse request and picking left positions, movements, reservations and transfers unchanged"
receive_package replay -e mfReceiptKey "$receipt_key"
[[ $(receipt_keys) == "$receipt_key"$'\n'"$receipt_key" ]]
[[ "$after_receipt" == "$(order_stock)" ]]
[[ $(queue_database "SELECT count(*) FROM stock_movements m JOIN stock_positions p
  ON (p.org_id,p.id)=(m.org_id,m.position_id) JOIN handling_units h
  ON (h.org_id,h.id)=(p.org_id,p.handling_unit_id)
  WHERE m.org_id='$queue_org' AND h.code='R3-60' AND m.kind='warehouse_transfer_receipt'") == 1 ]]
echo "R3-60 Android: master accepted Chromium dispatch via UI, one +58 g credit, 2 unresolved, 5 isolated, stock unchanged on same-key replay"
# Wait for the scoped QA reader to observe each state before allowing the next writer.
node .github/checks/c2111-room-signal.mjs "$state/operator-queue.json" "$debug_ca" "$receipt_key" > "$state/room.log" &
room_pid=$!
await_room() {
  for attempt in {1..30}; do
    if grep -q " $1$" "$state/room.log"; then return; fi
    kill -0 "$room_pid" || break
    sleep 1
  done
  cat "$state/room.log"
  return 1
}
await_room '58 5 53'
receive_package damage
await_room '58 8 50'
mapfile -t damage_keys < <(awk '$1 == "damage" {print $2}' "$state/receipt-keys")
[[ ${#damage_keys[@]} == 2 && ${damage_keys[0]} =~ ^[0-9a-f-]{36}$ && ${damage_keys[0]} == "${damage_keys[1]}" ]]
check_web_journal damage
wait "$room_pid"
room_pid=
cat "$state/room.log"
grep -q ' 55 5 50$' "$state/room.log"
[[ $(queue_database "SELECT count(*) FROM warehouse_transfer_receipts r JOIN stock_positions p
  ON (p.org_id,p.id)=(r.org_id,r.position_id)
  WHERE r.action_id='$receipt_key' AND p.physical_quantity=55
    AND (SELECT sum(quantity) FROM stock_movements WHERE position_id=p.id)=55
    AND (SELECT sum(quantity) FROM received_damage WHERE position_id=p.id AND writeoff_id IS NULL)=5
    AND (SELECT count(*) FROM stock_movements WHERE position_id=p.id AND kind='writeoff' AND quantity=-3)=1") == 1 ]]
room_org=$queue_org
room_evidence() {
  queue_database "WITH target AS (
    SELECT * FROM warehouse_transfer_receipts WHERE org_id='$room_org' AND action_id='$receipt_key'
  ), facts AS (
    SELECT e.*,ep.status FROM server_events e JOIN event_processing ep USING(event_id)
    JOIN target t ON t.org_id=e.org_id WHERE e.event_id=t.action_id OR e.event_id='${damage_keys[0]}'
      OR (e.kind='quality_decided' AND e.dependency_id='${damage_keys[0]}')
  )
  SELECT jsonb_build_array(
    (SELECT to_jsonb(t) FROM target t),
    (SELECT jsonb_agg(f ORDER BY event_id) FROM facts f),
    (SELECT jsonb_agg(c ORDER BY request_id) FROM command_idempotency c JOIN facts f
      ON (c.org_id,c.operation,c.request_id)=(f.org_id,f.kind,f.event_id)),
    (SELECT jsonb_agg(s ORDER BY s.id) FROM security_audit s JOIN facts f
      ON (s.org_id,s.actor_id,s.detail->>'eventId')=(f.org_id,f.author_id,f.event_id::text)
        AND s.device_id IS NOT DISTINCT FROM f.device_id
        AND s.action IN (f.kind,'warehouse_transfer_receipt_received','warehouse_transfer_receipt_applied')),
    (SELECT jsonb_agg(d ORDER BY hold_id) FROM received_damage d JOIN target USING(org_id,position_id)),
    (SELECT jsonb_agg(m ORDER BY m.id) FROM stock_movements m JOIN target USING(org_id,position_id)),
    (SELECT to_jsonb(p) FROM stock_positions p JOIN target t ON (p.org_id,p.id)=(t.org_id,t.position_id)))"
}
room_before=$(room_evidence)
jq -e 'map(length) | .[1:6] == [3,2,4,2,2] and .[6]>0' <<< "$room_before" >/dev/null
# A5.13. Pin synthetic dispatch IDs to deliver the confirmations first.
IFS='|' read -r delayed dependency late applied conflict missed unit position < <(
  queue_database "SELECT gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),
    gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid()")
receipt_signal() {
  timeout -k 5s 110s adb shell am instrument -w -r -e class "$package.ServerFlowTest#delayedDispatch" \
    -e mfDirect "$WEB_ORIGIN" -e mfTemplate "$dispatch_id" -e mfDelayed "$delayed" \
    -e mfDependency "$dependency" -e mfLate "$late" -e mfApplied "$applied" \
    -e mfConflict "$conflict" -e mfMissed "$missed" -e mfPhase "$1" \
    ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/receipt-$1.txt"
  grep -Fxq 'OK (1 test)' "$state/receipt-$1.txt"
}
receipt_sources() {
  queue_database "SELECT event_id,author_id,device_id,encode(original_hash,'hex'),encode(sha256(convert_to(original,'UTF8')),'hex')
    FROM server_events WHERE event_id IN ('$applied','$conflict','$missed') ORDER BY event_id"
}
receipt_signal live &
live_pid=$!
for attempt in {1..75}; do
  [[ $(queue_database "SELECT count(*) FROM event_processing WHERE status='waiting_dependency'
    AND event_id IN ('$applied','$conflict','$missed')") == 3 ]] && break
  kill -0 "$live_pid" || break
  sleep 1
done
sources=$(receipt_sources)
[[ $(wc -l <<< "$sources") == 3 ]]
import_dispatch() {
  queue_database "INSERT INTO server_events (org_id,event_id,author_id,kind,original,original_hash,scope_revision)
    SELECT t.org_id,'$1',e.author_id,'warehouse_dispatch',src,sha256(convert_to(src,'UTF8')),0
    FROM transfers t JOIN physical_actions a ON (a.org_id,a.action_id)=(t.org_id,t.id)
    JOIN server_events e USING(event_id)
    CROSS JOIN (SELECT json_build_object('type','warehouse_dispatch','eventId','$1')::text AS src) f
    WHERE t.id='$dispatch_id';
    INSERT INTO event_processing (event_id,status) VALUES ('$1','applied');
    $2"
}
# queue_database runs the whole SQL command in one transaction.
import_dispatch "$dependency" "
  INSERT INTO handling_units (org_id,id,lot_id,code,kind)
    SELECT t.org_id,'$unit',p.lot_id,'A513','package' FROM transfers t JOIN stock_positions p
    ON p.id=t.source_position_id WHERE t.id='$dispatch_id';
  INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
    SELECT t.org_id,'$position',p.lot_id,'$unit',p.location_id,0 FROM transfers t JOIN stock_positions p
    ON p.id=t.source_position_id WHERE t.id='$dispatch_id';
  INSERT INTO physical_actions (org_id,action_id,event_id,input_hash)
    SELECT org_id,'$delayed',event_id,original_hash FROM server_events WHERE event_id='$dependency';
  INSERT INTO stock_movements (org_id,id,position_id,action_id,kind,quantity,dispatched_at)
    VALUES ('$queue_org',gen_random_uuid(),'$position','$delayed','warehouse_dispatch',-4,statement_timestamp());
  INSERT INTO transfers (org_id,id,operation_id,source_position_id,destination_workshop_id,sent_quantity,dispatched_at)
    SELECT org_id,'$delayed',operation_id,'$position',destination_workshop_id,4,statement_timestamp()
    FROM transfers WHERE id='$dispatch_id';"
wait "$live_pid"
# A5.12: restart with a synthetic interval while only the missed receipt is waiting.
kill "$server_pid"
wait "$server_pid"
server_pid=
RECEIPT_WARNING_SECONDS=1 start_server
master_warning() {
  timeout -k 5s 110s adb shell am instrument -w -r -e class "$package.ReceiptWarningTest#masterQueue" \
    -e mfDirect "$WEB_ORIGIN" -e mfWarning "$1" \
    ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/warning-$1.txt"
  grep -Fxq 'OK (1 test)' "$state/warning-$1.txt"
  echo "A5.12 $1: initial and refreshed queue checked, Activity closed before WifiApi"
}
master_warning pending
# No model running. A different dispatch identity cannot satisfy the third transfer.
import_dispatch "$late" ""
for attempt in {1..20}; do
  [[ $(queue_database "SELECT status FROM event_processing WHERE event_id='$missed'") == conflict ]] && break
  sleep 1
done
[[ $(queue_database "SELECT reason_code FROM event_processing WHERE event_id='$missed'") == transfer_mismatch ]]
receipt_signal reconnect
master_warning resolved
echo "A5.12 API 35: one workshop warning after restart, absent after conflict"
[[ "$(receipt_sources)" == "$sources" ]]
[[ $(queue_database "SELECT count(*),sum(quantity) FROM stock_movements
  WHERE action_id IN ('$applied','$conflict','$missed') AND kind='warehouse_transfer_receipt'") == '1|4' ]]
echo "A5.13 API 35: receipt signal, HTTPS applied/conflict, missed conflict recovered, sources intact, one +4"
preparation_case preparationInput
echo "Preparation input: same request after lost 201, one applied observation and audit, stock unchanged"
check_consumption preparation 1 'Android mix' 18 18 0 2

# Both POST variants use the original command namespace. Match each event to its own key.
# Require one applied source and one supplement before comparing their full rows.
observation_digest() {
  queue_database "SELECT encode(sha256(convert_to(
    jsonb_agg(jsonb_build_array(e,ep,c,s) ORDER BY e.event_id)::text,'UTF8')),'hex')
    FROM server_events e JOIN event_processing ep USING(event_id)
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation='component_preparation_recorded'
      AND c.actor_scope=e.author_id::text||':'||e.device_id::text AND c.request_id::text=e.original::jsonb->>'requestId'
    JOIN security_audit s ON s.org_id=e.org_id AND s.action=e.kind AND s.detail->>'eventId'=e.event_id::text
    WHERE e.org_id='$queue_org' AND e.kind IN ('component_preparation_recorded','preparation_mode_added') AND e.author_id='$queue_operator'
      AND e.original::jsonb->>'operationId'='$critical_operation' AND ep.status='applied'
      AND e.original_hash=sha256(convert_to(e.original,'UTF8')) AND s.actor_id=e.author_id
      AND c.status_code=201 AND c.response->>'eventId'=e.event_id::text
      AND c.response->>'authorId'=e.author_id::text AND c.response->>'operationId'='$critical_operation'
      AND (c.response-'receivedAt')=s.detail AND e.original::jsonb @> s.detail
      AND s.device_id=e.device_id AND e.original::jsonb->>'deviceId'=e.device_id::text
    HAVING count(*)=2 AND count(DISTINCT e.kind)=2
      AND count(*) FILTER (WHERE e.kind='preparation_mode_added'
        AND e.original::jsonb#>>'{payload,mode}'='42 °C'
        AND e.original::jsonb#>>'{payload,stepNumber}'='2'
        AND c.response->>'stepNumber'='2'
        AND EXISTS (SELECT 1 FROM server_events src WHERE src.org_id=e.org_id
          AND src.kind='component_preparation_recorded' AND src.author_id=e.author_id
          AND src.event_id::text=c.response->>'observationEventId'
          AND src.event_id::text=e.original::jsonb#>>'{payload,observationEventId}'
          AND src.original::jsonb->>'itemId'=c.response->>'itemId'
          AND src.original::jsonb->>'startAuthorizationId'=c.response->>'startAuthorizationId'
          AND src.original::jsonb->>'versionId'=c.response->>'versionId'
          AND src.original::jsonb#>'{payload,steps,1}'='{\"type\":\"Сушка\"}'::jsonb))=1"
}
# The proxy dropped the committed 201. Keep its probe and the emulator's pending Vault intact.
preparation_digest() {
  queue_database "SELECT encode(sha256(convert_to(jsonb_build_array(
    e.event_id,e.author_id,e.device_id,e.original,c.request_id,c.response,m.id,m.quantity,
    m.position_id,m.reservation_id,r.remaining,p.physical_quantity,s.id)::text,'UTF8')),'hex')
    FROM server_events e JOIN event_processing ep USING (event_id)
    JOIN physical_actions f USING (org_id,event_id)
    JOIN stock_movements m USING (org_id,action_id)
    JOIN reservations r ON (r.org_id,r.id,r.position_id)=(m.org_id,m.reservation_id,m.position_id)
    JOIN stock_positions p ON (p.org_id,p.id)=(m.org_id,m.position_id)
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.request_id::text=e.original::jsonb->>'requestId'
    JOIN security_audit s ON s.org_id=e.org_id AND s.detail->>'eventId'=e.event_id::text
    WHERE e.org_id='$queue_org' AND e.author_id='$queue_operator' AND e.kind='material_consumed'
      AND ep.status='applied' AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND c.operation=e.kind AND c.status_code=201 AND c.response->>'movementId'=m.id::text
      AND s.action=e.kind AND s.actor_id=e.author_id AND m.kind='consumption'"
}
kill "$server_pid"
wait "$server_pid"
server_pid=
old_epoch=$(queue_database "SELECT sync_epoch FROM app_installation WHERE environment='test'")
observation=$(observation_digest)
stock_at_backup=$(order_stock)
[[ $observation =~ ^[0-9a-f]{64}$ ]]
before_restore=$(preparation_digest)
[[ $before_restore =~ ^[0-9a-f]{64}$ ]]
create_backup
# Only this later backup includes the supervisor request made after the cluster change.
jq -e --slurpfile sent "$state/dispatch.json" 'any(.[]; .operation_id == $sent[0].operationId and
  .order_id == $sent[0].orderId and .order_version_id == $sent[0].versionId and (.materials | length) == 6)' <<< "$saved_requests" >/dev/null
queue_db=mf_android_restored
docker exec "$database" createdb -U postgres "$queue_db"
docker exec "$database" pg_restore --exit-on-error --single-transaction -U postgres -d "$queue_db" "$snapshot/database.dump"
export DATABASE_URL="${DATABASE_URL%/*}/$queue_db"
export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL%/*}/$queue_db"
node server/dist/admin.js migrate
[[ $(queue_database "SELECT sync_epoch FROM app_installation WHERE environment='test'") == "$old_epoch" ]]
[[ $(preparation_digest) == "$before_restore" ]]
[[ $(observation_digest) == "$observation" ]]
[[ $(order_stock) == "$stock_at_backup" ]]
[[ $(room_evidence) == "$room_before" ]]
echo 'R3-60 restore: receipt, three originals, two damage commands and audits, isolation and ledger identical'
[[ $(request_snapshot) == "$saved_requests" ]]
echo "Material requests: identical stored receipts including six lines across second restore"
echo "T09 restore: verified backup, same committed consumption and receipt in fresh database before epoch change"
rotate_epoch
start_server
check_consumption afterEpoch 1 'Android mix' 18 18 0 2
echo "T09: consumption SQL verified after replay"
grep '^T09 ' "$state/queue-proxy.log"
[[ $(grep '^T09 ' "$state/queue-proxy.log") == $'T09 regular 409\nT09 snapshot 200' ]]
echo "T09: exact regular and snapshot sequence verified"
[[ $(queue_database "SELECT count(DISTINCT stream) FROM device_sync_state WHERE org_id='$queue_org'
  AND owner_id='$queue_operator' AND split_part(scope,':',1)='$new_epoch'") == 2 ]]
[[ $(preparation_digest) == "$before_restore" ]]
echo "T09: epoch changed, regular 409, snapshot 200, both streams acknowledged, Vault original unchanged through snapshot and session switch"

[[ $(queue_database "SELECT count(*) FROM server_events e
  JOIN command_idempotency c ON c.org_id=e.org_id AND c.request_id::text=e.original::jsonb->>'requestId'
  JOIN security_audit s ON s.org_id=e.org_id AND s.detail->>'eventId'=e.event_id::text
  WHERE e.org_id='$queue_org' AND e.kind='material_consumed' AND s.action=e.kind
    AND c.operation=e.kind AND c.status_code=201 AND c.response->>'eventId'=e.event_id::text
    AND c.response->>'reservedRemaining'='0' AND s.actor_id=e.author_id AND s.reason='Просеивание'
    AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
    AND e.original::jsonb#>>'{payload,quantity}'='16.000' AND e.original::jsonb#>>'{payload,unit}'='kg'
    AND e.original::jsonb#>>'{payload,lossObserved}'='2.0' AND e.original::jsonb#>>'{payload,lossReason}'=s.reason
    AND e.original::jsonb#>>'{payload,remainingObserved}'='2.00'
    AND e.original::jsonb#>>'{payload,expectedReservedRemaining}'='18'") == 1 ]]
echo "Preparation SQL: 16 kg in mix + 2 kg loss, one -18 kg movement after replay, physical 2 kg, reserved 0"
check_remaining difference
check_remaining recover
[[ $(preparation_digest) == "$before_restore" ]]
echo "Remaining SQL: one confirmation after lost reply and manual retry, original movement and balances unchanged"
before_journal=$(order_stock)
check_remaining preparationJournal
[[ "$(order_stock)" == "$before_journal" ]]
[[ $(observation_digest) == "$observation" ]]
[[ $(order_stock) == "$stock_at_backup" ]]
[[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='component_preparation_recorded'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='component_preparation_recorded'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM server_events WHERE org_id='$queue_org' AND kind='preparation_mode_added'") == 1 ]]
[[ $(queue_database "SELECT count(*) FROM security_audit WHERE org_id='$queue_org' AND action='preparation_mode_added'") == 1 ]]
echo "T09 mode: step 2, original, author, receipt and audit preserved after authenticated Vault replay, stock unchanged"
echo "T09 preparation: restored original, status, receipt and audit identical after Vault replay, one event and audit"
echo "Preparation journal: operator observation read by supervisor, stock unchanged"
if [[ $ci_phase == all ]]; then
  independent_preparations
  [[ ${completed_preparations[*]} == 'preparationInput preparationPreflight preparationConflict preparationPackages' ]]
else
  [[ ${completed_preparations[*]} == preparationInput ]]
fi
# Run after all queue logins, on the restored synthetic database, before retiring the proxy.
adb shell pm clear "$package" | grep -Fxq Success
item=$(queue_database "SELECT original::jsonb#>>'{payload,itemId}' FROM server_events WHERE kind='inventory_inbound' AND original::jsonb->>'physicalActionId'='$upload_case'")
shelf=$(queue_database "SELECT original::jsonb#>>'{payload,locationId}' FROM server_events WHERE kind='inventory_inbound' AND original::jsonb->>'physicalActionId'='$upload_case'")
[[ $item =~ ^[0-9a-f-]{36}$ && $shelf =~ ^[0-9a-f-]{36}$ ]]
timeout -k 5s 120s adb shell am instrument -w -r -e class "$package.ServerFlowTest#inboundDuringUpload" \
  -e priorityCase "$upload_case" -e item "$item" -e shelf "$shelf" "$package.test/androidx.test.runner.AndroidJUnitRunner" |
  tr -d '\r' | tee "$state/priority.log"
grep -Fxq 'OK (1 test)' "$state/priority.log"
IFS='|' read -r supplier warehouse terminal first second < <(adb shell run-as "$package" cat files/priority | tr -d '\r'; echo)
for id in "$supplier" "$warehouse" "$terminal" "$first" "$second"; do [[ $id =~ ^[0-9a-f-]{36}$ ]]; done
[[ $first != "$second" ]]
for event in "$first" "$second"; do
  [[ $(queue_database "SELECT count(*),sum(m.quantity),count(DISTINCT m.id)
    FROM server_events e JOIN event_processing p USING(event_id) JOIN physical_actions a USING(org_id,event_id)
    JOIN stock_movements m USING(org_id,action_id)
    WHERE e.event_id='$event' AND e.author_id='$warehouse' AND e.device_id='$terminal'
      AND e.kind='inventory_inbound' AND p.status='applied' AND m.kind=e.kind") == '1|1|1' ]]
  [[ $(queue_database "SELECT count(*),count(DISTINCT action),bool_and(actor_id='$warehouse' AND device_id='$terminal')
    FROM security_audit WHERE detail->>'eventId'='$event'
      AND action IN ('inventory_inbound_received','inventory_inbound_applied')") == '2|2|t' ]]
done
[[ $(queue_database "SELECT count(*) FROM file_attachments f
  WHERE f.id='$supplier' AND f.case_id='$upload_case' AND f.source='supplier' AND f.author_id='$warehouse'
    AND f.verified_at IS NOT NULL AND f.size_bytes=262145 AND f.sha256='$sha'
    AND (SELECT count(*)=2 AND string_agg(contents,''::bytea ORDER BY part)=convert_to(repeat('a',262144)||'b','UTF8')
      FROM file_chunks WHERE file_id=f.id)
    AND (SELECT count(*)=1 AND bool_and(actor_id=f.author_id AND device_id='$terminal') FROM security_audit
      WHERE action='incoming_file_verified' AND detail->>'fileId'=f.id::text)") == 1 ]]
echo "A5.11 case=$upload_case file=$supplier author=$warehouse device=$terminal events=$first,$second SQL 2 movements, 2 received, 2 applied, held PUT 0 lost, resumed 1, bytes=262145 sha256=$sha verified=1"
adb shell pm clear "$package" | grep -Fxq Success
kill "$proxy_pid"
wait "$proxy_pid" || true
proxy_pid=

kill "$server_pid"
wait "$server_pid" || true
server_pid=
if [[ $ci_phase == all ]]; then
  run_recovery
fi
