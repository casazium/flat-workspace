#!/bin/bash
# The attachments' backup and the nightly dump, with restic (M7 PR 5; decision 0093; deploy/backup.md,
# deploy/restore.md). Needs DATABASE_URL, and the attachments' volume at ATTACHMENTS_DIR (read-only, except to restore).
#
#   files-backups.sh schedule        the service: the attachments every BACKUP_FILES_EVERY_MIN minutes (15); at
#                                    BACKUP_HOUR_UTC + 1 (2 unless set) the day's dump, then what's past 35 days pruned
#                                    from both; and once a week a check that reads 5% of the files' backup back. A
#                                    failed daily job is tried again hourly
#   files-backups.sh files|dump|prune|check   one of those now, recorded like a scheduled one
#   files-backups.sh snapshots       the attachments' snapshots, newest last
#   files-backups.sh latest-time     when the newest attachments' snapshot was taken: restore the database to it
#   files-backups.sh restore [id]    the attachments, from the newest snapshot or `id`, into ATTACHMENTS_DIR; a file
#                                    already there has the same bytes (they're named by their content)
#   files-backups.sh restore-dump [id]   the newest dump, or `id`, into DATABASE_URL's empty database
set -uo pipefail
source /usr/local/bin/backup-env.sh

# DATABASE_URL becomes libpq's own variables, so the password never shows in a command line (ps).
url_decode() { printf '%b' "${1//%/\\x}"; }
url_re='^postgres(ql)?://([^:@/]+)(:([^@/]*))?@([^:/?]+)(:([0-9]+))?/([^?]+)(\?(.*))?$'
[[ "${DATABASE_URL:?set DATABASE_URL}" =~ $url_re ]] || backup_fail "DATABASE_URL must be postgres://user:password@host[:port]/database"
PGUSER="$(url_decode "${BASH_REMATCH[2]}")"
PGPASSWORD="$(url_decode "${BASH_REMATCH[4]}")"
PGHOST="${BASH_REMATCH[5]}"
PGPORT="${BASH_REMATCH[7]:-5432}"
PGDATABASE="$(url_decode "${BASH_REMATCH[8]}")"
[[ "${BASH_REMATCH[10]}" =~ (^|&)sslmode=([a-z-]+) ]] && export PGSSLMODE="${BASH_REMATCH[2]}"
export PGUSER PGPASSWORD PGHOST PGPORT PGDATABASE
unset DATABASE_URL url_re
BACKUP_PSQL=()
ATTACHMENTS="${ATTACHMENTS_DIR:-/var/lib/attachments}"
EVERY="${BACKUP_FILES_EVERY_MIN:-15}"
KEEP="${BACKUP_KEEP_DAYS:-35}"
[[ "$EVERY" =~ ^[0-9]+$ ]] && [ "$EVERY" -ge 1 ] && [ "$EVERY" -le 1440 ] || backup_fail "BACKUP_FILES_EVERY_MIN must be 1 to 1440, not '$EVERY'"
[[ "$KEEP" =~ ^[0-9]+$ ]] && [ "$KEEP" -ge 1 ] || backup_fail "BACKUP_KEEP_DAYS must be a number of days, not '$KEEP'"
DUMP_HOUR=$(((${BACKUP_HOUR_UTC:-1} + 1) % 24))

rs() { restic "${BACKUP_RESTIC_OPTS[@]}" "$@"; }
# Reading takes no lock: with Object Lock, even a lock file written and deleted is kept for 35 days.
rs_read() { restic "${BACKUP_RESTIC_OPTS[@]}" --no-lock "$@"; }

# Makes the repository the first time, and only when restic says there is none (exit 10, restic 0.17 and later). A
# repository it can't read (a refused request, a bucket's daily cap, a wrong key or passphrase) is reported as restic
# reports it, never taken for a missing one.
repo() {
  local said status
  said="$(rs_read -r "$1" cat config 2>&1 >/dev/null)" && return 0
  status=$?
  [ "$status" -eq 10 ] && { rs -r "$1" init; return; }
  echo "$said" >&2
  echo "backups: can't read the repository (restic exit $status), so not making a new one" >&2
  return "$status"
}

files() {
  repo "$BACKUP_FILES_REPO" && rs -r "$BACKUP_FILES_REPO" backup --host "$BACKUP_RESTIC_HOST" --tag files --exclude "$ATTACHMENTS/tmp" --exclude "$ATTACHMENTS/imports" --exclude "$ATTACHMENTS/exports" "$ATTACHMENTS"
}

