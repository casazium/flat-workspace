#!/bin/bash
# The backups end to end (M7 PR 5; docs/design/m7-beta.md, "Testing"): our Postgres image and the backup service, with
# pgBackRest and restic writing to a folder rather than a bucket, against throwaway containers. It backs up, writes
# more, restores the database to a moment between and to its newest, restores the nightly dump and the attachments,
# and compares what came back. Needs Docker, and Node with the repo's packages installed (for the migrations).
#
#   deploy/backup/test.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

RUN="fwbk-$$"
RUNNER_LOG="$(mktemp)"
PASS="a-test-passphrase-of-length"
PGPASS="test-only"
NET="$RUN-net"
PG_IMAGE="$RUN-postgres"
FILES_IMAGE="$RUN-files"
# Every container is named "$RUN-…", so it's found by name: some are started in a subshell.
containers() { docker ps -aq --filter "name=^$RUN-"; }
volumes=(repo pgdata attachments restic-cache restored-pitr restored-newest restored-files pgdata-dump pgdata-plain pgdata-clash)

say() { echo "--- $*"; }
fail() {
  echo "FAILED: $*" >&2
  for c in $(containers); do
    echo "--- logs of $(docker inspect -f '{{.Name}}' "$c")" >&2
    docker logs --tail 40 "$c" >&2 || true
  done
  exit 1
}
cleanup() {
  for c in $(containers); do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for v in "${volumes[@]}"; do docker volume rm -f "$RUN-$v" >/dev/null 2>&1 || true; done
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker image rm -f "$PG_IMAGE" "$FILES_IMAGE" >/dev/null 2>&1 || true
  rm -f "$RUNNER_LOG"
}
trap cleanup EXIT

say "building the images"
docker build -q -t "$PG_IMAGE" -f deploy/backup/postgres.Dockerfile deploy/backup >/dev/null
docker build -q -t "$FILES_IMAGE" -f deploy/backup/files.Dockerfile deploy/backup >/dev/null
docker network create "$NET" >/dev/null
for v in "${volumes[@]}"; do docker volume create "$RUN-$v" >/dev/null; done
# The repository folder is written by both images' users: postgres (999), and the backup service's (1000).
docker run --rm -v "$RUN-repo:/backups" alpine:3.22 sh -c 'chown 1000:1000 /backups && mkdir -p /backups/pgbackrest && chown 999:999 /backups/pgbackrest'

backup_env=(-e BACKUP_REPO=/backups -e BACKUP_PASSPHRASE="$PASS")
# Starts Postgres from our image on a data volume; prints the host port.
start_pg() {
  local name="$1" data="$2"
  shift 2
  docker run -d --name "$name" --network "$NET" --network-alias "$name" -p 127.0.0.1::5432 \
    -e POSTGRES_USER=app -e POSTGRES_PASSWORD="$PGPASS" -e POSTGRES_DB=app "$@" \
    -v "$RUN-$data:/var/lib/postgresql/data" -v "$RUN-repo:/backups" \
    "$PG_IMAGE" postgres -c wal_level=logical >/dev/null
  for _ in $(seq 120); do
    if docker exec "$name" pg_isready -q -h 127.0.0.1 -U app -d app 2>/dev/null; then
      docker port "$name" 5432 | head -n 1 | sed 's/.*://'
      return
    fi
    sleep 1
  done
  fail "$name didn't start"
}
sql() { docker exec -i "$1" psql -X -A -t -v ON_ERROR_STOP=1 -h 127.0.0.1 -U app -d app -c "$2"; }
# Writes, ends the write-ahead log's segment, and waits until that segment itself is archived.
archived() {
  local seg
  sql "$1" "SET client_min_messages = warning; CREATE TABLE IF NOT EXISTS public.ping (at timestamptz); INSERT INTO public.ping VALUES (now())" >/dev/null
  seg="$(sql "$1" "SELECT pg_walfile_name(pg_switch_wal() - 1)")"
  for _ in $(seq 90); do
    [ "$(sql "$1" "SELECT coalesce(last_archived_wal, '') >= '$seg' FROM pg_stat_archiver")" = t ] && return 0
    sleep 1
  done
  return 1
}
files_run() { docker run --rm --network "$NET" "${backup_env[@]}" -e DATABASE_URL="postgres://app:$PGPASS@$1:5432/app" -v "$RUN-repo:/backups" -v "$RUN-$2:/var/lib/attachments" -v "$RUN-restic-cache:/var/cache/restic" "$FILES_IMAGE" "${@:3}"; }

