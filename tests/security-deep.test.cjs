const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Agent } = require('undici');
const { isPublicAddress, makePublicLookup, readTextLimited } = require('../api/_lib/public-network.js');
const replay = require('../api/_lib/replay.js');
const engine = require('../api/stats/engine.js');
const bot = require('../api/bot/index.js');
const lms = require('../api/bot/lms.js');
const aitu = require('../api/bot/aitu.js');
const noKv = { REDIS_URL: '', KV_REST_API_URL: '', KV_REST_API_TOKEN: '', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '' };

function env(t, values) {
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
function response() {
    return { statusCode: 200, headers: {}, setHeader(key, value) { this.headers[key] = value; },
        status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; }, end() { return this; } };
}
function mockFetch(t, handler) {
    const previous = global.fetch; global.fetch = handler; t.after(() => { global.fetch = previous; });
}
function temporary(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-security-unit-'));
    t.after(() => {
        assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return directory;
}

test('SSRF resolver rejects special IPv4/IPv6 addresses, mixed DNS answers and returns checked addresses without a second lookup', async () => {
    for (const address of ['0.0.0.0', '127.0.0.1', '10.1.2.3', '100.64.0.1', '172.20.0.1', '192.168.1.1', '169.254.169.254', '198.18.0.1', '224.0.0.1', '::', '::1', '::ffff:8.8.8.8', 'fc00::1', 'fe80::1', '64:ff9b::7f00:1', '2001:db8::1', '2002::1']) assert.equal(isPublicAddress(address), false, address);
    for (const address of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);
    for (const address of ['192.88.99.2', '2001:2::1', '2001:30::1', '3fff::1']) assert.equal(isPublicAddress(address), false, address);
    const mixed = makePublicLookup((host, options, callback) => callback(null, [{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }]));
    await assert.rejects(new Promise((resolve, reject) => mixed('calendar.invalid', {}, error => error ? reject(error) : resolve())), { code: 'SSRF_DESTINATION_BLOCKED' });
    let lookups = 0;
    const lookup = makePublicLookup((host, options, callback) => { lookups++; callback(null, [{ address: '1.1.1.1', family: 4 }]); });
    const resolved = await new Promise((resolve, reject) => lookup('calendar.invalid', { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses)));
    assert.deepEqual(resolved, [{ address: '1.1.1.1', family: 4 }]); assert.equal(lookups, 1);
});

test('SSRF protection rejects a local destination before any TCP connection is opened', async t => {
    const server = http.createServer(); let connections = 0;
    server.on('connection', () => { connections++; });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const dispatcher = new Agent({ connect: { lookup: makePublicLookup((host, options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }])) } });
    t.after(async () => { await dispatcher.close(); await new Promise(resolve => server.close(resolve)); });
    await assert.rejects(fetch(`https://calendar.invalid:${server.address().port}/`, { dispatcher, signal: AbortSignal.timeout(2000) }));
    assert.equal(connections, 0);
});

test('calendar fetches refuse unrelated portal paths and malformed cookies before network access', async t => {
    let requests = 0; mockFetch(t, async () => { requests++; throw new Error('Unexpected request'); });
    const wrongPath = await lms.getUpcomingDeadlines('https://lms.astanait.edu.kz/admin/index.php?fixture=1', true);
    assert.equal(wrongPath.ok, false);
    assert.equal((await lms.generatePermanentCalendarUrl('cookie-fixture-123456\r\nX-Injected: value')).ok, false);
    assert.equal(requests, 0);
});

test('calendar response size limit cancels the body stream before parsing oversized data', async () => {
    let cancelled = false;
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(8)); }, cancel() { cancelled = true; } });
    await assert.rejects(readTextLimited(new Response(body), 4), { code: 'RESPONSE_TOO_LARGE' });
    assert.equal(cancelled, true);
});

