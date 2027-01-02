# Sourced by c14-android-server.sh with the existing isolated emulator, CA and PostgreSQL cluster.
density_fixture() {
  queue_database "SELECT json_build_object('org',e.org_id,'author',e.author_id,'operation',o.id,
      'position',chosen.spec#>>'{orderPlan,route,selections,0,positionId}',
      'workshop',o.workshop_id,'draftId',d.id,'orderId',pz.id,'baseVersionId',pz.current_version_id,
      'qa',q.login,'other',peer.id,'value','$1','officeOrigin','$WEB_ORIGIN','origin','https://10.0.2.2:3444')
    FROM server_events e JOIN operations o ON o.id::text=e.original::jsonb->>'operationId'
    JOIN production_order_drafts d ON d.org_id=e.org_id AND d.spec->>'title'='Следующий замес'
      AND d.spec#>'{orderPlan,route,selections}'='[]'::jsonb
    JOIN production_order_drafts chosen ON chosen.org_id=d.org_id AND chosen.spec->>'title'=d.spec->>'title'
    JOIN production_orders pz ON pz.draft_id=chosen.id
    JOIN employee_workshops w ON w.workshop_id=o.workshop_id
    JOIN employees q ON q.id=w.employee_id AND q.role='qa' AND q.login LIKE 'receipt-%'
    JOIN employees peer ON peer.org_id=e.org_id AND peer.role='operator' AND peer.login LIKE 'receipt-%'
    JOIN employee_workshops outside ON outside.employee_id=peer.id AND outside.workshop_id<>o.workshop_id
    WHERE e.kind='measurement_corrected' AND e.original::jsonb#>>'{payload,newValue}'='1.01'" |
    jq -es 'if length == 1 then .[0] else error("Expected one density source") end' > "$state/density.json"
}

density_history() {
  queue_database "SELECT to_jsonb(e),to_jsonb(a),to_jsonb(c) FROM server_events e
    JOIN event_processing p USING(event_id)
    JOIN security_audit a ON a.org_id=e.org_id AND a.action=e.kind AND a.detail->>'eventId'=e.event_id::text
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind AND c.response->>'eventId'=e.event_id::text
    WHERE e.original::jsonb->>'operationId'='$operation' AND p.status='applied' AND c.status_code=201
      AND e.kind IN ('density_proposed','density_approved','production_quality_decided')
      AND e.original_hash=sha256(convert_to(e.original,'UTF8')) ORDER BY e.kind"
}

density_originals() {
  queue_database "SELECT to_jsonb(e) FROM server_events e WHERE kind IN
    ('measurement_recorded','measurement_corrected','operation_closed','operation_result') ORDER BY event_id;
    SELECT to_jsonb(m) FROM measurements m ORDER BY id;
    SELECT to_jsonb(c) FROM measurement_corrections c ORDER BY id;
    SELECT to_jsonb(p) FROM stock_positions p WHERE p.id::text<>'$position' ORDER BY id;
    SELECT to_jsonb(r) FROM reservations r WHERE r.position_id::text<>'$position' ORDER BY id;
    SELECT to_jsonb(m) FROM stock_movements m WHERE id::text<>'${debit:-}' ORDER BY id" | sha256sum
}

density_draw() {
  timeout -k 5s 60s adb shell am instrument -w -r -e class "$package.OrderRecipeEditorTest#approvedSuspensionStart" \
    -e mfFollowOn "$(jq --arg phase "$1" '. + {$phase,density:true}' "$state/follow.json" | base64 -w 0)" \
    ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner | tr -d '\r' | tee "$state/draw.txt"
  grep -Fxq 'OK (1 test)' "$state/draw.txt"
}

density_balance() {
  queue_database "SELECT to_jsonb(p),to_jsonb(r) FROM stock_positions p
    LEFT JOIN reservations r ON r.position_id=p.id WHERE p.id='$position'"
}

density_spent() {
  queue_database "SELECT to_jsonb(a),to_jsonb(r),to_jsonb(m),to_jsonb(e),to_jsonb(c),to_jsonb(s)
    FROM start_authorizations a JOIN reservations r ON r.authorization_id=a.id
    JOIN stock_positions p ON p.id=r.position_id
    JOIN stock_movements m ON m.reservation_id=r.id AND m.position_id=p.id
    JOIN physical_actions pa ON pa.action_id=m.action_id AND pa.org_id=m.org_id
    JOIN server_events e ON e.event_id=pa.event_id
    JOIN event_processing ep ON ep.event_id=e.event_id AND ep.status='applied'
    JOIN command_idempotency c ON c.org_id=e.org_id AND c.operation=e.kind AND c.response->>'eventId'=e.event_id::text
    JOIN security_audit s ON s.org_id=e.org_id AND s.action=e.kind AND s.detail->>'eventId'=e.event_id::text
    WHERE a.operation_id='$next' AND a.order_version_id='$version' AND a.used_at<=m.consumed_at
      AND a.employee_id=e.author_id AND a.device_id=e.device_id AND a.employee_id='$author'
      AND (SELECT count(*) FROM reservations WHERE position_id='$position')=1
      AND (SELECT count(*) FROM start_authorizations WHERE operation_id='$next')=1
      AND p.id='$position' AND p.physical_quantity=0 AND r.quantity=1000 AND r.remaining=0
      AND m.id='$debit' AND m.kind='consumption' AND m.quantity=-1000
      AND e.kind='material_consumed' AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
      AND c.status_code=201 AND c.response->>'movementId'=m.id::text"
}

