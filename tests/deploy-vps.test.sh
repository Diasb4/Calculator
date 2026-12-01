#!/usr/bin/env bash
# Exercises real Git/worktrees and deploy scripts against a fake Docker executable.
# All repositories, .env files, images and containers in these tests are disposable.
set -euo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
TEST_ROOT=$(mktemp -d /tmp/gm-deploy-test.XXXXXX)
trap 'rm -rf -- "$TEST_ROOT"' EXIT
passed=0
fail() { echo "FAIL: $*" >&2; cat "$CASE/output" >&2 2>/dev/null || true; exit 1; }
ok() { passed=$((passed + 1)); echo "ok $passed - $*"; }
assert_equal() { [[ "$1" == "$2" ]] || fail "${3:-Values differ}: $1 != $2"; }
run_ok() { "$@" > "$CASE/output" 2>&1 || fail "Command failed: $*"; }
run_fail() { if "$@" > "$CASE/output" 2>&1; then fail "Command unexpectedly succeeded: $*"; fi; }

fixture() {
    CASE="$TEST_ROOT/case-$passed"
    mkdir -p "$CASE/bin" "$CASE/docker" "$CASE/tools"
    export APP_DIR="$CASE/app" STATE_DIR="$CASE/state" MOCK_DOCKER_ROOT="$CASE/docker" HEALTH_TIMEOUT=1
    export PATH="$CASE/bin:$PATH"
    cp "$ROOT/.github/scripts/"{deploy-common,deploy-vps,rollback-vps,deploy-dispatch}.sh "$CASE/tools/"
    mkdir -p "$APP_DIR"
    git init --quiet --initial-branch=main "$APP_DIR"
    git -C "$APP_DIR" config user.email fixture@example.invalid
    git -C "$APP_DIR" config user.name Fixture
    cp "$ROOT/Dockerfile" "$ROOT/docker-compose.yml" "$ROOT/.dockerignore" "$APP_DIR/"
    printf '.env\ndocker-compose.override.yml\n' > "$APP_DIR/.gitignore"
    printf 'SECRET_MARKER=only-on-the-test-host\n' > "$APP_DIR/.env"
    printf 'services:\n  bot:\n    environment:\n      LOCAL_OVERRIDE: present\n' > "$APP_DIR/docker-compose.override.yml"
    git -C "$APP_DIR" add .
    git -C "$APP_DIR" commit --quiet -m baseline
    OLD_SHA=$(git -C "$APP_DIR" rev-parse HEAD)
    printf '\n# fixture release\n' >> "$APP_DIR/Dockerfile"
    git -C "$APP_DIR" commit --quiet -am release
    NEW_SHA=$(git -C "$APP_DIR" rev-parse HEAD)
    git init --quiet --bare "$CASE/origin"
    git -C "$CASE/origin" fetch --quiet "$APP_DIR" main:main
    git -C "$APP_DIR" remote add origin "$CASE/origin"
    git -C "$APP_DIR" checkout --quiet --detach "$OLD_SHA"
    OLD_IMAGE="sha256:$(printf '1%.0s' {1..64})"
    NEW_IMAGE="sha256:${NEW_SHA}$(printf '0%.0s' {1..24})"
    printf '%s\n' "$OLD_IMAGE" > "$CASE/docker/running-image"
    : > "$CASE/docker/commands"
    cat > "$CASE/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
store=$MOCK_DOCKER_ROOT
printf '%q ' "$@" >> "$store/commands"
printf '\n' >> "$store/commands"
if [[ "$1" == image && "$2" == inspect ]]; then
    [[ ! -f "$store/missing-image" ]] || exit 1
    if [[ "${3:-}" == --format ]]; then
        tag=${5#grademaster-bot:sha-}
        printf 'sha256:%s%024d\n' "$tag" 0
    else
        echo '[]'
    fi
elif [[ "$1" == inspect ]]; then
    case "$3" in
        '{{.Image}}') cat "$store/running-image" ;;
        '{{.State.Running}}') echo true ;;
        *State.Health*)
            if [[ -f "$store/fail-health" && "$(cat "$store/running-image")" == "$(cat "$store/fail-health")" ]]; then
                echo unhealthy
            else
                echo healthy
            fi
            ;;
        *) exit 90 ;;
    esac
