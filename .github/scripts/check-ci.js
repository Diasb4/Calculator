// Syntax and tracked-secret checks. Reports paths, never credential values.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
let failed = false;
function reject(file, reason) {
    console.error(`${file}: ${reason}`);
    failed = true;
}
function syntaxCheck(file) {
    const result = spawnSync(process.execPath, ['--check', file], { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) reject(file, 'JavaScript syntax check failed; run node --check locally for details');
}
function walk(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const file = path.posix.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.(?:js|cjs)$/.test(file)) syntaxCheck(file);
    }
}
syntaxCheck('server.js');
for (const dir of ['api', 'js', 'scripts', 'tests', '.github/scripts']) walk(dir);
const workflows = path.join(root, '.github/workflows');
if (fs.existsSync(workflows)) for (const name of fs.readdirSync(workflows)) {
    if (!/\.ya?ml$/.test(name)) continue;
    const file = `.github/workflows/${name}`;
    const content = fs.readFileSync(path.join(workflows, name), 'utf8');
    for (const line of content.split(/\r?\n/)) {
        const match = /^\s*(?:-\s*)?uses:\s*([^#\s]+)\s*(?:#.*)?$/.exec(line);
        if (!match) continue;
        const reference = match[1].replace(/^['"]|['"]$/g, '');
        if (reference.startsWith('./')) continue;
        if (reference.startsWith('docker://') ? !/@sha256:[a-f0-9]{64}$/.test(reference) : !/^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/.test(reference)) {
            reject(file, 'External Actions must use an immutable commit SHA or image digest');
        }
    }
}
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const privateKey = new RegExp('-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?' + 'PRIVATE KEY-----');
const credentialPatterns = [
    /\b\d{8,12}:[A-Za-z0-9_-]{35}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{80,}\b/
];
for (const file of tracked) {
    if (/(^|\/)\.redis\//.test(file) || /\.gmbak$/.test(file)) reject(file, 'Redis credentials and encrypted backups must not be tracked');
    if (/(^|\/)(?:\.env(?:\..+)?|backup_kv[^/]*\.json|kv_dump[^/]*\.json|local_kv\.json|[^/]*\.(?:rdb|aof|pem|key))$/.test(file) &&
        path.posix.basename(file) !== '.env.example') {
        reject(file, 'Sensitive runtime/backup file must not be tracked');
    }
    if (!fs.existsSync(path.join(root, file))) continue;
    const content = fs.readFileSync(path.join(root, file));
    if (content.includes(0)) continue;
    if (privateKey.test(content.toString('utf8'))) reject(file, 'Private key material must not be tracked');
    if (credentialPatterns.some(pattern => pattern.test(content.toString('utf8')))) {
        reject(file, 'Potential Telegram/GitHub credential must not be tracked; rotate it if real');
    }
}
if (failed) process.exitCode = 1;
else console.log('JavaScript syntax and tracked-secret checks passed');
