#!/usr/bin/env bash
# CI image check: no mounts, credentials, published ports or outbound network access.
set -euo pipefail
[[ $# -le 1 ]] || { echo 'Usage: check-image.sh [image]' >&2; exit 1; }
docker run --rm -i --network none --entrypoint node "${1:-grademaster-bot:ci}" - <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.notEqual(process.getuid(), 0, 'Container must run without root');
for (const file of ['.env', '.env.example', '.git', '.github', 'tests', 'docs', 'backups', 'backup_kv.json', 'local_kv.json']) {
    assert.equal(fs.existsSync(file), false, `Private build-context file present: ${file}`);
}
const server = require('./server.js');
server.listen(0, '127.0.0.1', async () => {
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const response = await fetch(`${base}/health`);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).ok, true);
        for (const asset of ['/js/ga-init.js', '/js/navigation.js', '/js/redirect-cumulative.js', '/main/Support.html']) {
            const page = await fetch(base + asset);
            assert.equal(page.status, 200, asset);
            assert.match(page.headers.get('content-security-policy'), /script-src-attr 'none'/);
        }
        for (const route of ['/api/stats', '/api/quizzes', '/api/cron']) {
            const privateResponse = await fetch(base + route);
            assert.equal(privateResponse.status, 503, route);
            assert.equal(privateResponse.headers.get('cache-control'), 'no-store');
            assert.equal(privateResponse.headers.get('access-control-allow-origin'), null);
        }
        console.log(`Node ${process.versions.node}: non-root image, private files excluded, HTTP health, CSP assets and fail-closed API passed`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    } finally {
        server.close();
    }
});
NODE
