#!/usr/bin/env bash
# Restricted SSH entry point, root-owned at /usr/local/bin/gm-deploy-dispatch.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
command=${SSH_ORIGINAL_COMMAND:-}
if [[ "$command" == status ]]; then
    exec sudo -n /usr/local/lib/grademaster/deploy-vps.sh --status
elif [[ "$command" =~ ^deploy\ ([a-f0-9]{40})$ ]]; then
    exec sudo -n /usr/local/lib/grademaster/deploy-vps.sh "${BASH_REMATCH[1]}"
elif [[ "$command" == rollback ]]; then
    exec sudo -n /usr/local/lib/grademaster/rollback-vps.sh
elif [[ "$command" =~ ^rollback\ ([a-f0-9]{40})$ ]]; then
    exec sudo -n /usr/local/lib/grademaster/rollback-vps.sh "${BASH_REMATCH[1]}"
else
    echo 'Allowed commands: status | deploy <40-char SHA> | rollback [40-char SHA]' >&2
    exit 64
fi
