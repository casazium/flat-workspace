#!/bin/bash
# Sourced by the backup scripts (M7 PR 5; decision 0093; deploy/backup.md): reads the deployment's BACKUP_* settings
# and sets pgBackRest's and restic's own variables from them, so no secret is written to a file.
#
#   BACKUP_REPO          "s3" for the bucket; an absolute path for a folder (the tests); empty for no backups
#   BACKUP_PASSPHRASE    encrypts every backup; at least 20 characters. Lose it and the backups are unreadable.
#   BACKUP_MODE          "on" (the default), or "restore-only": restores read the repository, nothing is written to it
#   BACKUP_S3_ENDPOINT   the bucket's S3 endpoint, a host name (e.g. s3.us-west-004.backblazeb2.com)
#   BACKUP_S3_BUCKET, BACKUP_S3_REGION, BACKUP_S3_KEY_ID, BACKUP_S3_SECRET
#   BACKUP_S3_URI_STYLE  "host" (the default) or "path"
#   BACKUP_STANZA        pgBackRest's name for this database cluster, "app" unless set. A new cluster (an empty data
#                        volume, a dump restored) can't archive into an older cluster's stanza: give it a new name
#   BACKUP_HOUR_UTC      the hour the database's daily backup starts, 0 to 23 (1 unless set); the dump an hour later
#   BACKUP_RESTIC_HOST   the host name restic's snapshots are taken, restored and pruned under ("app" unless set); the
#                        bucket check (bucket-check.sh) uses its own, so a deployment never restores its test files
#
# The bucket holds three prefixes: pgbackrest/ (the database and its write-ahead log), dumps/ (the nightly pg_dump) and
# files/ (the attachments), each with its own retention.

backup_fail() {
  echo "backups: $*" >&2
  exit 2
}

BACKUP_MODE="${BACKUP_MODE:-on}"
case "$BACKUP_MODE" in on | restore-only) ;; *) backup_fail "BACKUP_MODE must be on or restore-only, not '$BACKUP_MODE'" ;; esac

# Whether backups are set up at all.
backup_enabled() { [ -n "${BACKUP_REPO:-}" ]; }

