const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-ci-check-'));
    t.after(() => {
        assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
        fs.rmSync(root, { recursive: true, force: true });
    });
    for (const dir of ['api', 'js', 'scripts', 'tests']) fs.mkdirSync(path.join(root, dir));
    fs.mkdirSync(path.join(root, '.github/scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'server.js'), 'module.exports = {};\n');
    fs.copyFileSync(path.join(__dirname, '../.github/scripts/check-ci.js'), path.join(root, '.github/scripts/check-ci.js'));
    execFileSync('git', ['init', '--quiet', root]);
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: root });
    return {
        write(name, value) {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.writeFileSync(path.join(root, name), value);
        },
        check() {
            execFileSync('git', ['add', '--all'], { cwd: root });
            const result = spawnSync(process.execPath, ['.github/scripts/check-ci.js'], { cwd: root, encoding: 'utf8' });
            return { code: result.status, output: result.stdout + result.stderr };
        }
    };
}

test('CI guard permits .env.example and ordinary source files', t => {
    const repo = fixture(t);
    repo.write('.env.example', 'SESSION_ENC_KEY=\n');
    assert.equal(repo.check().code, 0);
});

test('CI guard rejects tracked credentials and dumps without printing their values', t => {
    const repo = fixture(t);
    const secret = 'fixture-only-value-that-must-not-appear-in-output';
    repo.write('.env', `SESSION_ENC_KEY=${secret}\n`);
    repo.write('backup_kv.json', JSON.stringify({ session: secret }));
    const result = repo.check();
    assert.equal(result.code, 1);
    assert.match(result.output, /\.env/);
    assert.match(result.output, /backup_kv\.json/);
    assert.equal(result.output.includes(secret), false);
});

test('CI guard detects private key material even in an innocuous filename', t => {
    const repo = fixture(t);
    const marker = ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ');
    repo.write('notes.txt', marker + '\nfixture-secret-body\n');
    const result = repo.check();
    assert.equal(result.code, 1);
    assert.match(result.output, /notes\.txt/);
    assert.equal(result.output.includes(marker), false);
    assert.equal(result.output.includes('fixture-secret-body'), false);
});

test('CI syntax errors identify the file without exposing its source line', t => {
    const repo = fixture(t);
    const secret = 'private-fixture-value-in-invalid-source';
    repo.write('js/invalid.js', `const token = '${secret}' ???`);
    const result = repo.check();
    assert.equal(result.code, 1);
    assert.match(result.output, /js\/invalid\.js/);
    assert.equal(result.output.includes(secret), false);
});

test('CI rejects recognizable bot and repository tokens without logging their values', t => {
    const repo = fixture(t);
    const tokens = ['123456789:' + 'A'.repeat(35), 'ghp_' + 'B'.repeat(36)];
    repo.write('notes.txt', tokens.join('\n'));
    const result = repo.check();
    assert.equal(result.code, 1);
    assert.match(result.output, /Potential Telegram\/GitHub credential/);
    for (const token of tokens) assert.equal(result.output.includes(token), false);
});

test('CI rejects Redis runtime credentials and backup envelopes without printing contents', t => {
    const repo = fixture(t);
    const value = 'fixture-private-backup-content';
    repo.write('.redis/production/users.acl', value);
    repo.write('archive.gmbak', value);
    const result = repo.check();
    assert.equal(result.code, 1);
    assert.match(result.output, /must not be tracked/);
    assert.equal(result.output.includes(value), false);
});

test('CI rejects mutable third-party Action references and accepts commit/digest pins', t => {
    const repo = fixture(t);
    repo.write('.github/workflows/example.yml', 'steps:\n  - uses: actions/checkout@v4\n');
    assert.equal(repo.check().code, 1);
    repo.write('.github/workflows/example.yml', 'steps:\n  - uses: actions/checkout@' + 'a'.repeat(40) + ' # reviewed release\n  - uses: ./local-action\n  - uses: docker://redis@sha256:' + 'b'.repeat(64) + '\n');
    assert.equal(repo.check().code, 0);
});