say "Postgres with backups on, migrated"
PG="$RUN-pg"
port="$(start_pg "$PG" pgdata "${backup_env[@]}")"
DATABASE_URL="postgres://app:$PGPASS@127.0.0.1:$port/app" node packages/db/src/bin.ts migrate >/dev/null
[ "$(sql "$PG" "SHOW archive_mode")" = on ] || fail "archiving isn't on"
[ "$(sql "$PG" "SHOW archive_timeout")" = 5min ] || fail "a segment isn't closed every 5 minutes: archive_timeout is $(sql "$PG" "SHOW archive_timeout")"

say "the schedule makes the stanza and a first full backup"
for _ in $(seq 180); do
  [ "$(sql "$PG" "SELECT count(*) FROM meta.backup_run WHERE kind = 'pgbackrest_full' AND ok")" -ge 1 ] && break
  sleep 1
done
[ "$(sql "$PG" "SELECT count(*) FROM meta.backup_run WHERE kind = 'pgbackrest_full' AND ok")" -ge 1 ] || fail "no full backup was recorded"

say "writing, a differential backup, a moment, then more"
sql "$PG" "CREATE TABLE public.drill (n int PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp())" >/dev/null
sql "$PG" "INSERT INTO public.drill (n) SELECT generate_series(1, 100)" >/dev/null
docker exec -u postgres "$PG" pg-backups.sh diff >/dev/null || fail "the differential backup failed"
sql "$PG" "INSERT INTO public.drill (n) SELECT generate_series(101, 200)" >/dev/null
sleep 1
# Given an hour ahead of UTC, as an operator might, to check it's converted.
moment="$(sql "$PG" "SELECT to_char(clock_timestamp() AT TIME ZONE 'Etc/GMT-1', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"+01:00\"')")"
sleep 1
sql "$PG" "INSERT INTO public.drill (n) SELECT generate_series(201, 300)" >/dev/null
archived "$PG" || fail "the newest writes weren't archived"

say "attachments, the dump, pruning and the check"
docker run --rm -v "$RUN-attachments:/a" alpine:3.22 sh -c '
  set -e
  for i in 1 2 3; do
    d=/a/files/'"$(printf '%064d' 0)"'
    mkdir -p "$d/ab"; printf "w_1" > "$d/workspace"
    head -c 200000 /dev/urandom > /tmp/f; h=$(sha256sum /tmp/f | cut -c1-64); mkdir -p "$d/${h:0:2}"; mv /tmp/f "$d/${h:0:2}/$h"
  done
  mkdir -p /a/tmp /a/imports/i_1 /a/exports/x_1 && echo export > /a/exports/x_1/export.zip && echo partial > /a/tmp/upload && echo import > /a/imports/i_1/upload.zip
  # As the server leaves them: its user owns them, and no one else may read them.
  chown -R 1000:1000 /a && chmod -R go-rwx /a'
