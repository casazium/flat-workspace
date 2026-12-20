#!/bin/bash
# ZAP's baseline scan (M7 PR 6; docs/security-review.md, decision 0094): the staging stack, built from this checkout
# with throwaway secrets, scanned passively by ZAP (Apache-2.0) through its proxy at https://app.localhost, as a visitor
# who hasn't signed in sees it. Rules and why each is set as it is: tools/zap/rules.tsv. Run weekly in CI.
#
#   tools/zap/scan.sh            fails on any alert rules.tsv doesn't set to IGNORE with a reason
set -euo pipefail
cd "$(dirname "$0")/../.."

PROJECT="fwzap-$$"
ENV_FILE="$(mktemp)"
REPORT_DIR="$(mktemp -d)"
chmod 777 "$REPORT_DIR"
compose() { docker compose -p "$PROJECT" -f deploy/staging/docker-compose.yml --env-file "$ENV_FILE" "$@"; }
cleanup() {
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$ENV_FILE" "$REPORT_DIR"
}
trap cleanup EXIT

secret() { head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c "${1:-40}"; }
cat >"$ENV_FILE" <<EOF
SITE_ADDRESS=app.localhost
PUBLIC_URL=https://app.localhost
HTTP_PORT=0
HTTPS_PORT=0
POSTGRES_PASSWORD=$(secret)
TOKEN_SECRET=$(secret 48)
POWERSYNC_TOKEN_SECRET=$(secret 48)
AUTH_SECRET=$(secret 48)
POWERSYNC_ROLE_PASSWORD=$(secret)
POWERSYNC_STORAGE_PASSWORD=$(secret)
POWERSYNC_API_TOKEN=$(secret)
APP_RUNTIME_PASSWORD=$(secret)
EOF

echo "--- building and starting the stack"
compose up -d --build --wait --wait-timeout 300 proxy
# A name with a dot: Java (ZAP) sends no server name for a bare "localhost", and Caddy then has no certificate to give.
# Caddy signs *.localhost names itself; ZAP is told where the name is.
proxy="$(compose ps -q proxy)"
network="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$proxy")"
address="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$proxy")"
echo "--- scanning https://app.localhost"
status=0
docker run --rm --network "$network" --add-host "app.localhost:$address" -v "$PWD/tools/zap:/zap/wrk/rules:ro" -v "$REPORT_DIR:/zap/wrk/out" \
  ghcr.io/zaproxy/zaproxy:2.17.0 zap-baseline.py -t https://app.localhost -c rules/rules.tsv -r out/report.html -j || status=$?
# zap-baseline exits 1 on a FAIL, 2 on a WARN (any alert rules.tsv doesn't name), 3 on an error.
if [ "$status" -ne 0 ]; then
  echo "ZAP: exit $status; the report lists each alert" >&2
  exit 1
fi
echo "zap: all passed"
