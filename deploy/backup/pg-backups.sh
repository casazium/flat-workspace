#!/bin/bash
# The database's backups with pgBackRest (M7 PR 5; decision 0093; deploy/backup.md, deploy/restore.md). Runs as the
# postgres user inside our Postgres image.
#
#   pg-backups.sh schedule          what the entrypoint starts: the stanza made if needed, a full backup at once if
#                                   there is none, then each day at BACKUP_HOUR_UTC (1 unless set) a full backup if the
#                                   last is 6 days old or more, else a differential (each expires what's past 14
#                                   days); a failed one is tried again hourly
#   pg-backups.sh full|diff         one backup now, recorded like a scheduled one
#   pg-backups.sh info              what the repository holds
#   pg-backups.sh restore [moment]  into an empty data folder, with Postgres stopped: to `moment` (an ISO time with a
#                                   time zone, e.g. 2027-01-05T10:15:00Z), or to the newest moment without one
set -uo pipefail
source /usr/local/bin/backup-env.sh

BACKUP_PSQL=(-h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}")

# A backup expires what's past retention itself when it succeeds.
backup() { backup_run "pgbackrest_$1" pgbackrest backup --type="$1"; }

ready() { pg_isready -q -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}"; }

schedule() {
  backup_enabled || backup_fail "backups are off (no BACKUP_REPO)"
  # The first start's init scripts run Postgres on its socket and stop it, so wait until it stays up.
  until ready && sleep 5 && ready; do sleep 2; done
  local out
  until out="$(pgbackrest stanza-create 2>&1)"; do
    echo "$out" >&2
    if grep -q "do not match" <<<"$out"; then
      # A new cluster (an empty data volume, a dump restored) against an older cluster's backups: its write-ahead log
      # can't be archived, and piles up until the disk fills. The watch emails "archiving is failing".
      echo "backups: stanza $PGBACKREST_STANZA belongs to another database cluster: set BACKUP_STANZA to a new name (deploy/backup.md)" >&2
    else
      echo "backups: making the stanza failed; trying again in a minute" >&2
    fi
    sleep 60
  done
  echo "$out"
  pgbackrest check || echo "backups: pgbackrest check failed; archiving may not work yet" >&2
  if ! pgbackrest info --output=json | grep -q '"label"'; then backup full; fi
  while true; do
    if [ "$(date -u +%-H)" -ge "$BACKUP_HOUR_UTC" ] && backup_due pgbackrest_full,pgbackrest_diff today; then
      backup_found pgbackrest_full true $((144 * 60))
      case $? in
        0) backup diff ;;
        1) backup full ;;
      esac
    fi
    sleep 60
  done
}

restore() {
  backup_enabled || backup_fail "backups are off (no BACKUP_REPO)"
  local data="$PGBACKREST_PG1_PATH"
  if [ -e "$data/PG_VERSION" ]; then backup_fail "$data already holds a database: restore into an empty folder"; fi
  if [ -z "${1:-}" ]; then
    pgbackrest restore --type=default
  else
    # ISO's form in, pgBackRest's out, in UTC: "2027-01-05T11:15:00.123456+01:00" is "2027-01-05 10:15:00.123+00".
    [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}[T\ ][0-9]{2}:[0-9]{2}(:[0-9]{2})?(\.[0-9]+)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$ ]] || backup_fail "the moment must be an ISO time with a time zone, such as 2027-01-05T10:15:00Z"
    local target
    target="$(date -u -d "$1" '+%Y-%m-%d %H:%M:%S.%3N+00')" || backup_fail "the moment must be an ISO time with a time zone, such as 2027-01-05T10:15:00Z"
    pgbackrest restore --type=time --target="$target" --target-action=promote
  fi
}

case "${1:-}" in
  schedule) schedule ;;
  full | diff) backup_enabled || backup_fail "backups are off (no BACKUP_REPO)"; backup "$1" ;;
  info) pgbackrest info ;;
  restore) restore "${2:-}" ;;
  *) backup_fail "usage: pg-backups.sh schedule | full | diff | info | restore [moment]" ;;
esac