test('IDOR: forged private callbacks cannot read or modify another student session or completion state', async t => {
    env(t, { ...noKv, NODE_ENV: 'development', VERCEL_ENV: '', TELEGRAM_BOT_TOKEN: '123456:idor-fixture', TELEGRAM_SECRET_TOKEN: 'idor-fixture-secret', ADMIN_CHAT_ID: '810000' });
    const calls = [];
    mockFetch(t, async (url, options) => { assert.equal(new URL(url).hostname, 'api.telegram.org'); calls.push({ method: url.split('/').at(-1), body: JSON.parse(options.body) }); return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) }; });
    await aitu.saveUserSession('810001', 'student-A-session-fixture');
    await aitu.saveUserSession('810002', 'student-B-session-fixture');
    t.after(async () => { await aitu.deleteUserSession('810001'); await aitu.deleteUserSession('810002'); });
    for (const data of ['user_quizzes_refresh', 'mark_lrn_other-student-item', 'user_logout']) {
        const res = response();
        await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'idor-fixture-secret' }, body: {
            update_id: crypto.randomInt(1000000000), callback_query: { id: 'fixture-callback', from: { id: 810001 }, message: { message_id: 1, chat: { id: 810002, type: 'private' } }, data }
        } }, res);
        assert.equal(res.statusCode, 200);
    }
    assert.ok(calls.every(call => call.method === 'answerCallbackQuery' && /Доступ запрещён/.test(call.body.text)));
    assert.equal(await aitu.getUserSession('810001'), 'student-A-session-fixture');
    assert.equal(await aitu.getUserSession('810002'), 'student-B-session-fixture');
    assert.equal((await aitu.getUserCompletedQuizzes('810002')).size, 0);
});

test('repeated administrative Telegram deliveries execute a broadcast only once and reject changed payloads with the same ID', async t => {
    env(t, { ...noKv, NODE_ENV: 'development', VERCEL_ENV: '', BOT_POLLING: 'false', TELEGRAM_BOT_TOKEN: '123456:replay-fixture', TELEGRAM_SECRET_TOKEN: 'webhook-fixture', ADMIN_CHAT_ID: '820000' });
    const calls = [];
    mockFetch(t, async (url, options) => { assert.equal(new URL(url).hostname, 'api.telegram.org'); calls.push(url.split('/').at(-1)); return { ok: true, json: async () => ({ ok: true, result: { message_id: 1, id: 123456, username: 'fixture_bot' } }) }; });
    await bot.recordBotUser('820001');
    const request = { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'webhook-fixture' }, body: { update_id: crypto.randomInt(1000000000), message: { message_id: 1, from: { id: 820000 }, chat: { id: 820000, type: 'private' }, text: '/broadcast fixture announcement' } } };
    const first = response(); await bot(request, first); assert.equal(first.statusCode, 200); assert.equal(first.body.ok, true);
    const before = calls.length; assert.ok(before > 0);
    const duplicate = response(); await bot(request, duplicate); assert.equal(duplicate.body.duplicate, true); assert.equal(calls.length, before);
    const conflict = response(); await bot({ ...request, body: { ...request.body, message: { ...request.body.message, text: '/broadcast changed' } } }, conflict);
    assert.equal(conflict.statusCode, 409); assert.equal(calls.length, before);
});

test('signed admin requests bind method, URL, body and time, and consume a nonce only once', async t => {
    env(t, { ...noKv, NODE_ENV: 'development', VERCEL_ENV: '', ADMIN_SIGNING_KEY: crypto.randomBytes(32).toString('base64') });
    const key = process.env.ADMIN_SIGNING_KEY;
    const request = { method: 'POST', url: '/api/cron?force=1', body: { force: true } };
    request.headers = replay.signAdminRequest(request, key);
    for (const changed of [{ ...request, method: 'GET' }, { ...request, url: '/api/cron' }, { ...request, body: { force: false } }]) {
        const res = response(); assert.equal(await replay.protectAdminReplay(changed, res), false); assert.equal(res.statusCode, 401);
    }
    for (const shift of [-400, 40]) {
        const changed = { ...request, headers: replay.signAdminRequest(request, key, { timestamp: String(Math.floor(Date.now() / 1000) + shift) }) };
        const res = response(); assert.equal(await replay.protectAdminReplay(changed, res), false); assert.equal(res.statusCode, 401);
    }
    assert.equal(await replay.protectAdminReplay(request, response()), true);
    const duplicate = response(); assert.equal(await replay.protectAdminReplay(request, duplicate), false); assert.equal(duplicate.statusCode, 409);
});

test('deployed replay protection fails closed without persistent storage; Vercel preview remains a separate storage stage', async t => {
    env(t, { ...noKv, NODE_ENV: 'production', VERCEL_ENV: 'preview', ADMIN_SIGNING_KEY: crypto.randomBytes(32).toString('base64') });
    assert.equal(engine.getStorageEnvironment(), 'preview');
    assert.equal(await replay.claimTelegramUpdate({ update_id: 910001 }), 'unavailable');
    const request = { method: 'POST', url: '/api/cron', body: {} };
    request.headers = replay.signAdminRequest(request, process.env.ADMIN_SIGNING_KEY);
    const res = response(); assert.equal(await replay.protectAdminReplay(request, res), false); assert.equal(res.statusCode, 503);
});

