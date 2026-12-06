#!/usr/bin/env bash
set -euo pipefail
umask 077

container=$1
state=$2
ca=$3
[[ ${APP_ENV:?} == test && ${WEB_ORIGIN:?} == "https://10.0.2.2:${PORT:?}" ]]
if [[ $(adb get-serialno) != emulator-* ]] ||
  [[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') != 1 && $(adb shell getprop ro.boot.qemu | tr -d '\r') != 1 ]]; then
  printf '%s\n' 'Room rollback requires an isolated Android emulator.' >&2
  exit 1
fi
strict_sha=3666db43c3b7f8e96b6d1c863123cc6b9f9fe3d6
compatible_sha=22f351928db1945e8e7afd9dfed40b2f657fdefd
runner=ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner
scenario='ru.productionmf.v2.ServerFlowTest#signedV3QueueSurvivesServerRollback'
package=ru.productionmf.v2
server_pid=

stop_server() {
  if [[ -n $server_pid ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    server_pid=
  fi
}
trap stop_server EXIT

prepare_server() {
  local name=$1 sha=$2 tree="$state/$1"
  git cat-file -e "$sha^{commit}"
  mkdir -p "$tree"
  git archive "$sha" server | tar -x -C "$tree"
  ln -s "$PWD/node_modules" "$tree/node_modules"
  ln -s "$PWD/web" "$tree/web"
  node_modules/.bin/tsc -p "$tree/server/tsconfig.json"
}

start_server() {
  local name=$1
  node "$state/$name/server/dist/main.js" >"$state/$name.log" 2>&1 &
  server_pid=$!
  curl --noproxy '*' --fail --silent --show-error --retry 10 --retry-connrefused --retry-delay 1     --cacert "$ca" --connect-to "10.0.2.2:$PORT:127.0.0.1:$PORT" "$WEB_ORIGIN/api/v1/environment" |
    jq -er 'select(.environment == "test").instanceId'
}

instrument_phase() {
  local phase=$1
  shift
  adb shell am instrument -w -e class "$scenario" -e mfRollbackPhase "$phase" "$@" "$runner" |
    tr -d '\r' | tee "$state/rollback-$phase.txt"
  grep -Fxq 'OK (1 test)' "$state/rollback-$phase.txt"
}

db_query() {
  docker exec -i "$container" psql -XAt -U postgres -d mf_android_rollback -v ON_ERROR_STOP=1 "$@"
}

prepare_server strict "$strict_sha"
prepare_server compatible "$compatible_sha"
docker exec "$container" createdb -U postgres mf_android_rollback
export DATABASE_URL="${DATABASE_URL%/*}/mf_android_rollback"
export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL%/*}/mf_android_rollback"
node "$state/compatible/server/dist/admin.js" migrate
node --input-type=module - <<'JS' >"$state/rollback-fixture.json"
import { bootstrap, connect, required } from './server/dist/db.js'
const owner = connect(required('MIGRATION_DATABASE_URL'))
try {
  const result = await bootstrap(owner, 'test', 'Room rollback CI', 'chief', 'Synthetic chief', ['Test'])
  process.stdout.write(JSON.stringify({ ...result, origin: required('WEB_ORIGIN') }))
} finally {
  await owner.end()
}
JS
adb install -r android/app/build/outputs/apk/debug/app-debug.apk >/dev/null
adb install -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk >/dev/null
adb shell pm clear "$package" | grep -Fxq 'Success'
printf '%s\n' "Room rollback: strict server $strict_sha"
start_server strict >"$state/strict.instance"
instrument_phase reject -e mfRollbackFixture "$(base64 -w 0 "$state/rollback-fixture.json")"
adb shell run-as "$package" cat files/mf-v3-rollback-checkpoint.json >"$state/rollback-checkpoint.json"
before=$(db_query <<'SQL'
SELECT (SELECT count(*) FROM server_events),(SELECT count(*) FROM event_processing),
       (SELECT count(*) FROM server_changes),(SELECT count(*) FROM private_device_backups);
SQL
)
[[ "$before" == '0|0|0|0' ]]
printf '%s\n' 'Room rollback: HTTP 400 left no event, receipt, projection or archive'

adb shell am force-stop "$package"
stop_server
printf '%s\n' "Room rollback: compatible server $compatible_sha"
start_server compatible >"$state/compatible.instance"
cmp "$state/strict.instance" "$state/compatible.instance"
instrument_phase resume

event=$(jq -er '.eventId' "$state/rollback-checkpoint.json")
draft=$(jq -er '.draftId' "$state/rollback-checkpoint.json")
author=$(jq -er '.authorId' "$state/rollback-checkpoint.json")
device=$(jq -er '.deviceId' "$state/rollback-checkpoint.json")
checksum=$(jq -er '.sha256' "$state/rollback-checkpoint.json")
stored=$(db_query -v id="$event" -v draft="$draft" <<'SQL'
SELECT e.author_id,e.device_id,encode(sha256(convert_to(e.original,'UTF8')),'hex'),p.status,
       (SELECT count(*) FROM server_events),
       (SELECT count(*) FROM event_processing),
       (SELECT count(*) FROM server_changes WHERE draft_id=:'draft'::uuid AND draft_revision=1),
       (SELECT count(*) FROM server_changes),
       (SELECT count(*) FROM private_device_backups WHERE id=:'id'::uuid AND status='verified')
FROM server_events e JOIN event_processing p USING (event_id)
WHERE e.event_id=:'id'::uuid;
SQL
)
[[ "$stored" == "$author|$device|$checksum|applied|1|1|1|1|1" ]]
printf '%s\n' 'Room rollback: one original, applied receipt, revision and archive; author, device and SHA-256 match'
adb shell pm clear "$package" | grep -Fxq 'Success'
