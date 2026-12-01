#!/usr/bin/env bash
# Install beside deploy-vps.sh and rollback-vps.sh, outside the Git checkout.
# The VPS owner controls this file, /etc/grademaster-deploy.conf and all state.

die() { echo "ERROR: $*" >&2; exit 1; }
valid_sha() { [[ "$1" =~ ^[a-f0-9]{40}$ ]]; }

init_deploy() {
    if [[ -f /etc/grademaster-deploy.conf ]]; then
        # Root-owned local configuration, never supplied over SSH.
        source /etc/grademaster-deploy.conf
    fi
    APP_DIR=${APP_DIR:-/opt/grademaster}
    STATE_DIR=${STATE_DIR:-/var/lib/grademaster-deploy}
    PROJECT=${PROJECT:-grademaster}
    HEALTH_TIMEOUT=${HEALTH_TIMEOUT:-60}
    [[ "$APP_DIR" == /* && "$APP_DIR" != / && "$STATE_DIR" == /* && "$STATE_DIR" != / ]] || die 'Absolute application/state directories required'
    [[ "$PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die 'Invalid Compose project name'
    [[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]] && (( HEALTH_TIMEOUT >= 1 && HEALTH_TIMEOUT <= 120 )) || die 'Health timeout must be 1..120 seconds'
    for tool in git docker flock; do command -v "$tool" >/dev/null || die "Missing $tool"; done
    [[ -f "$APP_DIR/.env" && ! -L "$APP_DIR/.env" ]] || die 'Missing local .env (must be a regular file)'
    git -C "$APP_DIR" rev-parse --git-dir >/dev/null
    umask 077
    mkdir -p "$STATE_DIR/releases" "$STATE_DIR/records"
    exec 9> "$STATE_DIR/deploy.lock"
    flock -n 9 || die 'Another deployment is running'
}

read_pointer() {
    local value
    [[ -f "$STATE_DIR/$1" ]] || return 1
    value=$(cat "$STATE_DIR/$1")
    valid_sha "$value" || die "Invalid $1 state"
    printf '%s\n' "$value"
}

write_pointer() {
    printf '%s\n' "$2" > "$STATE_DIR/$1.tmp"
    mv -- "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"
}

image_override() {
    printf 'services:\n  bot:\n    image: "%s"\n' "$2" > "$STATE_DIR/records/$1/image.yml"
}

prepare_release() {
    local sha=$1 release="$STATE_DIR/releases/$1" record="$STATE_DIR/records/$1"
    # Local files must never be overwritten or originate in a repository revision.
    [[ -z "$(git -C "$APP_DIR" ls-tree --name-only "$sha" -- .env docker-compose.override.yml)" ]] || die 'Revision tracks a host-only configuration file'
    if [[ ! -d "$release" ]]; then
        # COPY preserves source modes. Code must be readable by the image's node
        # user; the enclosing STATE_DIR remains private and secrets keep umask 077.
        (umask 022; git -C "$APP_DIR" worktree add --detach "$release" "$sha" >/dev/null)
    fi
    [[ "$(git -C "$release" rev-parse HEAD)" == "$sha" ]] || die 'Release worktree has the wrong revision'
    [[ -f "$release/docker-compose.yml" && ! -L "$release/docker-compose.yml" ]] || die 'Missing Compose file'
    [[ -f "$release/Dockerfile" && ! -L "$release/Dockerfile" ]] || die 'Missing Dockerfile'
    mkdir -p "$record"
    ln -sfn -- "$APP_DIR/.env" "$release/.env"
    # Snapshot host overrides for this revision; never edit the owner's copy.
    if [[ ! -f "$record/prepared" ]]; then
        if [[ -f "$APP_DIR/docker-compose.override.yml" ]]; then
            cp -- "$APP_DIR/docker-compose.override.yml" "$record/override.yml"
        fi
        touch "$record/prepared"
    fi
}

compose_for() {
    local sha=$1
    shift
    local args=(-p "$PROJECT" --env-file "$APP_DIR/.env" --project-directory "$STATE_DIR/releases/$sha"
        -f "$STATE_DIR/releases/$sha/docker-compose.yml")
    if [[ -f "$STATE_DIR/records/$sha/override.yml" ]]; then
        args+=(-f "$STATE_DIR/records/$sha/override.yml")
    fi
    args+=(-f "$STATE_DIR/records/$sha/image.yml")
    docker compose "${args[@]}" "$@"
}

wait_healthy() {
    local sha=$1 cid health running started=$SECONDS
    while (( SECONDS - started < HEALTH_TIMEOUT )); do
        cid=$(compose_for "$sha" ps -q bot) || return 1
        [[ -n "$cid" && "$cid" != *$'\n'* ]] || { echo 'Expected one running bot container' >&2; return 1; }
        running=$(docker inspect --format '{{.State.Running}}' "$cid") || return 1
        [[ "$running" == true ]] || { echo 'Bot stopped before becoming healthy' >&2; return 1; }
        health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$cid") || return 1
        case "$health" in
            healthy) return 0 ;;
            starting) sleep 2 ;;
            *) echo "Bot healthcheck state: $health" >&2; return 1 ;;
        esac
    done
    echo 'Bot healthcheck timed out' >&2
    return 1
}

require_record() {
    local sha=$1 image
    valid_sha "$sha" || die 'Expected a full lowercase commit SHA'
    [[ -f "$STATE_DIR/records/$sha/healthy" && -f "$STATE_DIR/records/$sha/image-id" ]] || die 'Revision is not a previously healthy release'
    image=$(cat "$STATE_DIR/records/$sha/image-id")
    [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || die 'Invalid saved image ID'
    docker image inspect "$image" >/dev/null || die 'Saved Docker image is missing; do not prune rollback images'
    image_override "$sha" "$image"
}

activate_release() {
    local sha=$1
    compose_for "$sha" config --quiet || return 1
    # Compose stops the old polling process before creating its replacement.
    # Explicit files and a fixed project preserve the existing Redis/network/volume.
    compose_for "$sha" up -d --no-deps --no-build --pull never --force-recreate bot || return 1
    wait_healthy "$sha"
}

capture_initial_release() {
    local sha image cid
    git -C "$APP_DIR" diff --quiet && git -C "$APP_DIR" diff --cached --quiet || die 'Initial checkout has tracked modifications'
    sha=$(git -C "$APP_DIR" rev-parse HEAD)
    cid=$(docker compose -p "$PROJECT" --project-directory "$APP_DIR" -f "$APP_DIR/docker-compose.yml" ps -q bot)
    [[ -n "$cid" && "$cid" != *$'\n'* ]] || die 'An existing running bot is required for the first deploy'
    [[ "$(docker inspect --format '{{.State.Running}}' "$cid")" == true ]] || die 'Existing bot is stopped'
    [[ "$(docker inspect --format '{{.State.Health.Status}}' "$cid")" == healthy ]] || die 'Existing bot must be healthy'
    image=$(docker inspect --format '{{.Image}}' "$cid")
    [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || die 'Invalid current image ID'
    prepare_release "$sha"
    image_override "$sha" "$image"
    printf '%s\n' "$image" > "$STATE_DIR/records/$sha/image-id"
    touch "$STATE_DIR/records/$sha/healthy"
    write_pointer current "$sha"
    echo "Captured initial release $sha (owner must have verified checkout/container match)"
}

show_status() {
    local current previous
    current=$(read_pointer current) || { echo 'Deployment state: uninitialized'; return; }
    previous=$(read_pointer previous) || previous=none
    echo "Current: $current"
    echo "Previous: $previous"
    if [[ -f "$STATE_DIR/pending" ]]; then echo 'Interrupted deployment: run rollback before deploying'; fi
    wait_healthy "$current"
}
