#!/usr/bin/env bash
set -euo pipefail
umask 077

verify_backup() (
  cd -- "$1"
  [[ "$(sha256sum -- database.dump files.tar)" == "$(<SHA256SUMS)" ]]
  pg_restore --list database.dump >/dev/null
  tar -tf files.tar >/dev/null
)

case "${1:-}" in
  verify)
    [[ $# == 2 ]]
    verify_backup "$2"
    ;;
  create)
    [[ $# == 2 || $# == 3 ]]
    destination=$(realpath -- "$2")
    [[ -d "$destination" ]]
    staging=$(mktemp -d "$destination/.incomplete.XXXXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    pg_dump --format=custom > "$staging/database.dump"
    if [[ $# == 3 ]]; then
      files=$(realpath -- "$3")
      [[ -d "$files" && "$destination/" != "$files/"* ]]
      tar -C "$files" -cf "$staging/files.tar" .
    else
      tar -cf "$staging/files.tar" --files-from /dev/null
    fi
    (cd -- "$staging" && sha256sum -- database.dump files.tar > SHA256SUMS)
    verify_backup "$staging"
    sync -f "$staging"
    snapshot="$destination/mf-$(date -u +%Y%m%dT%H%M%SZ)-${staging##*.}"
    mv -T -- "$staging" "$snapshot"
    sync -f "$destination"
    printf '%s\n' "$snapshot"
    ;;
  *)
    printf '%s\n' 'Usage: c13-server-backup.sh create DESTINATION [QUIESCED_FILE_ROOT]' \
      '       c13-server-backup.sh verify SNAPSHOT' >&2
    exit 2
    ;;
esac
