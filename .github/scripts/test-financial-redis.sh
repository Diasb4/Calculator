#!/usr/bin/env bash
set -euo pipefail
name="gm-fin-test-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run --rm -d --name "$name" -p 127.0.0.1::6379 redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe >/dev/null
for attempt in {1..30}; do
    if docker exec "$name" redis-cli SET __gm_environment development >/dev/null 2>&1; then break; fi
    sleep 0.2
done
port=$(docker port "$name" 6379/tcp)
[[ "$port" =~ ^127\.0\.0\.1:([0-9]+)$ ]] || { echo 'Expected a loopback-only test port' >&2; exit 1; }
"${NODE_BIN:-node}" .github/scripts/check-financial-redis.js "redis://127.0.0.1:${BASH_REMATCH[1]}/0"
