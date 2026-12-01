#!/usr/bin/env bash
# Reviewed host entry point; install outside the application checkout.
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/deploy-common.sh"

[[ $# == 1 ]] || die 'Usage: deploy-vps.sh <full-main-sha> | --status'
if [[ "$1" != --status ]]; then valid_sha "$1" || die 'Expected a full lowercase commit SHA'; fi
init_deploy
if [[ "$1" == --status ]]; then show_status; exit; fi
target=$1
[[ ! -f "$STATE_DIR/pending" ]] || die 'Interrupted deployment: run rollback first'
git -C "$APP_DIR" fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
[[ "$(git -C "$APP_DIR" rev-parse refs/remotes/origin/main)" == "$target" ]] || die 'Deploy is restricted to the current origin/main SHA'
[[ -f "$STATE_DIR/current" ]] || capture_initial_release
current=$(read_pointer current)
require_record "$current"
if [[ "$target" == "$current" ]]; then
    wait_healthy "$current"
    echo "Already running $current"
    exit
fi

prepare_release "$target"
if [[ ! -f "$STATE_DIR/records/$target/healthy" ]]; then
    tag="grademaster-bot:sha-$target"
    image_override "$target" "$tag"
    compose_for "$target" config --quiet
    # Build failure leaves the running bot and current/previous pointers intact.
    compose_for "$target" build --pull bot
    image=$(docker image inspect --format '{{.Id}}' "$tag")
    [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || die 'Build did not produce a valid image ID'
    printf '%s\n' "$image" > "$STATE_DIR/records/$target/image-id"
    image_override "$target" "$image"
else
    require_record "$target"
fi

# Keep the rollback path outside the incoming code and hold one host lock throughout.
switched=false
recover_on_exit() {
    local code=$?
    trap - EXIT INT TERM HUP
    if [[ "$switched" == true ]]; then
        echo "Deployment failed; restoring $current" >&2
        if activate_release "$current"; then
            write_pointer current "$current"
            rm -f -- "$STATE_DIR/pending"
            echo "Previous image restored: $current" >&2
        else
            echo 'ROLLBACK FAILED: state retained; owner intervention required' >&2
        fi
        (( code != 0 )) || code=1
    fi
    exit "$code"
}
trap recover_on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
printf '%s\n%s\n' "$current" "$target" > "$STATE_DIR/pending"
switched=true
activate_release "$target"
touch "$STATE_DIR/records/$target/healthy"
write_pointer previous "$current"
write_pointer current "$target"
rm -f -- "$STATE_DIR/pending"
switched=false
echo "Deployed $target"
