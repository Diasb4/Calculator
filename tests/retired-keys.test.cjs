const test = require('node:test');
const assert = require('node:assert/strict');
const { MIGRATION_KEY, migrateRetiredKeys } = require('../api/_lib/retired-keys.js');
const { importKv } = require('../scripts/import_kv.js');
const { exportKv } = require('../scripts/export_kv.js');

const retired = [
    'gm:lms_subscribers', 'gm:quiz_subscribers',
    'gm:user:12:session', 'gm:user:12:lms_session', 'gm:user:12:completed',
    'gm:user:23:quiz_completed', 'gm:user:34:lms_completed', 'gm:user:-45:session',
    'gm:alert:1h:12:course-v1:course:block', 'gm:alert:1h:lms:23:event',
    ...['expired', 'daily', 'evening'].flatMap(kind => [
        `gm:alert:${kind}:12:2026-12-26`, `gm:alert:${kind}:lms:23:2026-12-26`
    ])
];
const keep = [
    'gm:all_users', 'gm:users:all', 'gm:calcs:type:tracker_lms_sync', 'gm:snapshot:2026-12-26',
    'gm:alert:admin_stats:12:2026-12-26', 'gm:alert:daily:sched:12:2026-12-26',
    'gm:user:12:du_session', 'gm:user:12:session:other', 'gm:user:12:settings',
    'gm:security:telegram:12:34', 'gm:fin:clicks:total', '__gm_environment', 'other:user:12:session'
];

function fixture(keys) {
    const data = new Map(keys.map(key => [key, 'fixture']));
    const calls = [];
    const kv = {
        data, calls,
        getKvBackend: () => 'redis',
        async kvCommand(command) {
            calls.push(command);
            const [cmd, key, value] = command;
            switch (cmd) {
                case 'EXISTS': return Number(data.has(key));
                case 'SCAN': return ['0', [...data.keys()]];
                case 'DEL': return command.slice(1).filter(k => data.delete(k)).length;
                case 'SET': data.set(key, value); return 'OK';
                case 'SMEMBERS': return data.get(key) || [];
                case 'GET': return data.get(key);
                case 'TYPE': return data.has(key) ? 'string' : 'none';
                case 'TTL': return data.has(key) ? -1 : -2;
                default: assert.fail(`Unexpected KV command: ${cmd}`);
            }
        },
        kvPipeline: commands => Promise.all(commands.map(command => kv.kvCommand(command)))
    };
    return kv;
}

test('migration scans empty and duplicate pages, deletes orphan keys in batches and runs once', async () => {
    const extra = Array.from({ length: 215 }, (_, i) => `gm:user:${i + 100}:session`);
    const kv = fixture([...retired, ...keep, ...extra]);
    const execute = kv.kvCommand;
    const cursors = [];
    kv.kvCommand = async command => {
        if (command[0] !== 'SCAN') return execute(command);
        assert.equal(command[3], 'gm:*');
        cursors.push(command[1]);
        if (command[1] === '0') return ['71', []];
        if (command[1] === '71') return { cursor: 8, keys: [...extra, ...retired] };
        return ['0', [...keep, retired[0]]];
    };
    assert.deepEqual(await migrateRetiredKeys(kv), { complete: true, removed: retired.length + extra.length });
    assert.deepEqual([...kv.data.keys()], [...keep, MIGRATION_KEY]);
    assert.equal(kv.data.get(MIGRATION_KEY), '1');
    assert.ok(kv.calls.filter(c => c[0] === 'DEL').every(c => c.length <= 101));
    assert.deepEqual(await migrateRetiredKeys(kv), { complete: true, removed: 0 });
    assert.deepEqual(cursors, ['0', '71', '8']);
});

