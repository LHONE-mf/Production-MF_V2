#!/usr/bin/env bash
set -euo pipefail
umask 077

verify_backup() (
  cd -- "$1"
  sha256sum -- database.dump files.tar | cmp -s - SHA256SUMS
  pg_restore --list database.dump >/dev/null
  tar -tf files.tar >/dev/null
)

case "${1:-}" in
  verify)
    [[ $# == 2 ]]
    verify_backup "$2"
    ;;
  preflight)
    [[ $# == 5 && $3 =~ ^[0-9a-f]{64}$ && -n $4 && -n $5 && -n ${PGDATABASE:-} ]]
    cd -- "$2"
    manifest=$(sha256sum < SHA256SUMS)
    [[ ${manifest%% *} == "$3" ]]
    verify_backup .
    # Only the c13 database-only profile. External originals need separate evidence.
    tar -cf - --files-from /dev/null | cmp -s - files.tar
    export PGOPTIONS='-c default_transaction_read_only=on'
    source_id=$(psql -XAtw -v ON_ERROR_STOP=1 -c "
      SELECT current_database() || ':' || id || ':' || sync_epoch
      FROM public.app_installation
      WHERE environment='test' AND NOT pg_is_in_recovery()
        AND NOT EXISTS (
          SELECT FROM public.server_events e LEFT JOIN public.event_processing p USING (event_id)
          WHERE p.status IS NULL OR e.author_id IS NULL OR octet_length(e.original_hash) IS DISTINCT FROM 32
             OR coalesce(e.original,'') = ''
        )")
    [[ "$source_id" == "$PGDATABASE:$4:$5" ]]

    # Hash SQL only, never execute it. Include the database name and fix the
    # otherwise random psql delimiter for these two non-executable streams.
    render=(pg_restore --create --file=- --restrict-key="$3")
    point=$("${render[@]}" database.dump | sha256sum)
    current=$(pg_dump -w --format=custom | "${render[@]}" | sha256sum)
    if [[ "$current" != "$point" ]]; then
      echo 'Source differs from backup' >&2
      exit 1
    fi
    echo 'Test snapshot matches only. Rollback NOT authorized.'
    exit 3  # Never allow preflight && restore.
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
      '       c13-server-backup.sh verify SNAPSHOT' \
      '       c13-server-backup.sh preflight SNAPSHOT MANIFEST_SHA256 INSTALLATION_ID SYNC_EPOCH' >&2
    exit 2
    ;;
esac
