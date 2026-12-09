#!/usr/bin/env bash
# Installs the system libraries Playwright's browsers need (`playwright install-deps`), without letting a slow Ubuntu
# mirror use up the job (decision 0042). Two runs on 2026-12-09 spent their whole 20 minutes here: Azure's mirror sent
# 177 MB at about 150 KB/s, never stalling long enough for apt's own timeout. So:
# - apt keeps the packages it downloads in $APT_CACHE, which the workflow saves with actions/cache and restores: apt
#   then downloads only what changed. apt's own directory won't do, since images may clean it after each install
#   (Ubuntu's Docker image does);
# - each attempt has $ATTEMPT_SECONDS; after one runs out or fails, the next uses archive.ubuntu.com in place of the
#   Azure mirror. Packages an attempt finished downloading stay, so a retry carries on from them.
#
# Usage: tools/ci/browser-deps.sh chromium webkit [firefox]
# Settings (environment): APT_CACHE (default ~/apt-archives), ATTEMPTS (2), ATTEMPT_SECONDS (300), and INSTALL, the
# command that installs (default: Playwright's install-deps for apps/web), which the browsers are appended to.
set -uo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <browser>..." >&2
  exit 2
fi
cache=${APT_CACHE:-$HOME/apt-archives}
attempts=${ATTEMPTS:-2}
seconds=${ATTEMPT_SECONDS:-300}
install=${INSTALL:-pnpm --filter @workspace/web exec playwright install-deps}

mkdir -p "$cache"
cache=$(cd "$cache" && pwd)
printf 'Dir::Cache::Archives "%s/";\nAPT::Keep-Downloaded-Packages "true";\nBinary::apt::APT::Keep-Downloaded-Packages "true";\n' "$cache" |
  sudo tee /etc/apt/apt.conf.d/99browser-deps >/dev/null
echo "Restored $(find "$cache" -maxdepth 1 -name '*.deb' | wc -l | tr -d ' ') cached packages."

use_ubuntu_mirror() {
  # Sources name the mirror directly, or through a mirror list (apt's mirror+file: method) on the runner images.
  find /etc/apt -maxdepth 2 -type f \( -name '*.list' -o -name '*.sources' -o -name 'apt-mirrors.txt' \) -print0 |
    sudo xargs -0 -r sed -i 's#azure\.archive\.ubuntu\.com#archive.ubuntu.com#g'
}

done=false
for attempt in $(seq 1 "$attempts"); do
  # shellcheck disable=SC2086 # $install is a command line, split on purpose.
  if timeout "$seconds" $install "$@"; then
    done=true
    break
  fi
  echo "::warning::Installing the browsers' system libraries didn't finish in attempt $attempt of $attempts (${seconds}s)."
  # A timed-out attempt may leave apt or dpkg running, or dpkg half done.
  sudo pkill -x apt-get 2>/dev/null || true
  sudo pkill -x dpkg 2>/dev/null || true
  sudo dpkg --configure -a || true
  use_ubuntu_mirror
done

# apt leaves its lock and partial downloads there, owned by root; the cache is saved as this user.
sudo rm -rf "$cache/partial" "$cache/lock"
sudo chown -R "$(id -u):$(id -g)" "$cache"
echo "Kept $(find "$cache" -maxdepth 1 -name '*.deb' | wc -l | tr -d ' ') packages for the next run."
if [ "$done" != true ]; then
  echo "::error::The browsers' system libraries weren't installed after $attempts attempts."
  exit 1
fi
