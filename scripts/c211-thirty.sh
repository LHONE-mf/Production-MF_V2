#!/usr/bin/env bash
# Build server first. Requires PostgreSQL server tools on PATH and OpenSSL 3.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
state=$(mktemp -d /tmp/mf-thirty.XXXXXXXX)
trap 'rm -rf -- "$state"' EXIT
initdb -D "$state/pg" -U fixture --auth-local=trust --auth-host=reject --locale=C -E UTF8 >/dev/null
pg_ctl -D "$state/pg" -l "$state/postgres.log" -o "-c listen_addresses='' -k $state" -w start
trap 'pg_ctl -D "$state/pg" -m fast -w stop && rm -rf -- "$state"' EXIT
openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj '/CN=TEST' -addext 'subjectAltName=IP:127.0.0.1,IP:10.0.2.2' \
  -keyout "$state/key" -out "$state/cert" 2>/dev/null
if [[ ${1:-} == --t12 ]]; then export T14_CLIENTS=${T14_CLIENTS:-web}; fi
if [[ -n ${T14_CLIENTS:-} ]]; then
  if [[ $T14_CLIENTS == android ]]; then
    cp "$T14_CA" "$state/ca.pem"
    cp "$T14_KEY" "$state/ca.key"
  else
    cp "$state/cert" "$state/ca.pem"
    cp "$state/key" "$state/ca.key"
  fi
  openssl req -new -newkey rsa:2048 -noenc -subj /CN=TEST -keyout "$state/key" -out "$state/request" 2>/dev/null
  echo "subjectAltName=IP:127.0.0.1,IP:10.0.2.2" > "$state/ext"
  openssl x509 -req -in "$state/request" -CA "$state/ca.pem" -CAkey "$state/ca.key" -CAcreateserial -days 1 -extfile "$state/ext" -out "$state/cert"
  export T14_HOME="$state/browser"
  for nss in "$T14_HOME/.pki/nssdb" "$T14_HOME/.local/share/pki/nssdb"; do
    mkdir -p "$nss"
    certutil -N -d "sql:$nss" --empty-password
    certutil -A -d "sql:$nss" -n T14 -t "C,," -i "$state/ca.pem"
  done
fi
node scripts/c211-thirty.mjs "$state" "$@"
if [[ ${T14_RELEASE:-} == 1 || ${1:-} == --shared-reserve || ${1:-} == --t12 || -n ${T14_CLIENTS:-} ]]; then
  export PGHOST="$state" PGUSER=fixture
  verify_restore() {
    pg_dump -Fc "$1" -f "$state/route.dump"
    createdb "$2"
    pg_restore --exit-on-error -d "$2" "$state/route.dump"
    for database in "$1" "$2"; do
      for relation in mix_version_errors server_events submission_resolutions operation_version_applications operation_version_acknowledgements event_variants event_processing security_audit stock_movements stock_positions \
          command_idempotency closed_operations physical_actions start_authorizations reservations transfers warehouse_transfer_receipts \
          server_changes measurements measurement_corrections production_orders production_order_versions production_order_drafts order_decisions tech_cards tech_card_versions \
          tech_card_version_decisions route_confirmations operation_dependencies operations operation_issues operation_assignments handling_units incoming_quality_cases quality_reports quality_decisions quality_holds \
          active_quality_holds transferable_quality_holds c11_migrations; do
        psql -XAt -v ON_ERROR_STOP=1 -d "$database" -c "SELECT to_jsonb(t) FROM $relation t ORDER BY 1" >> "$state/$database.rows"
      done
    done
    cmp "$state/$1.rows" "$state/$2.rows"
    echo 'Restored ledger, original evidence, audit and holds match'
  }
  verify_restore postgres restored
  if [[ ${1:-} == --t12 ]]; then
    verify_restore applied applied_restored
    if [[ $T14_CLIENTS == web ]]; then verify_restore disputed disputed_restored; fi
    psql -XAt -v ON_ERROR_STOP=1 -d applied_restored -c "
      SELECT count(*) FROM operation_version_applications a JOIN server_events e USING(org_id,event_id)
      JOIN event_processing p USING(event_id) JOIN command_idempotency c ON c.org_id=e.org_id AND c.request_id=e.event_id
        AND c.operation=e.kind AND c.response->>'originalHash'=encode(e.original_hash,'hex')
      WHERE e.kind='operation_version_apply' AND p.status='applied' AND c.response->'applied'='true'::jsonb
        AND e.original_hash=sha256(convert_to(e.original,'UTF8'))" | grep -qx 1
    psql -XAt -v ON_ERROR_STOP=1 -d applied_restored -c "
      SELECT count(*) FROM operation_version_acknowledgements a JOIN server_events e USING(org_id,event_id)
      JOIN event_processing p USING(event_id) JOIN command_idempotency c ON c.org_id=e.org_id AND c.request_id=e.event_id
        AND c.operation=e.kind AND c.response->>'originalHash'=encode(e.original_hash,'hex')
      WHERE e.kind='operation_version_acknowledged' AND p.status='received' AND c.response->'applied'='false'::jsonb
        AND e.original_hash=sha256(convert_to(e.original,'UTF8'))" | grep -qx 2
    verify_restore late late_restored
    expected=2
    if [[ $T14_CLIENTS == android ]]; then expected=1; fi
    psql -XAt -v ON_ERROR_STOP=1 -d late_restored -c "
      SELECT count(*) FROM server_events e JOIN event_processing p USING(event_id)
      JOIN command_idempotency c ON c.org_id=e.org_id AND c.request_id=e.event_id AND c.operation='mixing_submitted'
      JOIN security_audit a ON a.org_id=e.org_id AND a.action=e.kind AND a.detail=c.response
      WHERE e.kind='mixing_submission' AND p.status='conflict' AND p.conflict_id::text=c.response->>'conflictId'
        AND c.status_code=409 AND e.original_hash=sha256(convert_to(e.original,'UTF8'))
        AND ($expected=2 OR NOT EXISTS (SELECT FROM closed_operations WHERE org_id=e.org_id))" | grep -qx "$expected"
    if [[ $expected == 2 ]]; then
      psql -XAt -v ON_ERROR_STOP=1 -d late_restored -c "
        SELECT count(*) FROM submission_resolutions r JOIN security_audit a ON a.org_id=r.org_id
          AND a.action='mixing_submission_resolved' AND a.actor_id=r.author_id AND a.reason=r.reason
          AND a.detail->>'conflictId'=r.conflict_id::text
        JOIN command_idempotency c ON c.org_id=r.org_id AND c.operation=a.action AND c.response=a.detail
        JOIN server_events e ON (e.org_id,e.event_id)=(r.org_id,r.event_id)
        WHERE r.evidence#>>'{binding,hash}'=encode(e.original_hash,'hex')
          AND (SELECT count(*) FROM stock_movements WHERE kind='consumption')=1
          AND (SELECT count(*) FROM closed_operations)=1" | grep -qx 2
    fi
  fi
  if [[ ${1:-} == --t12 ]]; then node scripts/c211-thirty.mjs "$state" --t12-restored; fi
fi
