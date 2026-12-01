#!/usr/bin/env bash
# Real Compose drill using disposable fixture code and an isolated project.
# The service named redis is a volume/sentinel fixture, not a production database.
set -euo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEST_ROOT=$(mktemp -d /tmp/gm-p2-docker.XXXXXX)
export APP_DIR="$TEST_ROOT/app" STATE_DIR="$TEST_ROOT/state" PROJECT="gm-p2-drill-$$" HEALTH_TIMEOUT=30
INITIAL_IMAGE="$PROJECT:baseline"
NEW_SHA= BAD_SHA=
compose() { docker compose -p "$PROJECT" --project-directory "$APP_DIR" -f "$APP_DIR/docker-compose.yml" "$@"; }
cleanup() {
    local code=$?
    trap - EXIT
    [[ "$PROJECT" =~ ^gm-p2-drill-[0-9]+$ && "$TEST_ROOT" == /tmp/gm-p2-docker.* ]] || exit 1
    if [[ -f "$APP_DIR/docker-compose.yml" ]]; then compose down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true; fi
    docker image rm "$INITIAL_IMAGE" >/dev/null 2>&1 || true
    if [[ -n "$NEW_SHA" ]]; then docker image rm "grademaster-bot:sha-$NEW_SHA" >/dev/null 2>&1 || true; fi
    if [[ -n "$BAD_SHA" ]]; then docker image rm "grademaster-bot:sha-$BAD_SHA" >/dev/null 2>&1 || true; fi
    if (( code != 0 )); then cat "$TEST_ROOT/operation.log" >&2 2>/dev/null || true; fi
    rm -rf -- "$TEST_ROOT"
    exit "$code"
}
trap cleanup EXIT
mkdir -p "$APP_DIR" "$TEST_ROOT/tools"
cp "$ROOT/.github/scripts/"{deploy-common,deploy-vps,rollback-vps}.sh "$TEST_ROOT/tools/"
cat > "$APP_DIR/docker-compose.yml" <<YAML
services:
  redis:
    image: node:22-alpine
    command: ["sh", "-c", "echo preserved > /data/sentinel; exec tail -f /dev/null"]
    network_mode: none
    volumes: ["redis-data:/data"]
    stop_grace_period: 1s
  bot:
    build: .
    image: $INITIAL_IMAGE
    env_file: .env
    network_mode: none
    stop_grace_period: 1s
volumes:
  redis-data:
YAML
cat > "$APP_DIR/Dockerfile" <<'DOCKER'
FROM node:22-alpine
WORKDIR /app
COPY server.cjs revision.txt ./
USER node
HEALTHCHECK --interval=1s --timeout=1s --start-period=1s --retries=1 CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1
CMD ["node", "server.cjs"]
DOCKER
cat > "$APP_DIR/server.cjs" <<'NODE'
require('node:http').createServer((req, res) => res.end('healthy')).listen(3000, '0.0.0.0');
NODE
printf '.git\n.env\n' > "$APP_DIR/.dockerignore"
printf '.env\n' > "$APP_DIR/.gitignore"
printf 'FIXTURE_ONLY=1\n' > "$APP_DIR/.env"
printf 'A\n' > "$APP_DIR/revision.txt"
git init --quiet --initial-branch=main "$APP_DIR"
git -C "$APP_DIR" config user.email fixture@example.invalid
git -C "$APP_DIR" config user.name Fixture
git -C "$APP_DIR" add .
git -C "$APP_DIR" commit --quiet -m baseline
OLD_SHA=$(git -C "$APP_DIR" rev-parse HEAD)
compose up -d --build > "$TEST_ROOT/operation.log" 2>&1
for attempt in {1..30}; do
    [[ "$(docker inspect --format '{{.State.Health.Status}}' "$PROJECT-bot-1")" != healthy ]] || break
    sleep 1
done
[[ "$(docker inspect --format '{{.State.Health.Status}}' "$PROJECT-bot-1")" == healthy ]]
REDIS_ID=$(compose ps -q redis)
printf 'B\n' > "$APP_DIR/revision.txt"
git -C "$APP_DIR" commit --quiet -am release
NEW_SHA=$(git -C "$APP_DIR" rev-parse HEAD)
git init --quiet --bare "$TEST_ROOT/origin"
git -C "$TEST_ROOT/origin" fetch --quiet "$APP_DIR" main:main
git -C "$APP_DIR" remote add origin "$TEST_ROOT/origin"
git -C "$APP_DIR" checkout --quiet --detach "$OLD_SHA"

bash "$TEST_ROOT/tools/deploy-vps.sh" "$NEW_SHA" > "$TEST_ROOT/operation.log" 2>&1
[[ "$(docker exec "$PROJECT-bot-1" cat /app/revision.txt)" == B ]]
bash "$TEST_ROOT/tools/rollback-vps.sh" > "$TEST_ROOT/operation.log" 2>&1
[[ "$(docker exec "$PROJECT-bot-1" cat /app/revision.txt)" == A ]]
bash "$TEST_ROOT/tools/rollback-vps.sh" "$NEW_SHA" > "$TEST_ROOT/operation.log" 2>&1
[[ "$(docker exec "$PROJECT-bot-1" cat /app/revision.txt)" == B ]]

git -C "$APP_DIR" checkout --quiet main
printf 'C\n' > "$APP_DIR/revision.txt"
printf '\nCMD ["node", "-e", "process.exit(1)"]\n' >> "$APP_DIR/Dockerfile"
git -C "$APP_DIR" commit --quiet -am unhealthy-release
BAD_SHA=$(git -C "$APP_DIR" rev-parse HEAD)
git -C "$TEST_ROOT/origin" fetch --quiet "$APP_DIR" main:main
git -C "$APP_DIR" checkout --quiet --detach "$OLD_SHA"
if bash "$TEST_ROOT/tools/deploy-vps.sh" "$BAD_SHA" > "$TEST_ROOT/operation.log" 2>&1; then
    echo 'Unhealthy deployment unexpectedly succeeded' >&2; exit 1
fi
[[ "$(cat "$STATE_DIR/current")" == "$NEW_SHA" && ! -f "$STATE_DIR/pending" ]]
[[ "$(docker exec "$PROJECT-bot-1" cat /app/revision.txt)" == B ]]
[[ "$(compose ps -q redis)" == "$REDIS_ID" ]]
[[ "$(docker exec "$REDIS_ID" cat /data/sentinel)" == preserved ]]
echo 'Docker drill passed: deploy B, rollback A, explicit rollback B, failed C restored B; storage container and sentinel preserved'