test('failed reads, malformed scans, partial deletes and marker failures remain retryable', async () => {
    for (const failure of ['EXISTS', 'SCAN', 'DEL', 'SET']) {
        const kv = fixture([...retired, ...keep]);
        const execute = kv.kvCommand;
        kv.kvCommand = async command => {
            if (command[0] !== failure) return execute(command);
            if (failure === 'SCAN') return ['0', null];
            if (failure === 'DEL') kv.data.delete(retired[0]);
            return null;
        };
        await assert.rejects(migrateRetiredKeys(kv));
        assert.equal(kv.data.has(MIGRATION_KEY), false);
        kv.kvCommand = execute;
        assert.equal((await migrateRetiredKeys(kv)).complete, true);
        assert.deepEqual([...kv.data.keys()], [...keep, MIGRATION_KEY]);
    }
});

test('restricted ACL cleans known users, keeps broadcast data and leaves full scan pending', async () => {
    const kv = fixture([...retired, ...keep]);
    kv.data.set('gm:lms_subscribers', ['12']);
    kv.data.set('gm:quiz_subscribers', ['23']);
    kv.data.set('gm:all_users', ['34']);
    const execute = kv.kvCommand;
    kv.kvCommand = async command => command[0] === 'SCAN' ? null : execute(command);
    assert.equal((await migrateRetiredKeys(kv)).complete, false);
    assert.deepEqual(kv.data.get('gm:all_users'), ['34']);
    assert.equal(kv.data.has(MIGRATION_KEY), false);
    assert.ok(retired.slice(0, 7).every(key => !kv.data.has(key)));
    assert.equal(kv.data.has('gm:user:-45:session'), true);
    kv.kvCommand = execute;
    await migrateRetiredKeys(kv);
    assert.deepEqual([...kv.data.keys()], [...keep, MIGRATION_KEY]);
});

test('backups skip retired keys and the local migration marker in both directions', async () => {
    const excluded = [...retired, MIGRATION_KEY];
    const source = fixture([...excluded, 'gm:snapshot:2026-12-26']);
    const { dump } = await exportKv(null, { kv: source, silent: true });
    assert.deepEqual(dump.data.map(r => r.key), ['gm:snapshot:2026-12-26']);
    assert.ok(source.calls.every(c => !excluded.includes(c[1])));
    dump.data.push(...excluded.map(key => ({ key, type: 'string', ttl: -1, value: 'legacy' })));
    const target = fixture([]);
    const result = await importKv(dump, { kv: target, silent: true });
    assert.equal(result.ok, true);
    assert.equal(result.skipped, excluded.length);
    assert.equal(result.verification.verifiedCount, 1);
    assert.deepEqual([...target.data.keys()], ['gm:snapshot:2026-12-26']);
});

test('only authenticated webhooks initiate cleanup, sharing one Upstash scan on cold start', async t => {
    const bot = require('../api/bot/index.js');
    const kv = fixture([...retired, ...keep]);
    const env = process.env;
    process.env = {
        ...env, BOT_POLLING: 'false', TELEGRAM_SECRET_TOKEN: 'fixture-webhook-secret',
        REDIS_URL: '', KV_REST_API_URL: 'https://storage.invalid', KV_REST_API_TOKEN: 'fixture-kv-token'
    };
    t.after(() => { process.env = env; });
    t.mock.method(global, 'fetch', async (url, opts) => {
        const result = await kv.kvCommand(JSON.parse(opts.body));
        return { ok: true, json: async () => ({ result }) };
    });
    const post = async token => {
        const res = { setHeader() {}, status(code) { this.statusCode = code; return this; }, json() {} };
        await bot({ method: 'POST', body: {}, headers: { 'x-telegram-bot-api-secret-token': token } }, res);
        return res.statusCode;
    };
    assert.equal(await post('wrong'), 401);
    assert.equal(kv.calls.length, 0);
    const token = process.env.TELEGRAM_SECRET_TOKEN;
    assert.deepEqual(await Promise.all([post(token), post(token)]), [200, 200]);
    assert.equal(kv.calls.filter(c => c[0] === 'SCAN').length, 1);
    assert.deepEqual([...kv.data.keys()], [...keep, MIGRATION_KEY]);
});
