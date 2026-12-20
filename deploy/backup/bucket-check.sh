#!/bin/bash
# The bucket check (M7 PR 7b; deploy/backup.md; docs/design/m7-acceptance.md, "Backups and restore"): our Postgres
# image and backup service against the real bucket, then the bucket's own protections. It checks that:
#
#   - the bucket has versioning on and Object Lock in governance mode for at least 35 days;
#   - pgBackRest makes a stanza and a full backup there, archives the write-ahead log, and restores from it;
#   - restic backs up the attachments and the dump there, and restores the attachments;
#   - with the server's key, a delete only hides a file, and a locked version can't be removed;
#   - with the operator's key, governance mode can be bypassed (it removes the test file it made).
#
# Settings come from a file outside the repo, never from the command line, and are never printed:
#
#   BACKUP_PASSPHRASE, BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_REGION,
#   BACKUP_S3_KEY_ID, BACKUP_S3_SECRET              the server's settings, as in deploy/backup.md
#   BACKUP_OPERATOR_KEY_ID, BACKUP_OPERATOR_SECRET   the operator's key, which can bypass governance mode
#
# one KEY=value a line, no quotes or "export". The database's backups go to a stanza of their own ("check-" and the
# time), so a later deployment's "app" stanza is untouched; dumps/ and files/ are restic repositories the deployment
# then shares, so use the deployment's own passphrase. Restic's snapshots here are under the host "bucket-check", never
# "app", so a deployment can't restore them. The test file is removed with the operator's key, even after a failure. Needs Docker, and Node with the repo's packages installed.
#
#   deploy/backup/bucket-check.sh ~/.config/decklepad/bucket-check.env
set -euo pipefail
cd "$(dirname "$0")/../.."

SETTINGS="${1:-}"
[ -n "$SETTINGS" ] && [ -f "$SETTINGS" ] || { echo "usage: deploy/backup/bucket-check.sh <settings file>" >&2; exit 2; }

RUN="fwbc-$$"
PGPASS="test-only"
NET="$RUN-net"
PG_IMAGE="$RUN-postgres"
FILES_IMAGE="$RUN-files"
AWS_IMAGE="amazon/aws-cli:2.27.50"
STANZA="check-$(date -u +%Y%m%d%H%M%S)"
TEST_KEY="bucket-check/$RUN"
PRIVATE="$(mktemp -d)"
chmod 700 "$PRIVATE"
volumes=(pgdata attachments restored-newest restored-files)

say() { echo "--- $*"; }
containers() { docker ps -aq --filter "name=^$RUN-"; }
# Every container is named "$RUN-…", so an interrupted run removes them all, with the settings in their environment.
named() { echo "$RUN-$1-$RANDOM$RANDOM"; }
version=""
fail() {
  echo "FAILED: $*" >&2
  exit 1
}
cleanup() {
  # A run stopped after writing the test file removes it, so it isn't left locked for 35 days.
  if [ -n "$version" ] && [ -f "$PRIVATE/s3-operator.env" ]; then
    s3 operator s3api delete-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version" --bypass-governance-retention >/dev/null 2>&1 || true
  fi
  for c in $(containers); do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for v in "${volumes[@]}"; do docker volume rm -f "$RUN-$v" >/dev/null 2>&1 || true; done
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker image rm -f "$PG_IMAGE" "$FILES_IMAGE" >/dev/null 2>&1 || true
  rm -rf "$PRIVATE"
}
trap cleanup EXIT

# Reads one setting from the file without exporting the rest into this shell.
setting() { sed -n "s/^$1=//p" "$SETTINGS" | tail -n 1 | tr -d '\r'; }
for name in BACKUP_PASSPHRASE BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_REGION BACKUP_S3_KEY_ID BACKUP_S3_SECRET BACKUP_OPERATOR_KEY_ID BACKUP_OPERATOR_SECRET; do
  [ -n "$(setting "$name")" ] || fail "$name is missing from the settings file"
done
ENDPOINT="$(setting BACKUP_S3_ENDPOINT)"
BUCKET="$(setting BACKUP_S3_BUCKET)"
# An S3 call that must be refused by the bucket: it fails, and with AccessDenied, not a network or a usage error.
refused() {
  local out
  if out="$(s3 "$@" 2>&1)"; then return 1; fi
  grep -q "AccessDenied" <<<"$out" || fail "expected AccessDenied, got: $(head -c 300 <<<"$out")"
}