elif [[ "$1" == compose ]]; then
    shift
    image_file=
    while [[ $# -gt 0 ]]; do
        case "$1" in
            -p|--env-file|--project-directory) shift 2 ;;
            -f) [[ "$2" != */image.yml ]] || image_file=$2; shift 2 ;;
            *) break ;;
        esac
    done
    case "$1" in
        config) exit 0 ;;
        ps) [[ "${*: -1}" == bot ]] || exit 91; echo fixture-container ;;
        build) [[ ! -f "$store/fail-build" ]] || exit 1 ;;
        up)
            [[ "$*" == 'up -d --no-deps --no-build --pull never --force-recreate bot' ]] || exit 92
            image=$(sed -n 's/^    image: "\(.*\)"/\1/p' "$image_file")
            [[ "$image" == sha256:* ]] || exit 93
            printf '%s\n' "$image" > "$store/running-image"
            if [[ -f "$store/fail-up" && "$image" == "$(cat "$store/fail-up")" ]]; then exit 1; fi
            ;;
        *) exit 94 ;;
    esac
else
    exit 95
fi
MOCK
    chmod +x "$CASE/bin/docker"
}

fixture
run_ok bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
assert_equal "$(cat "$STATE_DIR/current")" "$NEW_SHA"
assert_equal "$(cat "$STATE_DIR/previous")" "$OLD_SHA"
assert_equal "$(cat "$CASE/docker/running-image")" "$NEW_IMAGE"
assert_equal "$(git -C "$APP_DIR" rev-parse HEAD)" "$OLD_SHA" 'Owner checkout changed'
assert_equal "$(cat "$APP_DIR/.env")" 'SECRET_MARKER=only-on-the-test-host'
cmp "$APP_DIR/docker-compose.override.yml" "$STATE_DIR/records/$NEW_SHA/override.yml" || fail 'Override changed'
[[ -f "$STATE_DIR/records/$NEW_SHA/healthy" && ! -f "$STATE_DIR/pending" ]] || fail 'Missing healthy/committed state'
code_mode=$(stat -c %a "$STATE_DIR/releases/$NEW_SHA/Dockerfile")
(( (8#$code_mode & 4) != 0 )) || fail 'Code cannot be read by non-root container user'
assert_equal "$(stat -c %a "$STATE_DIR/records/$NEW_SHA/image-id")" 600 'Deployment metadata is not private'
ok 'deploy pins the image, preserves host configuration and saves the previous release'

up_count=$(grep -c ' up ' "$CASE/docker/commands")
run_ok bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
assert_equal "$(grep -c ' up ' "$CASE/docker/commands")" "$up_count"
run_ok bash "$CASE/tools/deploy-vps.sh" --status
assert_equal "$(grep -c ' up ' "$CASE/docker/commands")" "$up_count"
ok 'repeat deploy and status never restart the bot'

run_ok bash "$CASE/tools/rollback-vps.sh"
assert_equal "$(cat "$STATE_DIR/current")" "$OLD_SHA"
assert_equal "$(cat "$CASE/docker/running-image")" "$OLD_IMAGE"
run_ok bash "$CASE/tools/rollback-vps.sh" "$NEW_SHA"
assert_equal "$(cat "$STATE_DIR/current")" "$NEW_SHA"
assert_equal "$(cat "$CASE/docker/running-image")" "$NEW_IMAGE"
assert_equal "$(grep -c ' build ' "$CASE/docker/commands")" 1 'Rollback rebuilt an image'
ok 'manual rollback uses a saved image and supports an explicit healthy SHA'

fixture
touch "$CASE/docker/fail-build"
run_fail bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
assert_equal "$(cat "$STATE_DIR/current")" "$OLD_SHA"
assert_equal "$(cat "$CASE/docker/running-image")" "$OLD_IMAGE"
if grep -q ' up ' "$CASE/docker/commands"; then fail 'Build failure restarted the bot'; fi
ok 'build failure leaves the running bot untouched'

fixture
printf '%s\n' "$NEW_IMAGE" > "$CASE/docker/fail-health"
run_fail bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
assert_equal "$(cat "$STATE_DIR/current")" "$OLD_SHA"
assert_equal "$(cat "$CASE/docker/running-image")" "$OLD_IMAGE"
[[ ! -f "$STATE_DIR/pending" && ! -f "$STATE_DIR/records/$NEW_SHA/healthy" ]] || fail 'Failed release was committed'
grep -q 'Previous image restored' "$CASE/output" || fail 'No automatic recovery reported'
ok 'unhealthy release automatically restores the exact previous image'

fixture
printf '%s\n' "$NEW_IMAGE" > "$CASE/docker/fail-up"
run_fail bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
assert_equal "$(cat "$CASE/docker/running-image")" "$OLD_IMAGE"
assert_equal "$(cat "$STATE_DIR/current")" "$OLD_SHA"
ok 'partial Compose failure also triggers recovery'

fixture
run_ok bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
printf '%s\n%s\n' "$OLD_SHA" "$NEW_SHA" > "$STATE_DIR/pending"
run_fail bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
run_ok bash "$CASE/tools/rollback-vps.sh"
assert_equal "$(cat "$STATE_DIR/current")" "$OLD_SHA"
[[ ! -f "$STATE_DIR/pending" ]] || fail 'Interrupted transaction was not cleared'
ok 'interrupted deployment blocks new deploys and recovers from its journal'

fixture
run_ok bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
printf '%s\n' "$OLD_IMAGE" > "$CASE/docker/fail-health"
run_fail bash "$CASE/tools/rollback-vps.sh"
[[ -f "$STATE_DIR/pending" ]] || fail 'Recovery failure lost the transaction journal'
assert_equal "$(cat "$STATE_DIR/current")" "$NEW_SHA"
rm "$CASE/docker/fail-health"
run_ok bash "$CASE/tools/rollback-vps.sh"
assert_equal "$(cat "$CASE/docker/running-image")" "$NEW_IMAGE"
ok 'failed rollback keeps recovery state and can restore the last known current release'

fixture
mkdir -p "$STATE_DIR"
exec 8> "$STATE_DIR/deploy.lock"
flock -n 8
run_fail bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
[[ ! -s "$CASE/docker/commands" ]] || fail 'Concurrent deployment reached Docker'
flock -u 8
exec 8>&-
ok 'host lock rejects overlapping deployments'

fixture
run_fail bash "$CASE/tools/deploy-vps.sh" "$OLD_SHA"
run_fail bash "$CASE/tools/deploy-vps.sh" 'main; touch /tmp/not-allowed'
run_fail bash "$CASE/tools/rollback-vps.sh" --help
for invalid in '' 'sh' 'status; id' 'deploy main' "deploy $NEW_SHA extra" 'rollback $(id)' 'deploy --help'; do
    run_fail env SSH_ORIGINAL_COMMAND="$invalid" bash "$CASE/tools/deploy-dispatch.sh"
done
[[ ! -s "$CASE/docker/commands" ]] || fail 'Untrusted command reached Docker'
ok 'obsolete revisions, shell injection, options and unknown dispatcher commands are rejected'

fixture
printf '\n# local tracked edit\n' >> "$APP_DIR/Dockerfile"
run_fail bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
[[ ! -f "$STATE_DIR/current" ]] || fail 'Dirty initial checkout was accepted'
ok 'initial deployment refuses an unverified modified checkout'

fixture
run_ok bash "$CASE/tools/deploy-vps.sh" "$NEW_SHA"
touch "$CASE/docker/missing-image"
run_fail bash "$CASE/tools/rollback-vps.sh"
assert_equal "$(cat "$STATE_DIR/current")" "$NEW_SHA"
assert_equal "$(cat "$CASE/docker/running-image")" "$NEW_IMAGE"
ok 'missing rollback image fails before changing the running container'

if grep -E -r '(^| )(down|prune|volume|rm)( |$)|only-on-the-test-host' "$TEST_ROOT"/*/docker/commands; then
    fail 'Deployment issued a destructive Docker command or disclosed a secret'
fi
ok 'all Docker mutations target only bot; no database or secret-bearing commands'
echo "$passed deployment checks passed"
