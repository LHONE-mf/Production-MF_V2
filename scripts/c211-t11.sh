#!/usr/bin/env bash
# SYNTHETIC only. No external DSNs or listening PostgreSQL TCP ports.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
state=$(mktemp -d /tmp/mf-t11.XXXXXXXX)
trap 'rm -rf -- "$state"' EXIT
initdb -D "$state/pg" -U fixture --auth-local=trust --auth-host=reject --locale=C -E UTF8 >/dev/null
cat > "$state/pg/pg_hba.conf" <<'HBA'
local all fixture trust
local all all scram-sha-256
HBA
pg_ctl -D "$state/pg" -l "$state/postgres.log" -o "-c listen_addresses='' -k $state" -w start
trap 'pg_ctl -D "$state/pg" -m fast -w stop && rm -rf -- "$state"' EXIT
for profile in test production; do
  openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj "/CN=SYNTHETIC-$profile" \
    -addext 'subjectAltName=IP:127.0.0.1' -keyout "$state/$profile.key" -out "$state/$profile.crt" 2>/dev/null
done
node scripts/c211-t11.mjs "$state"
