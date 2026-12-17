#!/bin/bash
# Our Postgres image's entrypoint (M7 PR 5; decision 0093): with backups on, Postgres archives its write-ahead log to
# the bucket through pgBackRest every 60 seconds at most, and the backup schedule starts beside it. Then the official
# image's entrypoint runs as always. With BACKUP_MODE=restore-only (a drill, or a restored copy), nothing is archived.
set -euo pipefail
source /usr/local/bin/backup-env.sh

if [ "${1:-}" = postgres ] && backup_enabled && [ "$BACKUP_MODE" = on ]; then
  # The stanza comes from the environment (BACKUP_STANZA); only warnings reach Postgres's log, not a line a segment.
  set -- "$@" -c archive_mode=on -c archive_timeout=60 -c "archive_command=pgbackrest --log-level-console=warn archive-push %p"
  # Started apart from Postgres, so tini (PID 1) reaps it and Postgres never sees an unknown child.
  (setsid gosu postgres pg-backups.sh schedule </dev/null &)
fi
exec docker-entrypoint.sh "$@"