files_run "$PG" attachments files >/dev/null || fail "the attachments' backup failed"
# restic kept its cache on the volume, owned by the service's user, so the next container needn't download it again.
cached="$(docker run --rm -v "$RUN-restic-cache:/c" alpine:3.22 sh -c 'find /c -type f | wc -l; stat -c %u /c')"
[ "$(echo "$cached" | head -1)" -gt 0 ] || fail "restic left nothing in its cache volume"
[ "$(echo "$cached" | tail -1)" = 1000 ] || fail "restic's cache volume isn't the service user's"
files_run "$PG" attachments dump >/dev/null || fail "the dump failed"
files_run "$PG" attachments prune >/dev/null || fail "pruning failed"
files_run "$PG" attachments check >/dev/null || fail "the check failed"
for kind in pgbackrest_full pgbackrest_diff files pg_dump prune files_check; do
  [ "$(sql "$PG" "SELECT count(*) FROM meta.backup_run WHERE kind = '$kind' AND ok")" -ge 1 ] || fail "no successful $kind run was recorded"
done
taken="$(files_run "$PG" attachments latest-time)"
[[ "$taken" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]] || fail "latest-time printed '$taken'"

say "a repository that can't be read isn't taken for a missing one"
mode="$(docker run --rm -v "$RUN-repo:/backups" alpine:3.22 stat -c %a /backups/files/config)"
keys() { docker run --rm -v "$RUN-repo:/backups" alpine:3.22 sh -c 'ls /backups/files/keys | wc -l'; }
before="$(keys)"
docker run --rm -v "$RUN-repo:/backups" alpine:3.22 chmod 000 /backups/files/config
said="$(files_run "$PG" attachments files 2>&1)" && fail "the attachments' backup ran on a repository it can't read"
echo "$said" | grep -q "so not making a new one" || fail "an unreadable repository wasn't reported as such: $said"
echo "$said" | grep -q "create key in repository" && fail "an unreadable repository was made again"
[ "$(keys)" = "$before" ] || fail "an unreadable repository was given another key"
docker run --rm -v "$RUN-repo:/backups" alpine:3.22 chmod "$mode" /backups/files/config
files_run "$PG" attachments files >/dev/null || fail "the attachments' backup failed once the repository could be read again"

say "a failed run is recorded as failed"
files_run "$PG" attachments restore no-such-snapshot >/dev/null 2>&1 && fail "restoring a missing snapshot succeeded"
docker run --rm --network "$NET" -e BACKUP_REPO=/backups -e BACKUP_PASSPHRASE=wrong-passphrase-of-length -e DATABASE_URL="postgres://app:$PGPASS@$PG:5432/app" \
  -v "$RUN-repo:/backups" -v "$RUN-attachments:/var/lib/attachments" "$FILES_IMAGE" files >/dev/null 2>&1 && fail "a backup with the wrong passphrase succeeded"
[ "$(sql "$PG" "SELECT count(*) FROM meta.backup_run WHERE kind = 'files' AND NOT ok AND detail <> ''")" -ge 1 ] || fail "the failed run wasn't recorded with its detail"

say "restoring the database to the moment between"
docker stop "$PG" >/dev/null
docker run --rm "${backup_env[@]}" -e BACKUP_MODE=restore-only -e POSTGRES_USER=app -v "$RUN-restored-pitr:/var/lib/postgresql/data" -v "$RUN-repo:/backups" \
  -u postgres --entrypoint pg-backups.sh "$PG_IMAGE" restore "$moment" >"$RUNNER_LOG" 2>&1 || { cat "$RUNNER_LOG" >&2; fail "restoring to $moment failed"; }
start_pg "$RUN-pitr" restored-pitr "${backup_env[@]}" -e BACKUP_MODE=restore-only >/dev/null
for _ in $(seq 60); do [ "$(sql "$RUN-pitr" "SELECT pg_is_in_recovery()")" = f ] && break; sleep 1; done
[ "$(sql "$RUN-pitr" "SELECT count(*) FROM public.drill")" = 200 ] || fail "the restore to $moment has $(sql "$RUN-pitr" "SELECT count(*) FROM public.drill") rows, not 200"
[ "$(sql "$RUN-pitr" "SHOW archive_mode")" = off ] || fail "a restore-only copy archives"

