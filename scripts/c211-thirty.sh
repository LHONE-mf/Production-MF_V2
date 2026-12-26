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
node scripts/c211-thirty.mjs "$state" "$@"
