#!/bin/bash
# Our Postgres image's entrypoint (M7 PR 5; decision 0093): with backups on, Postgres archives its write-ahead log to
# the bucket through pgBackRest every 5 minutes at most (decision 0105), and the backup schedule starts beside it. Then
# the official image's entrypoint runs as always. With BACKUP_MODE=restore-only (a drill, or a restored copy), nothing is archived.
set -euo pipefail
source /usr/local/bin/backup-env.sh

if [ "${1:-}" = postgres ] && backup_enabled && [ "$BACKUP_MODE" = on ]; then
  # The stanza comes from the environment (BACKUP_STANZA); only warnings reach Postgres's log, not a line a segment.
  # PowerSync writes to the log every half minute, so each archive_timeout closes a segment, and each segment costs the
  # bucket a list request: 5 minutes keeps a day's to 288, inside B2's free daily cap, and the newest write within the
  # restore target of 15 minutes (decision 0105).
  set -- "$@" -c archive_mode=on -c archive_timeout=300 -c "archive_command=pgbackrest --log-level-console=warn archive-push %p"
  # Started apart from Postgres, so tini (PID 1) reaps it and Postgres never sees an unknown child.
  (setsid gosu postgres pg-backups.sh schedule </dev/null &)
fi
exec docker-entrypoint.sh "$@"
