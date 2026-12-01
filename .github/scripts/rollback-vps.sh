#!/usr/bin/env bash
# Recovery uses installed helpers and saved images, never incoming release scripts.
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/deploy-common.sh"

[[ $# -le 1 ]] || die 'Usage: rollback-vps.sh [previously-healthy-sha]'
if [[ $# == 1 ]]; then valid_sha "$1" || die 'Expected a full lowercase commit SHA'; fi
init_deploy
current=$(read_pointer current) || die 'No current deployment record'
if [[ $# == 1 ]]; then
    target=$1
elif [[ -f "$STATE_DIR/pending" ]]; then
    read -r target < "$STATE_DIR/pending"
else
    target=$(read_pointer previous) || die 'No previous release available'
fi
require_record "$target"
printf '%s\n%s\n' "$current" "$target" > "$STATE_DIR/pending"
# No fetch, rebuild, Redis commands or database migrations in the recovery path.
activate_release "$target"
if [[ "$current" != "$target" ]]; then write_pointer previous "$current"; fi
write_pointer current "$target"
rm -f -- "$STATE_DIR/pending"
echo "Rolled back to $target"