say "restoring the database to its newest moment"
docker run --rm "${backup_env[@]}" -e BACKUP_MODE=restore-only -e POSTGRES_USER=app -v "$RUN-restored-newest:/var/lib/postgresql/data" -v "$RUN-repo:/backups" \
  -u postgres --entrypoint pg-backups.sh "$PG_IMAGE" restore >/dev/null || fail "restoring to the newest moment failed"
start_pg "$RUN-newest" restored-newest "${backup_env[@]}" -e BACKUP_MODE=restore-only >/dev/null
for _ in $(seq 60); do [ "$(sql "$RUN-newest" "SELECT pg_is_in_recovery()")" = f ] && break; sleep 1; done
[ "$(sql "$RUN-newest" "SELECT count(*) FROM public.drill")" = 300 ] || fail "the newest restore has $(sql "$RUN-newest" "SELECT count(*) FROM public.drill") rows, not 300"
docker run --rm -u postgres --entrypoint pg-backups.sh "$PG_IMAGE" restore 2>/dev/null && fail "a restore ran with backups off"
docker run --rm "${backup_env[@]}" -u postgres -v "$RUN-restored-newest:/var/lib/postgresql/data" -v "$RUN-repo:/backups" --entrypoint pg-backups.sh "$PG_IMAGE" restore 2>/dev/null \
  && fail "a restore ran over a data folder that holds a database"
docker run --rm "${backup_env[@]}" -u postgres --entrypoint pg-backups.sh "$PG_IMAGE" restore "yesterday" 2>/dev/null && fail "a restore took a moment that isn't a time"

say "restoring the nightly dump into a new cluster, which archives into a stanza of its own"
start_pg "$RUN-dump" pgdata-dump "${backup_env[@]}" -e BACKUP_STANZA=app-2 >/dev/null
files_run "$RUN-dump" attachments restore-dump >/dev/null || fail "restoring the dump failed"
archived "$RUN-dump" || fail "a new cluster with its own stanza doesn't archive"

say "a daily job is due once its window has passed, then waits an hour after a try, and waits when it can't ask"
# backup_due's answer, against a database at $1: 0 for due.
due() {
  docker run --rm --network "$NET" -e BACKUP_REPO=/backups -e BACKUP_PASSPHRASE="$PASS" --entrypoint bash "$FILES_IMAGE" -c \
    'source /usr/local/bin/backup-env.sh; BACKUP_PSQL=("$0"); backup_due "$1" "$2"; echo $?' "postgres://app:$PGPASS@$1:5432/app" "$2" "$3"
}
# The newest restored copy holds every run recorded above, all from the last few minutes.
[ "$(due "$RUN-newest" pg_dump today)" = 1 ] || fail "a dump done today is due"
[ "$(due "$RUN-newest" pg_dump 0)" = 1 ] || fail "a dump tried in the last hour is due"
sql "$RUN-newest" "UPDATE meta.backup_run SET started_at = started_at - interval '2 hours', finished_at = finished_at - interval '2 hours'" >/dev/null
[ "$(due "$RUN-newest" pg_dump 60)" = 0 ] || fail "a dump last done two hours ago isn't due in a one-hour window"
[ "$(due "$RUN-newest" pg_dump 180)" = 1 ] || fail "a dump done two hours ago is due in a three-hour window"
[ "$(due "$RUN-nowhere" pg_dump 60)" = 1 ] || fail "a job is due when the database can't be asked"
[ "$(sql "$RUN-dump" "SELECT count(*) FROM public.drill")" = 300 ] || fail "the dump has $(sql "$RUN-dump" "SELECT count(*) FROM public.drill") rows, not 300"
[ "$(sql "$RUN-dump" "SELECT count(*) FROM meta.migration")" = "$(sql "$RUN-newest" "SELECT count(*) FROM meta.migration")" ] || fail "the dump lacks migrations"

