#!/usr/bin/env bash
# Run from the repository root after npm ci and npm run build. PostgreSQL tools on PATH.
set -euo pipefail
umask 077
state=$(mktemp -d /tmp/mf-opening.XXXXXXXX)
trap 'rm -rf -- "$state"' EXIT
initdb -D "$state/pg" -U fixture --auth-local=trust --auth-host=reject --locale=C -E UTF8 >/dev/null
pg_ctl -D "$state/pg" -l "$state/postgres.log" -o "-c listen_addresses='' -k $state" -w start
trap 'pg_ctl -D "$state/pg" -m fast -w stop && rm -rf -- "$state"' EXIT
export HOME="$state/home"
openssl req -x509 -newkey rsa:2048 -noenc -days 1 -subj '/CN=TEST opening CA' -addext 'basicConstraints=critical,CA:TRUE' -keyout "$state/ca.key" -out "$state/ca.pem" 2>/dev/null
openssl req -new -newkey rsa:2048 -noenc -subj '/CN=TEST' -keyout "$state/key" -out "$state/request" 2>/dev/null
printf '%s\n' 'subjectAltName=IP:127.0.0.1,IP:10.0.2.2' 'extendedKeyUsage=serverAuth' 'basicConstraints=CA:FALSE' >"$state/extensions"
openssl x509 -req -in "$state/request" -CA "$state/ca.pem" -CAkey "$state/ca.key" -CAcreateserial -days 1 -extfile "$state/extensions" -out "$state/cert" 2>/dev/null
for nss in "$HOME/.pki/nssdb" "$HOME/.local/share/pki/nssdb"; do
  mkdir -p "$nss"
  certutil -N -d "sql:$nss" --empty-password
  certutil -A -d "sql:$nss" -n Opening -t 'C,,' -i "$state/ca.pem"
done
APP_ENV=test node .github/checks/opening-web.mjs "$state"
