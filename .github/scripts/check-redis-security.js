// Destructive operations are restricted to fresh gm-security-* fixtures created here.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createClient } = require('redis');
const { provisionRedis } = require('./provision-redis.js');
const { encryptBackup, decryptBackup } = require('./backup-crypto.js');
const { exportKv } = require('../../scripts/export_kv.js');
const { importKv } = require('../../scripts/import_kv.js');
const { openSecret, sealSecret, safeErrorLabel } = require('../../api/_lib/util.js');
const engine = require('../../api/stats/engine.js');
const replay = require('../../api/_lib/replay.js');
const image = 'redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let phase = 'setup';

function docker(args, { input, binary = false } = {}) {
    return execFileSync('docker', args, { input, encoding: binary ? undefined : 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
}
function localUrl(credential, port) {
    const url = new URL(credential.url);
    url.hostname = '127.0.0.1'; url.port = String(port);
    return url.href;
}
async function connect(url) {
    const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 1000, reconnectStrategy: false } });
    client.on('error', () => {});
    try { await client.connect(); return client; } catch (error) { if (client.isOpen) client.destroy(); throw error; }
}
function adapter(client) {
    return { getKvBackend: () => 'redis',
        kvCommand: command => client.sendCommand(command.map(String)).catch(error => { error.auditCommand = command[0]; throw error; }),
        kvPipeline: commands => Promise.all(commands.map(command => client.sendCommand(command.map(String)).catch(error => { error.auditCommand = command[0]; throw error; }))) };
}
function response() {
    return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-security-'));
    const prefix = `gm-security-${crypto.randomBytes(6).toString('hex')}`;
    const names = ['source', 'target', 'rdb'].map(suffix => `${prefix}-${suffix}`);
    const volumes = names.map(name => name + '-data');
    const clients = [];
    const environmentNames = ['REDIS_URL', 'KV_ENVIRONMENT', 'NODE_ENV', 'VERCEL_ENV', 'SESSION_ENC_KEY', 'TELEGRAM_BOT_TOKEN', 'ADMIN_SIGNING_KEY'];
    const previous = Object.fromEntries(environmentNames.map(key => [key, process.env[key]]));
    process.env.SESSION_ENC_KEY = crypto.randomBytes(32).toString('base64');
    process.env.NODE_ENV = 'development'; delete process.env.VERCEL_ENV;
    process.env.TELEGRAM_BOT_TOKEN = '123456:restore-fixture';
    const key = crypto.randomBytes(32);
    const started = Date.now();
    async function start(index, stage, rdb) {
        const config = provisionRedis(path.join(root, ['source', 'target', 'rdb'][index]), stage);
        docker(['volume', 'create', volumes[index]]);
        if (rdb) {
            docker(['run', '--rm', '-i', '--network', 'none', '--user', '0', '--mount', `type=volume,source=${volumes[index]},target=/data`, '--entrypoint', 'sh', image,
                '-c', 'umask 077; cat > /data/dump.rdb'], { input: rdb });
        }
        docker(['run', '-d', '--name', names[index], '-p', '127.0.0.1::6379', '--mount', `type=volume,source=${volumes[index]},target=/data`,
            '--mount', `type=bind,source=${config.aclFile},target=/run/redis-users.acl,readonly`, image,
            'redis-server', '--aclfile', '/run/redis-users.acl', '--appendonly', rdb ? 'no' : 'yes', '--appendfsync', 'always']);
        const mapping = docker(['port', names[index], '6379/tcp']).trim();
        const match = mapping.match(/^127\.0\.0\.1:(\d+)$/);
        assert.ok(match, 'Only a randomly assigned loopback port is allowed');
        const urls = Object.fromEntries(Object.entries(config.roles).map(([role, credential]) => [role, localUrl(credential, match[1])]));
        let maintenance;
        for (let attempt = 0; attempt < 40; attempt++) {
            try { maintenance = await connect(urls.maintenance); break; } catch { await sleep(100); }
        }
        assert.ok(maintenance, 'Fixture Redis must become ready');
        clients.push(maintenance);
        const marker = await maintenance.get('__gm_environment');
        assert.ok(marker === null || marker === stage);
        await maintenance.set('__gm_environment', stage, { NX: true });
        return { urls, maintenance, port: match[1] };
    }
    try {
        phase = 'ACL startup';
        const source = await start(0, 'production');
        const application = await connect(source.urls.application); clients.push(application);
        const backup = await connect(source.urls.backup); clients.push(backup);
        const anonymous = await connect(`redis://127.0.0.1:${source.port}/0`); clients.push(anonymous);
        assert.equal(await anonymous.ping(), 'PONG');
        await assert.rejects(() => anonymous.get('gm:user:111:session'), /NOPERM|NOAUTH/);
        await assert.rejects(() => application.set('outside:secret', 'fixture'), /NOPERM/);
        await assert.rejects(() => application.set('__gm_environment', 'development'), /NOPERM/);
        for (const command of [['FLUSHALL'], ['CONFIG', 'GET', '*'], ['ACL', 'LIST'], ['EVAL', "return redis.call('GET', KEYS[1])", '1', 'outside:secret']]) {
            await assert.rejects(() => application.sendCommand(command), /NOPERM/);
        }
        await assert.rejects(() => backup.set('gm:fixture', 'not allowed'), /NOPERM/);

        phase = 'environment isolation';
        process.env.REDIS_URL = source.urls.application;
        process.env.KV_ENVIRONMENT = 'development';
        assert.equal(await engine.kvCommand(['GET', 'gm:fixture']), null, 'Development cannot read a production-marked server');
        process.env.KV_ENVIRONMENT = 'production';
        assert.equal(await engine.kvCommand(['SET', 'gm:fixture', 'not allowed']), null, 'Runtime stage must match the configured label');
        await engine.closeKv();

        phase = 'backup creation';
        await application.set('gm:user:111:session', 'legacy-session-fixture-111');
        await application.set('gm:user:222:lms_session', sealSecret('moodle-session-fixture-222'));
        await application.set('gm:calcs:type:target', '42');
        await application.set('gm:fixture:ttl', 'temporary', { EX: 120 });
        await application.sendCommand(['SADD', 'gm:fixture:set', 'one', 'two']);
        await application.sendCommand(['HSET', 'gm:fixture:hash', 'field', 'value']);
        await application.sendCommand(['RPUSH', 'gm:fixture:list', 'one', 'two']);
        await application.sendCommand(['ZADD', 'gm:fixture:zset', '1', 'one']);
        const sourceUpdate = { update_id: 424241, message: { text: 'completed before backup', chat: { id: 111 } } };
        process.env.NODE_ENV = 'production'; process.env.KV_ENVIRONMENT = 'production';
        process.env.REDIS_URL = source.urls.application;
        assert.equal(await replay.claimTelegramUpdate(sourceUpdate), 'claimed');
        await engine.closeKv();
        process.env.NODE_ENV = 'development';
        const { dump } = await exportKv(null, { kv: adapter(backup), silent: true });
        assert.equal(dump.data.some(record => record.key === '__gm_environment'), false);
        dump.dumpedAt = new Date(Date.now() - 5000).toISOString();
        dump.data.push({ key: 'gm:fixture:expired', type: 'string', ttl: 1, value: 'expired' });
        const blob = encryptBackup(Buffer.from(JSON.stringify(dump)), key);
        fs.writeFileSync(path.join(root, 'logical.gmbak'), blob, { mode: 0o600 });
        assert.equal(blob.includes(Buffer.from('legacy-session-fixture-111')), false);
        const damaged = Buffer.from(blob); damaged[damaged.length - 1] ^= 1;
        assert.throws(() => decryptBackup(damaged, key));
        assert.throws(() => decryptBackup(blob, crypto.randomBytes(32)));
        await source.maintenance.sendCommand(['BGSAVE']);
        for (let attempt = 0; attempt < 40; attempt++) {
            const info = await source.maintenance.info('persistence');
            if (info.includes('rdb_bgsave_in_progress:0') && info.includes('rdb_last_bgsave_status:ok')) break;
            await sleep(100);
        }
        const rdbBlob = encryptBackup(docker(['exec', names[0], 'cat', '/data/dump.rdb'], { binary: true }), key);

        phase = 'source loss';
        for (const client of clients.splice(0)) client.destroy();
        assert.ok(names[0].startsWith(prefix)); assert.ok(volumes[0].startsWith(prefix));
        docker(['rm', '-f', names[0]]); docker(['volume', 'rm', volumes[0]]);

        phase = 'logical restore';
        const target = await start(1, 'development');
        phase = 'cross-environment credentials';
        await assert.rejects(() => connect(localUrl({ url: source.urls.application }, target.port)), /WRONGPASS|AUTH|invalid username/);
        phase = 'restore import';
        const restore = await connect(target.urls.restore); clients.push(restore);
        const parsed = JSON.parse(decryptBackup(fs.readFileSync(path.join(root, 'logical.gmbak')), key));
        const imported = await importKv(parsed, { kv: adapter(restore), sealSecrets: true, verify: true, silent: true });
        assert.equal(imported.ok, true); assert.equal(imported.verification.ok, true);
        assert.equal(imported.imported, parsed.data.length - 1);
        assert.equal(await restore.hGet('gm:fixture:hash', 'field'), 'value');
        assert.deepEqual((await restore.sMembers('gm:fixture:set')).sort(), ['one', 'two']);
        assert.deepEqual(await restore.lRange('gm:fixture:list', 0, -1), ['one', 'two']);
        assert.deepEqual(await restore.zRange('gm:fixture:zset', 0, -1), ['one']);
        assert.equal(openSecret(await restore.get('gm:user:111:session')), 'legacy-session-fixture-111');
        assert.equal(openSecret(await restore.get('gm:user:222:lms_session')), 'moodle-session-fixture-222');
        assert.equal(await restore.get('gm:calcs:type:target'), '42');
        assert.equal(await restore.get('gm:fixture:expired'), null);
        assert.ok(await restore.ttl('gm:fixture:ttl') > 0 && await restore.ttl('gm:fixture:ttl') <= 115);
        assert.equal(await restore.get('__gm_environment'), 'development');

        phase = 'persistent replay claims';
        process.env.REDIS_URL = target.urls.application; process.env.KV_ENVIRONMENT = 'development';
        assert.equal(await replay.claimTelegramUpdate(sourceUpdate), 'duplicate', 'Logical restore must retain receipts from before the disaster');
        const update = { update_id: 424242, message: { text: 'fixture', chat: { id: 111 } } };
        assert.equal(await replay.claimTelegramUpdate(update), 'claimed');
        const child = execFileSync(process.execPath, ['-e', "const e=require('./api/stats/engine.js');require('./api/_lib/replay.js').claimTelegramUpdate(JSON.parse(process.env.FIXTURE_UPDATE)).then(async r=>{console.log(r);await e.closeKv()})"],
            { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, FIXTURE_UPDATE: JSON.stringify(update) }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 });
        assert.equal(child.trim(), 'duplicate');
        process.env.ADMIN_SIGNING_KEY = crypto.randomBytes(32).toString('base64');
        const request = { method: 'POST', url: '/api/cron', body: {} };
        request.headers = replay.signAdminRequest(request, process.env.ADMIN_SIGNING_KEY);
        assert.equal(await replay.protectAdminReplay(request, response()), true);
        const repeated = response(); assert.equal(await replay.protectAdminReplay(request, repeated), false); assert.equal(repeated.statusCode, 409);
        await engine.closeKv();

        phase = 'AOF restart';
        for (const client of clients.splice(0)) client.destroy();
        docker(['stop', names[1]]); docker(['start', names[1]]);
        const restartedPort = docker(['port', names[1], '6379/tcp']).trim().match(/^127\.0\.0\.1:(\d+)$/);
        assert.ok(restartedPort);
        for (const [role, value] of Object.entries(target.urls)) {
            const changed = new URL(value); changed.port = restartedPort[1]; target.urls[role] = changed.href;
        }
        process.env.REDIS_URL = target.urls.application;
        let restarted;
        for (let attempt = 0; attempt < 40; attempt++) { try { restarted = await connect(target.urls.application); break; } catch { await sleep(100); } }
        assert.ok(restarted); clients.push(restarted);
        assert.equal(await restarted.get('gm:calcs:type:target'), '42');
        assert.equal(await replay.claimTelegramUpdate(update), 'duplicate');

        phase = 'physical RDB restore';
        const physical = await start(2, 'production', decryptBackup(rdbBlob, key));
        const recovered = await connect(physical.urls.application); clients.push(recovered);
        assert.equal(await recovered.get('gm:calcs:type:target'), '42');
        assert.equal(openSecret(await recovered.get('gm:user:222:lms_session')), 'moodle-session-fixture-222');
        process.env.REDIS_URL = physical.urls.application; process.env.NODE_ENV = 'production'; process.env.KV_ENVIRONMENT = 'production';
        assert.equal(await replay.claimTelegramUpdate(sourceUpdate), 'duplicate', 'Physical restore must retain receipts from before the disaster');
        console.log(JSON.stringify({ ok: true, checks: ['ACL', 'namespace denial', 'production/development isolation', 'encrypted backup integrity', 'source volume loss', 'logical restore', 'TTL ageing', 'cross-worker replay rejection', 'AOF restart', 'physical RDB restore'], elapsedSeconds: Math.round((Date.now() - started) / 1000) }));
    } finally {
        await engine.closeKv();
        for (const client of clients) { try { client.destroy(); } catch {} }
        for (const name of [...names, ...volumes]) assert.match(name, /^gm-security-[a-f0-9]{12}-(?:source|target|rdb)(?:-data)?$/);
        for (const name of names) { try { docker(['rm', '-f', name]); } catch {} }
        for (const volume of volumes) { try { docker(['volume', 'rm', volume]); } catch {} }
        assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('gm-security-'));
        fs.rmSync(root, { recursive: true, force: true });
        for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
}
main().catch(error => {
    console.error(`Redis security/restore check failed during ${phase}: ${safeErrorLabel(error)}`);
    if (/^[A-Z]{1,20}$/.test(error.auditCommand || '')) console.error('Failing command:', error.auditCommand);
    console.error('Category:', (error.message || '').match(/^(?:NOPERM|WRONGPASS|NOAUTH|ERR)/)?.[0] || error.name);
    console.error((error.stack || '').split('\n').filter(line => line.trim().startsWith('at ') && line.includes(__filename)).join('\n'));
    process.exitCode = 1;
});