say "restoring the attachments into an empty volume"
files_run "$PG" restored-files restore >/dev/null || fail "restoring the attachments failed"
sums() { docker run --rm -v "$RUN-$1:/a:ro" alpine:3.22 sh -c 'cd /a && find files -type f | sort | xargs sha256sum'; }
[ "$(sums attachments)" = "$(sums restored-files)" ] || fail "the restored attachments differ"
[ "$(docker run --rm -v "$RUN-restored-files:/a:ro" alpine:3.22 sh -c 'find /a ! -user 1000 | wc -l')" = 0 ] || fail "restored files aren't the server's"
[ "$(docker run --rm --entrypoint id "$FILES_IMAGE" -u)" = 1000 ] || fail "the backup service runs as $(docker run --rm --entrypoint id "$FILES_IMAGE" -u), not the server's user"
[ -n "$(sums restored-files)" ] || fail "no attachments were restored"
docker run --rm -v "$RUN-restored-files:/a:ro" alpine:3.22 test ! -e /a/tmp/upload || fail "an upload in progress was backed up"
docker run --rm -v "$RUN-restored-files:/a:ro" alpine:3.22 test ! -e /a/imports || fail "an import's upload was backed up"
docker run --rm -v "$RUN-restored-files:/a:ro" alpine:3.22 test ! -e /a/exports || fail "an export was backed up"

say "a new cluster on the old stanza is told to take a new one"
start_pg "$RUN-clash" pgdata-clash "${backup_env[@]}" >/dev/null
for _ in $(seq 60); do docker logs "$RUN-clash" 2>&1 | grep -q "set BACKUP_STANZA to a new name" && break; sleep 1; done
docker logs "$RUN-clash" 2>&1 | grep -q "set BACKUP_STANZA to a new name" || fail "a clashing stanza wasn't told"
docker rm -f "$RUN-clash" >/dev/null

say "plain Postgres without BACKUP_REPO"
start_pg "$RUN-plain" pgdata-plain >/dev/null
[ "$(sql "$RUN-plain" "SHOW archive_mode")" = off ] || fail "Postgres archives without BACKUP_REPO"
docker run --rm -e BACKUP_REPO=/backups -e BACKUP_PASSPHRASE=short "$PG_IMAGE" true 2>/dev/null && fail "a short passphrase was taken"
# The tests write to a folder, so nothing here uses TLS: without CA certificates the image can't reach a real bucket.
for image in "$PG_IMAGE" "$FILES_IMAGE"; do
  docker run --rm --entrypoint sh "$image" -c 'test -s /etc/ssl/certs/ca-certificates.crt' || fail "$image has no CA certificates, so it can't reach the bucket over TLS"
done
docker run --rm -e BACKUP_REPO=relative -e BACKUP_PASSPHRASE="$PASS" "$PG_IMAGE" true 2>/dev/null && fail "a relative BACKUP_REPO was taken"
docker run --rm -e BACKUP_REPO=s3 -e BACKUP_PASSPHRASE="$PASS" "$PG_IMAGE" true 2>/dev/null && fail "s3 was taken without its settings"
docker run --rm "${backup_env[@]}" -e BACKUP_HOUR_UTC=24 "$PG_IMAGE" true 2>/dev/null && fail "an hour past 23 was taken"
docker run --rm "${backup_env[@]}" -e BACKUP_STANZA="a b" "$PG_IMAGE" true 2>/dev/null && fail "a stanza with a space was taken"
env_ok() { docker run --rm "${backup_env[@]}" "$@" --entrypoint bash "$FILES_IMAGE" -c 'source /usr/local/bin/backup-env.sh' 2>/dev/null; }
env_ok -e BACKUP_RESTIC_HOST=bucket-check || fail "a restic host of letters and - was refused"
env_ok -e BACKUP_RESTIC_HOST="a/b" && fail "a restic host with a slash was taken"

echo "backups: all passed"