test('storage errors never read or log raw upstream responses or exception text', async t => {
    env(t, { REDIS_URL: '', KV_REST_API_URL: 'https://storage.invalid', KV_REST_API_TOKEN: 'storage-fixture-token' });
    const sensitive = 'fixture-value-that-must-never-appear-in-logs';
    const logs = []; const previous = console.warn; console.warn = (...args) => logs.push(args.join(' ')); t.after(() => { console.warn = previous; });
    let readRaw = false;
    mockFetch(t, async () => ({ ok: false, status: 500, text: async () => { readRaw = true; return sensitive; } }));
    assert.equal(await engine.kvCommand(['GET', 'gm:fixture']), null);
    assert.equal(readRaw, false);
    global.fetch = async () => { throw new Error(sensitive); };
    assert.equal(await engine.kvCommand(['GET', 'gm:fixture']), null);
    assert.equal(await engine.kvPipeline([['GET', 'gm:fixture']]), null);
    assert.equal(logs.some(line => line.includes(sensitive)), false);
});

test('authenticated quizzes API reports a generic failure without logging upstream credentials', async t => {
    env(t, { CRON_SECRET: 'fixture-only-cron-secret' });
    const aitu = require('../api/bot/aitu.js');
    const originalFetch = aitu.getUpcomingQuizzes;
    const originalLog = console.error;
    const sensitive = 'fixture-upstream-student-cookie';
    const logs = [];
    aitu.getUpcomingQuizzes = async () => { throw new Error(sensitive); };
    console.error = (...args) => logs.push(args.join(' '));
    t.after(() => { aitu.getUpcomingQuizzes = originalFetch; console.error = originalLog; });
    const res = response();
    await require('../api/quizzes.js')({ method: 'GET', headers: { authorization: 'Bearer fixture-only-cron-secret' } }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(JSON.stringify(res.body).includes(sensitive), false);
    assert.ok(logs.length > 0);
    assert.equal(logs.some(line => line.includes(sensitive)), false);
});

test('backup import refuses expired/zero TTL resurrection, unknown expiration age and non-application keys', async () => {
    const { importKv } = require('../scripts/import_kv.js');
    let writes = 0;
    const kv = { getKvBackend: () => 'fixture', kvPipeline: async () => { writes++; throw new Error('Unexpected write'); } };
    const result = await importKv({ dumpedAt: new Date(Date.now() - 5000).toISOString(), data: [
        { key: 'gm:expired', type: 'string', ttl: 1, value: 'fixture' }, { key: 'gm:zero', type: 'string', ttl: 0, value: 'fixture' }
    ] }, { kv, silent: true });
    assert.equal(result.imported, 0); assert.equal(result.skipped, 2); assert.equal(writes, 0);
    await assert.rejects(importKv({ data: [{ key: 'gm:unknown-age', type: 'string', ttl: 100, value: 'fixture' }] }, { kv, silent: true }), /dumpedAt/);
    await assert.rejects(importKv({ data: [{ key: '__gm_environment', type: 'string', ttl: -1, value: 'production' }] }, { kv, silent: true }), /namespace/);
});

test('encrypted backup authentication failure leaves no plaintext file and refuses overwriting existing destinations', t => {
    const { encryptBackup, decryptBackup } = require('../.github/scripts/backup-crypto.js');
    const directory = temporary(t); const key = crypto.randomBytes(32); const secret = 'synthetic-recovery-fixture';
    const encrypted = encryptBackup(Buffer.from(secret), key);
    assert.equal(encrypted.includes(Buffer.from(secret)), false);
    assert.equal(decryptBackup(encrypted, key).toString(), secret);
    const input = path.join(directory, 'backup.gmbak'); const output = path.join(directory, 'plain.json');
    fs.writeFileSync(input, encrypted);
    const cli = path.resolve(__dirname, '../.github/scripts/backup-crypto.js');
    const failed = spawnSync(process.execPath, [cli, 'decrypt', input, output], { env: { ...process.env, BACKUP_ENC_KEY: crypto.randomBytes(32).toString('base64') }, encoding: 'utf8' });
    assert.equal(failed.status, 1); assert.equal(fs.existsSync(output), false); assert.equal((failed.stdout + failed.stderr).includes(secret), false);
    fs.writeFileSync(output, 'existing');
    const overwrite = spawnSync(process.execPath, [cli, 'decrypt', input, output], { env: { ...process.env, BACKUP_ENC_KEY: key.toString('base64') }, encoding: 'utf8' });
    assert.equal(overwrite.status, 1); assert.equal(fs.readFileSync(output, 'utf8'), 'existing');
});