docker exec "$database" createdb -U postgres mf_density_seed
C11_TEST_OWNER_URL="${MIGRATION_DATABASE_URL%/*}/mf_density_seed" C11_TEST_APP_URL="${DATABASE_URL%/*}/mf_density_seed" \
  MF_DENSITY_CONTAINER="$database" node --test server/dist/foundation.test.js
for conclusion in positive negative; do
  queue_db=mf_density_$conclusion
  docker exec "$database" createdb -U postgres "$queue_db"
  docker exec "$database" pg_restore --exit-on-error -U postgres -d "$queue_db" /tmp/density.dump
  export DATABASE_URL="${DATABASE_URL%/*}/$queue_db"
  value=1.03
  if [[ $conclusion == negative ]]; then value=0.777; fi
  density_fixture "$value"
  operation=$(jq -er .operation "$state/density.json")
  position=$(jq -er .position "$state/density.json")
  debit= spent=
  before=$(density_originals)
  start_server
  start_queue_proxy --preparation
  adb shell pm clear "$package" | grep -Fxq Success
  instrument_density() {
    timeout -k 5s 150s adb shell am instrument -w -r -e class "$package.DensityTest#recoverProposal" \
      -e mfDensity "$(base64 -w 0 "$state/density.json")" "$@" \
      ru.productionmf.v2.test/androidx.test.runner.AndroidJUnitRunner
  }
  instrument_density -e mfPhase send | while IFS= read -r line; do
    line=${line%$'\r'}
    echo "$line"
    if [[ $line =~ ^INSTRUMENTATION_STATUS:\ densityPid=([0-9]+)$ ]]; then
      pid=${BASH_REMATCH[1]}
      [[ $(adb shell -n pidof "$package") == "$pid" ]]
      adb shell -n am force-stop "$package"
      echo "$pid" > "$state/$conclusion.pid"
    fi
  done
  stopped=$(cat "$state/$conclusion.pid")
  timeout 5s adb shell "while test -d /proc/$stopped; do sleep 0.02; done"
  [[ $(density_history | wc -l) == 1 ]]
  instrument_density -e mfPhase retry -e mfStopped "$stopped" | tr -d '\r' | tee "$state/density.txt"
  grep -Fxq 'OK (1 test)' "$state/density.txt"
  [[ $(density_history | wc -l) == 1 ]]
  HOME="$state/browser" CHROME_BIN="$(command -v google-chrome)" node .github/checks/density-web.mjs "$state/density.json" "$state/follow.json"
  [[ $(density_originals) == "$before" ]]
  [[ $(queue_database "SELECT count(*) FROM reservations WHERE position_id='$position'") == 0 ]]
  history=$(density_history)
  [[ $(wc -l <<< "$history") == 3 ]]
  if [[ $conclusion == positive ]]; then
    next=$(jq -er .competing.operationId "$state/follow.json")
    version=$(jq -er .competing.versionId "$state/follow.json")
    [[ $(jq -er .receipt.positionId "$state/follow.json") == "$position" ]]
    author=$(jq -er .author "$state/density.json")
    density_draw draw
    debit=$(queue_database "SELECT id FROM stock_movements WHERE position_id='$position' AND kind='consumption'")
    [[ $debit =~ ^[0-9a-f-]{36}$ ]]
    spent=$(density_spent)
    [[ -n "$spent" && $(wc -l <<< "$spent") == 1 ]]
    density_draw retry
    [[ $(density_spent) == "$spent" ]]
  fi
  kill "$proxy_pid" "$server_pid"
  wait "$proxy_pid" || true
  wait "$server_pid"
  proxy_pid= server_pid=
  [[ $(density_originals) == "$before" && $(density_history) == "$history" ]]
  balance=$(density_balance)
  docker exec "$database" pg_dump -U postgres -Fc -f /tmp/verified.dump "$queue_db"
  queue_db=${queue_db}_verified
  docker exec "$database" createdb -U postgres "$queue_db"
  docker exec "$database" pg_restore --exit-on-error -U postgres -d "$queue_db" /tmp/verified.dump
  [[ $(density_originals) == "$before" && $(density_history) == "$history" ]]
  [[ $(density_balance) == "$balance" ]]
  if [[ $conclusion == positive ]]; then
    [[ $(density_spent) == "$spent" ]]
    echo "API 35 §24.3: approved next PZ, fresh start, lost reply, one exact -1000 g draw restored"
  fi
  echo "API 35 §24.3 $conclusion: force-stop, isolated retry, one proposal, approval, QC, originals and movements restored"
done