# The roles first (without their passwords: powersync-setup gives the logins back), then the database.
DUMP_DIR=/tmp/dump
dump() {
  repo "$BACKUP_DUMPS_REPO" || return
  rm -rf "$DUMP_DIR" && mkdir -p "$DUMP_DIR" || return
  pg_dumpall --roles-only --no-role-passwords -l "$PGDATABASE" >"$DUMP_DIR/roles.sql" &&
    pg_dump --format=custom --no-owner --file "$DUMP_DIR/app.dump" &&
    (cd "$DUMP_DIR" && rs -r "$BACKUP_DUMPS_REPO" backup --host "$BACKUP_RESTIC_HOST" --tag pg_dump roles.sql app.dump)
  local status=$?
  rm -rf "$DUMP_DIR"
  return "$status"
}

restore_dump() {
  local into=/tmp/restore-dump
  rm -rf "$into" && mkdir -p "$into" || return
  rs_read -r "$BACKUP_DUMPS_REPO" restore --host "$BACKUP_RESTIC_HOST" "${1:-latest}" --target "$into" || return
  local roles app
  roles="$(find "$into" -name roles.sql -type f | head -n 1)"
  app="$(find "$into" -name app.dump -type f | head -n 1)"
  [ -n "$roles" ] && [ -n "$app" ] || { echo "backups: the dump's snapshot lacks roles.sql or app.dump" >&2; rm -rf "$into"; return 1; }
  # Roles that exist already (the database's owner) are refused one by one, and the rest made.
  psql -X -q -f "$roles" >/dev/null 2>&1
  pg_restore --no-owner --exit-on-error --dbname "$PGDATABASE" "$app"
  local status=$?
  rm -rf "$into"
  return "$status"
}

prune() {
  local r status=0
  for r in "$BACKUP_FILES_REPO" "$BACKUP_DUMPS_REPO"; do
    # --max-unused 0 repacks until nothing forgotten is left, so deleted data is really gone after KEEP days.
    repo "$r" && rs -r "$r" forget --host "$BACKUP_RESTIC_HOST" --keep-within "${KEEP}d" --prune --max-unused 0 || status=1
  done
  return "$status"
}

check() {
  repo "$BACKUP_FILES_REPO" && rs -r "$BACKUP_FILES_REPO" check --read-data-subset=5%
}

schedule() {
  if ! backup_enabled; then
    echo "backups: off (no BACKUP_REPO); waiting"
    exec sleep infinity
  fi
  [ "$BACKUP_MODE" = on ] || { echo "backups: restore-only; nothing scheduled"; exec sleep infinity; }
  trap 'exit 0' TERM INT
  local next_files=0 now
  while true; do
    now="$(date -u +%s)"
    if [ "$now" -ge "$next_files" ]; then
      backup_run files files
      next_files=$((now + EVERY * 60))
    fi
    if [ "$(date -u +%-H)" -ge "$DUMP_HOUR" ]; then
      # Pruning follows a good dump, so a failing day doesn't repack the bucket each hour.
      if backup_due pg_dump today && backup_run pg_dump dump; then backup_run prune prune; fi
      if backup_due files_check $((162 * 60)); then backup_run files_check check; fi
    fi
    sleep 60 &
    wait $!
  done
}

needs_repo() { backup_enabled || backup_fail "backups are off (no BACKUP_REPO)"; }

case "${1:-}" in
  schedule) schedule ;;
  files) needs_repo; backup_run files files ;;
  dump) needs_repo; backup_run pg_dump dump ;;
  prune) needs_repo; backup_run prune prune ;;
  check) needs_repo; backup_run files_check check ;;
  snapshots) needs_repo; rs_read -r "$BACKUP_FILES_REPO" snapshots --host "$BACKUP_RESTIC_HOST" ;;
  latest-time)
    needs_repo
    rs_read -r "$BACKUP_FILES_REPO" snapshots --host "$BACKUP_RESTIC_HOST" --latest 1 --json | grep -o '"time":"[^"]*"' | tail -n 1 | cut -d'"' -f4
    ;;
  restore)
    needs_repo
    # The snapshot's folder, into the volume: not from /, whose parent folders this user may not change.
    rs_read -r "$BACKUP_FILES_REPO" restore "${2:-latest}:$ATTACHMENTS" --host "$BACKUP_RESTIC_HOST" --target "$ATTACHMENTS"
    ;;
  restore-dump)
    needs_repo
    restore_dump "${2:-}"
    ;;
  *) backup_fail "usage: files-backups.sh schedule | files | dump | prune | check | snapshots | latest-time | restore [id] | restore-dump [id]" ;;
esac
