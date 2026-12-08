#!/bin/sh
# The PowerSync image's entrypoint (deploy/staging/Dockerfile, target powersync).
#   powersync.sh                  runs the service
#   powersync.sh nightly-compact  compacts bucket storage daily at COMPACT_HOUR_UTC (default 3), with PowerSync's own
#                                 command, half an hour after apps/server defragments (decision 0025)
#   powersync.sh compact [...]    compacts now, once (PowerSync's compact command and its options)
# PowerSync reads its HS256 key as base64url (powersync/service.yaml). Deployments keep one TOKEN_SECRET and this
# encodes it at start, so the key can't drift from the secret apps/server signs with.
set -eu
if [ -z "${TOKEN_SECRET:-}" ]; then
  echo "TOKEN_SECRET is required" >&2
  exit 1
fi
PS_JWT_KEY="$(printf %s "$TOKEN_SECRET" | base64 | tr '+/' '-_' | tr -d '=\n')"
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
trap 'exit 0' TERM INT
while :; do
  now=$(date -u +%s)
  next=$((now - now % 86400 + hour * 3600))
  [ "$next" -gt "$now" ] || next=$((next + 86400))
  echo "compact: next run at $(date -u -d "@$next" '+%Y-%m-%d %H:%M') UTC"
  # In the background, so a stop signal ends the wait at once.
  sleep $((next - now)) &
  wait $!
  started=$(date -u +%s)
  if node service/lib/entry.js compact; then
    echo "compact: done in $(($(date -u +%s) - started)) s"
  else
    echo "compact: failed; next run tomorrow" >&2
  fi
done