if backup_enabled; then
  BACKUP_PASSPHRASE="${BACKUP_PASSPHRASE:-}"
  [ "${#BACKUP_PASSPHRASE}" -ge 20 ] || backup_fail "BACKUP_PASSPHRASE must be at least 20 characters"
  BACKUP_STANZA="${BACKUP_STANZA:-app}"
  [[ "$BACKUP_STANZA" =~ ^[A-Za-z0-9_-]{1,40}$ ]] || backup_fail "BACKUP_STANZA must be letters, digits, - and _, not '$BACKUP_STANZA'"
  BACKUP_HOUR_UTC="${BACKUP_HOUR_UTC:-1}"
  [[ "$BACKUP_HOUR_UTC" =~ ^([0-9]|1[0-9]|2[0-3])$ ]] || backup_fail "BACKUP_HOUR_UTC must be an hour, 0 to 23, not '$BACKUP_HOUR_UTC'"
  BACKUP_RESTIC_HOST="${BACKUP_RESTIC_HOST:-app}"
  [[ "$BACKUP_RESTIC_HOST" =~ ^[A-Za-z0-9_-]{1,40}$ ]] || backup_fail "BACKUP_RESTIC_HOST must be letters, digits, - and _, not '$BACKUP_RESTIC_HOST'"
  export PGBACKREST_STANZA="$BACKUP_STANZA"
  export PGBACKREST_REPO1_CIPHER_TYPE=aes-256-cbc
  export PGBACKREST_REPO1_CIPHER_PASS="$BACKUP_PASSPHRASE"
  # Restorable to any moment in the last 14 days: fulls are kept until the newest one older than 14 days is expired.
  export PGBACKREST_REPO1_RETENTION_FULL_TYPE=time
  export PGBACKREST_REPO1_RETENTION_FULL=14
  export PGBACKREST_REPO1_BUNDLE=y
  export PGBACKREST_COMPRESS_TYPE=zst
  export PGBACKREST_START_FAST=y
  export PGBACKREST_LOG_LEVEL_CONSOLE=info
  export PGBACKREST_LOG_LEVEL_FILE=off
  export PGBACKREST_PG1_PATH="${PGDATA:-/var/lib/postgresql/data}"
  export PGBACKREST_PG1_SOCKET_PATH=/var/run/postgresql
  export PGBACKREST_PG1_USER="${POSTGRES_USER:-postgres}"
  export RESTIC_PASSWORD="$BACKUP_PASSPHRASE"
  # Options every restic call takes (restic has no variable for these).
  BACKUP_RESTIC_OPTS=()
  case "$BACKUP_REPO" in
    s3)
      for name in BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_REGION BACKUP_S3_KEY_ID BACKUP_S3_SECRET; do
        [ -n "${!name:-}" ] || backup_fail "$name is needed when BACKUP_REPO is s3"
      done
      [[ "$BACKUP_S3_ENDPOINT" =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || backup_fail "BACKUP_S3_ENDPOINT must be a host name, without https://"
      export PGBACKREST_REPO1_TYPE=s3
      export PGBACKREST_REPO1_PATH=/pgbackrest
      export PGBACKREST_REPO1_S3_ENDPOINT="$BACKUP_S3_ENDPOINT"
      export PGBACKREST_REPO1_S3_BUCKET="$BACKUP_S3_BUCKET"
      export PGBACKREST_REPO1_S3_REGION="$BACKUP_S3_REGION"
      export PGBACKREST_REPO1_S3_KEY="$BACKUP_S3_KEY_ID"
      export PGBACKREST_REPO1_S3_KEY_SECRET="$BACKUP_S3_SECRET"
      export PGBACKREST_REPO1_S3_URI_STYLE="${BACKUP_S3_URI_STYLE:-host}"
      export AWS_ACCESS_KEY_ID="$BACKUP_S3_KEY_ID"
      export AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET"
      export AWS_DEFAULT_REGION="$BACKUP_S3_REGION"
      case "${BACKUP_S3_URI_STYLE:-host}" in
        host) BACKUP_RESTIC_OPTS=(-o s3.bucket-lookup=dns) ;;
        path) BACKUP_RESTIC_OPTS=(-o s3.bucket-lookup=path) ;;
        *) backup_fail "BACKUP_S3_URI_STYLE must be host or path, not '$BACKUP_S3_URI_STYLE'" ;;
      esac
      BACKUP_RESTIC_BASE="s3:https://$BACKUP_S3_ENDPOINT/$BACKUP_S3_BUCKET"
      ;;
    /*)
      export PGBACKREST_REPO1_TYPE=posix
      export PGBACKREST_REPO1_PATH="$BACKUP_REPO/pgbackrest"
      BACKUP_RESTIC_BASE="$BACKUP_REPO"
      ;;
    *) backup_fail "BACKUP_REPO must be s3 or an absolute path, not '$BACKUP_REPO'" ;;
  esac
  export BACKUP_FILES_REPO="$BACKUP_RESTIC_BASE/files"
  export BACKUP_DUMPS_REPO="$BACKUP_RESTIC_BASE/dumps"
fi

# Records a run in meta.backup_run, for the API server's watch: kind, ok (true/false), when it started, and a detail.
# Never fails the caller: a database that can't be written to is logged, and the watch then tells of a missed backup.
backup_record() {
  local kind="$1" ok="$2" started="$3" detail="${4:-}"
  # Cut to the column's 4,000 characters in SQL: bash would count bytes, and could split a character.
  psql "${BACKUP_PSQL[@]}" -X -q -v ON_ERROR_STOP=1 -v kind="$kind" -v ok="$ok" -v started="$started" -v detail="$detail" >/dev/null <<'SQL' || echo "backups: recording the $kind run failed" >&2
INSERT INTO meta.backup_run (kind, ok, started_at, detail) VALUES (:'kind', :'ok', :'started', left(:'detail', 4000));
SQL
}

# Runs a command as one kind of backup, recording how it went; the last lines of its output are the detail of a failure.
backup_run() {
  local kind="$1"
  shift
  local started out status
  started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  out="$(mktemp)"
  echo "backups: $kind starting"
  "$@" >"$out" 2>&1
  status=$?
  cat "$out"
  if [ "$status" -eq 0 ]; then
    echo "backups: $kind done"
    backup_record "$kind" true "$started" ""
  else
    echo "backups: $kind failed ($status)" >&2
    backup_record "$kind" false "$started" "exit $status: $(tail -n 5 "$out" | tr '\n' ' ')"
  fi
  rm -f "$out"
  return "$status"
}

# Whether a run of these kinds (comma-separated) finished in a window: "today" (since midnight UTC) or a number of
# minutes back; only successful ones with "ok". Answers 0 for yes, 1 for no, 2 when the database can't be asked.
backup_found() {
  local kinds="$1" only_ok="$2" within="$3" found
  found="$(psql "${BACKUP_PSQL[@]}" -X -A -t -v ON_ERROR_STOP=1 -v kinds="$kinds" -v only_ok="$only_ok" -v within="$within" 2>/dev/null <<'SQL'
SELECT count(*) > 0 FROM meta.backup_run
 WHERE kind = ANY (string_to_array(:'kinds', ',')) AND (ok OR NOT :'only_ok'::boolean)
   AND finished_at >= CASE WHEN :'within' = 'today' THEN date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'
                           ELSE now() - make_interval(mins => nullif(:'within', 'today')::int) END;
SQL
)" || return 2
  case "$found" in t) return 0 ;; f) return 1 ;; *) return 2 ;; esac
}

# Whether a scheduled job is due: no success in its window, and no attempt in the last hour, so a failing one is tried
# hourly rather than every minute. When the database can't be asked, it isn't due: the watch tells of it if it lasts.
backup_due() {
  local kinds="$1" window="$2" status
  backup_found "$kinds" true "$window"
  status=$?
  [ "$status" -eq 1 ] || return 1
  backup_found "$kinds" false 60
  status=$?
  [ "$status" -eq 1 ]
}
