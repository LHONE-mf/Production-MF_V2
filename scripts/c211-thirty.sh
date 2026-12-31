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
if [[ ${T14_RELEASE:-} == 1 || ${1:-} == --shared-reserve || ${1:-} == --t12 || ${T14_CLIENTS:-} == android ]]; then
  export PGHOST="$state" PGUSER=fixture
  pg_dump -Fc postgres -f "$state/route.dump"
  createdb restored
  pg_restore --exit-on-error -d restored "$state/route.dump"
  for database in postgres restored; do
    for relation in server_events operation_version_acknowledgements event_variants event_processing security_audit stock_movements stock_positions \
        command_idempotency physical_actions start_authorizations reservations transfers warehouse_transfer_receipts \
        server_changes measurements measurement_corrections production_orders production_order_versions production_order_drafts order_decisions tech_cards tech_card_versions \
        tech_card_version_decisions route_confirmations operation_dependencies operations operation_issues operation_assignments handling_units incoming_quality_cases quality_reports quality_decisions quality_holds \
        active_quality_holds transferable_quality_holds c11_migrations; do
      psql -XAt -v ON_ERROR_STOP=1 -d "$database" -c "SELECT to_jsonb(t) FROM $relation t ORDER BY 1" >> "$state/$database.rows"
    done
  done
  cmp "$state/postgres.rows" "$state/restored.rows"
  echo 'Restored ledger, original evidence, audit and holds match'
  if [[ ${1:-} == --t12 ]]; then node scripts/c211-thirty.mjs "$state" --t12-restored; fi
fi
