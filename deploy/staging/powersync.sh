#!/bin/sh
# The PowerSync image's entrypoint (deploy/staging/Dockerfile, target powersync).
#   powersync.sh                  runs the service
#   powersync.sh nightly-compact  compacts bucket storage daily at COMPACT_HOUR_UTC (default 3), with PowerSync's own
#                                 command, half an hour after apps/server defragments (decision 0025); and, when
#                                 COMPACT_REQUEST_FILE is set, within a minute of apps/server writing that file after
#                                 bulk writes to databases (M3 PR 2)
#   powersync.sh compact [...]    compacts now, once (PowerSync's compact command and its options)
# PowerSync reads its HS256 key as base64url (powersync/service.yaml). Deployments keep POWERSYNC_TOKEN_SECRET, which
# apps/server signs PowerSync's tokens with, and this encodes it at start, so the key can't drift from it. PowerSync
# gets no other token secret: TOKEN_SECRET, which signs page-body and link tokens, is refused here (decision 0096).
set -eu
if [ -n "${TOKEN_SECRET:-}" ]; then
  echo "TOKEN_SECRET must not be given to PowerSync: give it POWERSYNC_TOKEN_SECRET (decision 0096)" >&2
  exit 1
fi
if [ -z "${POWERSYNC_TOKEN_SECRET:-}" ]; then
  echo "POWERSYNC_TOKEN_SECRET is required" >&2
  exit 1
fi
PS_JWT_KEY="$(printf %s "$POWERSYNC_TOKEN_SECRET" | base64 | tr '+/' '-_' | tr -d '=\n')"
export PS_JWT_KEY

case "${1:-}" in
  nightly-compact) ;;
  compact) exec node service/lib/entry.js "$@" ;;
  *) exec node service/lib/entry.js start -r unified ;;
esac

hour="${COMPACT_HOUR_UTC:-3}"
case "$hour" in
  [0-9] | 1[0-9] | 2[0-3]) ;;
  *)
    echo "COMPACT_HOUR_UTC must be 0-23, not $hour" >&2
    exit 1
    ;;
esac
request="${COMPACT_REQUEST_FILE:-}"
poll="${COMPACT_POLL_SECONDS:-60}"
case "$poll" in
  '' | *[!0-9]* | 0)
    echo "COMPACT_POLL_SECONDS must be a whole number of seconds, not $poll" >&2
    exit 1
    ;;
esac
# The last run, by its file's time: a request is a file newer than it. Kept beside the request, on the shared volume.
done_file="${request:+$request.done}"
[ -z "$done_file" ] || [ -e "$done_file" ] || touch "$done_file"
trap 'exit 0' TERM INT
while :; do
  now=$(date -u +%s)
  next=$((now - now % 86400 + hour * 3600))
  [ "$next" -gt "$now" ] || next=$((next + 86400))
  echo "compact: next run at $(date -u -d "@$next" '+%Y-%m-%d %H:%M') UTC"
  why=nightly
  while [ "$(date -u +%s)" -lt "$next" ]; do
    left=$((next - $(date -u +%s)))
    # In the background, so a stop signal ends the wait at once.
    if [ -z "$request" ]; then sleep "$left" & else sleep $((left < poll ? left : poll)) & fi
    wait $!
    if [ -n "$request" ] && [ "$request" -nt "$done_file" ]; then
      why=requested
      break
    fi
  done
  started=$(date -u +%s)
  [ -z "$done_file" ] || touch "$done_file"
  if node service/lib/entry.js compact; then
    echo "compact: $why run done in $(($(date -u +%s) - started)) s"
  else
    echo "compact: $why run failed; next at the next request or tomorrow" >&2
  fi
done