# Files docker reads with --env-file, so no secret is on a command line: the server's settings for our images, and
# one per key for the S3 client.
grep -E '^BACKUP_(PASSPHRASE|S3_[A-Z_]+)=' "$SETTINGS" | tr -d '\r' >"$PRIVATE/server.env"
printf 'BACKUP_REPO=s3\nBACKUP_STANZA=%s\nBACKUP_RESTIC_HOST=bucket-check\n' "$STANZA" >>"$PRIVATE/server.env"
aws_env() { printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\nAWS_DEFAULT_REGION=%s\n' "$(setting "$2")" "$(setting "$3")" "$(setting BACKUP_S3_REGION)" >"$PRIVATE/s3-$1.env"; }
aws_env server BACKUP_S3_KEY_ID BACKUP_S3_SECRET
aws_env operator BACKUP_OPERATOR_KEY_ID BACKUP_OPERATOR_SECRET
printf 'bucket check\n' >"$PRIVATE/object"
s3() {
  local who="$1"
  shift
  docker run --rm --name "$(named s3)" --env-file "$PRIVATE/s3-$who.env" -v "$PRIVATE/object:/object:ro" "$AWS_IMAGE" --endpoint-url "https://$ENDPOINT" --output json "$@"
}

say "the bucket's settings"
versioning="$(s3 operator s3api get-bucket-versioning --bucket "$BUCKET")" || fail "the operator's key couldn't read the bucket's versioning"
grep -q '"Status": "Enabled"' <<<"$versioning" || fail "versioning isn't on"
lock="$(s3 operator s3api get-object-lock-configuration --bucket "$BUCKET")" || fail "the operator's key couldn't read the bucket's Object Lock"
grep -q '"ObjectLockEnabled": "Enabled"' <<<"$lock" || fail "Object Lock isn't on"
grep -q '"Mode": "GOVERNANCE"' <<<"$lock" || fail "the default retention isn't governance mode"
days="$(sed -n 's/.*"Days": \([0-9]*\).*/\1/p' <<<"$lock")"
[ -n "$days" ] && [ "$days" -ge 35 ] || fail "the default retention is '${days:-not in days}', not at least 35 days"
echo "versioning on; Object Lock in governance mode for $days days"

say "building the images"
docker build -q -t "$PG_IMAGE" -f deploy/backup/postgres.Dockerfile deploy/backup >/dev/null
docker build -q -t "$FILES_IMAGE" -f deploy/backup/files.Dockerfile deploy/backup >/dev/null
docker network create "$NET" >/dev/null
for v in "${volumes[@]}"; do docker volume create "$RUN-$v" >/dev/null; done

start_pg() {
  local name="$1" data="$2"
  shift 2
  docker run -d --name "$name" --network "$NET" --network-alias "$name" -p 127.0.0.1::5432 \
    -e POSTGRES_USER=app -e POSTGRES_PASSWORD="$PGPASS" -e POSTGRES_DB=app --env-file "$PRIVATE/server.env" "$@" \
    -v "$RUN-$data:/var/lib/postgresql/data" "$PG_IMAGE" postgres -c wal_level=logical >/dev/null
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
files_run() { docker run --rm --name "$(named files)" --network "$NET" --env-file "$PRIVATE/server.env" -e DATABASE_URL="postgres://app:$PGPASS@$1:5432/app" -v "$RUN-$2:/var/lib/attachments" "$FILES_IMAGE" "${@:3}"; }

say "Postgres archiving to the bucket, stanza $STANZA"
PG="$RUN-pg"
port="$(start_pg "$PG" pgdata)" || fail "Postgres didn't start"
DATABASE_URL="postgres://app:$PGPASS@127.0.0.1:$port/app" node packages/db/src/bin.ts migrate >/dev/null
for _ in $(seq 600); do
  [ "$(sql "$PG" "SELECT count(*) FROM meta.backup_run WHERE kind = 'pgbackrest_full' AND ok")" -ge 1 ] && break
  sleep 1
done
[ "$(sql "$PG" "SELECT count(*) FROM meta.backup_run WHERE kind = 'pgbackrest_full' AND ok")" -ge 1 ] || fail "no full backup reached the bucket"
sql "$PG" "CREATE TABLE public.drill (n int PRIMARY KEY)" >/dev/null
sql "$PG" "INSERT INTO public.drill SELECT generate_series(1, 300)" >/dev/null
seg="$(sql "$PG" "SELECT pg_walfile_name(pg_switch_wal())")"
for _ in $(seq 120); do
  [ "$(sql "$PG" "SELECT coalesce(last_archived_wal, '') >= '$seg' FROM pg_stat_archiver")" = t ] && break
  sleep 1
done
[ "$(sql "$PG" "SELECT coalesce(last_archived_wal, '') >= '$seg' FROM pg_stat_archiver")" = t ] || fail "the write-ahead log didn't reach the bucket"

say "attachments and the dump through restic"
docker run --rm --name "$(named alpine)" -v "$RUN-attachments:/a" alpine:3.22 sh -c '
  set -e
  d=/a/files/'"$(printf '%064d' 0)"'
  mkdir -p "$d"; printf "w_1" > "$d/workspace"
  head -c 200000 /dev/urandom > /tmp/f; h=$(sha256sum /tmp/f | cut -c1-64); mkdir -p "$d/${h:0:2}"; mv /tmp/f "$d/${h:0:2}/$h"
  chown -R 1000:1000 /a && chmod -R go-rwx /a'
files_run "$PG" attachments files >/dev/null || fail "the attachments' backup failed"
files_run "$PG" attachments dump >/dev/null || fail "the dump failed"
files_run "$PG" attachments check >/dev/null || fail "restic's check failed"

say "restoring the database and the attachments from the bucket"
docker stop "$PG" >/dev/null
docker run --rm --name "$(named restore)" --env-file "$PRIVATE/server.env" -e BACKUP_MODE=restore-only -e POSTGRES_USER=app -v "$RUN-restored-newest:/var/lib/postgresql/data" \
  -u postgres --entrypoint pg-backups.sh "$PG_IMAGE" restore >/dev/null || fail "restoring the database failed"
start_pg "$RUN-newest" restored-newest -e BACKUP_MODE=restore-only >/dev/null
for _ in $(seq 60); do [ "$(sql "$RUN-newest" "SELECT pg_is_in_recovery()")" = f ] && break; sleep 1; done
[ "$(sql "$RUN-newest" "SELECT count(*) FROM public.drill")" = 300 ] || fail "the restored database has $(sql "$RUN-newest" "SELECT count(*) FROM public.drill") rows, not 300"
files_run "$RUN-newest" restored-files restore >/dev/null || fail "restoring the attachments failed"
sums() { docker run --rm --name "$(named sums)" -v "$RUN-$1:/a:ro" alpine:3.22 sh -c 'cd /a && find files -type f | sort | xargs sha256sum'; }
[ -n "$(sums restored-files)" ] && [ "$(sums attachments)" = "$(sums restored-files)" ] || fail "the restored attachments differ"

say "Object Lock: the server's key only hides a file, and can't remove a locked version"
put="$(s3 server s3api put-object --bucket "$BUCKET" --key "$TEST_KEY" --body /object)" || fail "the server's key couldn't write a test file"
version="$(sed -n 's/.*"VersionId": "\([^"]*\)".*/\1/p' <<<"$put")"
[ -n "$version" ] || fail "writing the test file gave no version"
head="$(s3 operator s3api head-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version")" || fail "the test file can't be read"
grep -q '"ObjectLockMode": "GOVERNANCE"' <<<"$head" || fail "a new file isn't locked in governance mode"
s3 server s3api delete-object --bucket "$BUCKET" --key "$TEST_KEY" >/dev/null || fail "the server's key couldn't hide a file"
if s3 server s3api head-object --bucket "$BUCKET" --key "$TEST_KEY" >/dev/null 2>&1; then fail "a deleted file can still be read"; fi
s3 server s3api head-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version" >/dev/null || fail "the hidden version is gone"
refused server s3api delete-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version" || fail "the server's key removed a locked version"
refused server s3api delete-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version" --bypass-governance-retention \
  || fail "the server's key bypassed governance mode"
# The control: the operator's key may delete versions, so its refusal without the bypass can only be the lock's.
refused operator s3api delete-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version" \
  || fail "the operator's key removed a locked version without asking to bypass: the file isn't locked"
echo "a delete hid the file; removing the locked version was refused, for the server's key with and without the bypass, and for the operator's without it"

say "the operator's key can bypass governance mode"
s3 operator s3api delete-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version" --bypass-governance-retention >/dev/null \
  || fail "the operator's key couldn't remove the locked test version"
if s3 operator s3api head-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$version" >/dev/null 2>&1; then
  fail "the operator's key was answered, but the locked version is still there"
fi
version=""
versions="$(s3 operator s3api list-object-versions --bucket "$BUCKET" --prefix "$TEST_KEY")" || fail "the operator's key couldn't list the test file's versions"
for marker in $(sed -n 's/.*"VersionId": "\([^"]*\)".*/\1/p' <<<"$versions"); do
  s3 operator s3api delete-object --bucket "$BUCKET" --key "$TEST_KEY" --version-id "$marker" --bypass-governance-retention >/dev/null || true
done

echo "bucket check: all passed (stanza $STANZA)"
