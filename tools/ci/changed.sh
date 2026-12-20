#!/usr/bin/env sh
# Prints "true" if this CI run must test what matches the extended regex in $1, "false" if nothing it covers changed.
# The weekly and hand-started runs always test everything. A pull request compares its head with where it left the
# base branch. Reads EVENT, BASE and HEAD from the environment, and EXCLUDE, an extended regex of paths that don't
# count; needs a checkout with full history.
set -eu
pattern="$1"
case "${EVENT:-}" in schedule | workflow_dispatch) echo true; exit 0 ;; esac
# No usable base commit: test, to be safe.
if [ -z "${BASE:-}" ] || ! git cat-file -e "$BASE^{commit}" 2>/dev/null; then echo true; exit 0; fi
changed=$(git diff --name-only "$(git merge-base "$BASE" "$HEAD")" "$HEAD")
if [ -n "${EXCLUDE:-}" ]; then changed=$(printf '%s\n' "$changed" | grep -vE "$EXCLUDE" || true); fi
if printf '%s\n' "$changed" | grep -qE "$pattern"; then echo true; else echo false; fi
