const test = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../api/stats.js');
const ingestHandler = require('../api/analytics/events.js');
const { normalizeEvent } = require('../api/_lib/analytics-relay.js');

function response() {
    return { statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; } };
}

test('relay validates events, preserves IDs and removes untrusted fields', () => {
    const event = normalizeEvent({ anonId: 'w_user123', type: 'calc', calcType: 'gpa',
        event_id: '12345678-1234-1234-1234-123456789012', platform: 'bot', secret: 'ignored' });
    assert.equal(event.platform, 'web');
    assert.equal(event.secret, undefined);
    assert.equal(event.event_id, '12345678-1234-1234-1234-123456789012');
    assert.equal(normalizeEvent({ anonId: 'w_user123', type: 'calc', calcType: 'garbage' }), null);
    assert.equal(normalizeEvent({ anonId: 'w_user123', event_id: 'bad' }), null);
    assert.equal(normalizeEvent([]), null);
});

test('endpoint relays without local counting, preserves ID on repeat and fails closed', async () => {
    const originalFetch = global.fetch;
    const names = ['ANALYTICS_BACKEND_URL', 'ANALYTICS_BACKEND_TOKEN'];
    const saved = names.map(name => process.env[name]);
    const engine = require('../api/stats/engine.js');
    const before = engine._memoryStore.calcsTotal;
    const calls = [];
    try {
        process.env.ANALYTICS_BACKEND_URL = 'https://analytics.example.com/events';
        process.env.ANALYTICS_BACKEND_TOKEN = 'server-only-token';
        global.fetch = async (url, options) => { calls.push({ url, options }); return { ok: true }; };
        const req = { method: 'POST', headers: {}, body: { anonId: 'w_relay_user', type: 'calc',
            calcType: 'gpa', event_id: '12345678-1234-1234-1234-123456789012' } };
        for (let i = 0; i < 2; i++) {
            const res = response();
            await handler(req, res);
            assert.equal(res.statusCode, 200);
            assert.equal(JSON.stringify(res.body).includes('server-only-token'), false);
        }
        assert.equal(calls[0].options.headers.Authorization, 'Bearer server-only-token');
        assert.equal(calls[0].options.redirect, 'error');
        assert.equal(calls[0].options.body, calls[1].options.body);
        assert.equal(engine._memoryStore.calcsTotal, before);
        global.fetch = async () => ({ ok: false });
        const failed = response();
        await handler(req, failed);
        assert.equal(failed.statusCode, 502);
        assert.equal(failed.body.ok, false);
        assert.equal(engine._memoryStore.calcsTotal, before);
        process.env.ANALYTICS_BACKEND_URL = 'http://analytics.example.com/events';
        global.fetch = async () => { assert.fail('Must not send to HTTP'); };
        const insecure = response();
        await handler(req, insecure);
        assert.equal(insecure.statusCode, 502);
        const invalid = response();
        await handler({ ...req, body: '{bad' }, invalid);
        assert.equal(invalid.statusCode, 400);
    } finally {
        global.fetch = originalFetch;
        names.forEach((name, i) => saved[i] === undefined ? delete process.env[name] : process.env[name] = saved[i]);
    }
});

test('VPS receiver /api/analytics/events authenticates, deduplicates atomically and handles tracker', async () => {
    const engine = require('../api/stats/engine.js');
    const savedToken = process.env.ANALYTICS_INGEST_TOKEN;
    try {
        // 1. Fails closed when ANALYTICS_INGEST_TOKEN is unset
        delete process.env.ANALYTICS_INGEST_TOKEN;
        const unconfigured = response();
        await ingestHandler({
            method: 'POST',
            headers: { authorization: 'Bearer anything' },
            body: { event_id: 'evt_unconfigured_123456', anonId: 'w_vps_1', type: 'visit' }
        }, unconfigured);
        assert.equal(unconfigured.statusCode, 503);

        // 2. Rejects wrong / missing Bearer token and non-POST methods
        process.env.ANALYTICS_INGEST_TOKEN = 'vps-secret-token-123';
        const wrongMethod = response();
        await ingestHandler({ method: 'GET', headers: {} }, wrongMethod);
        assert.equal(wrongMethod.statusCode, 405);

        const unauth = response();
        await ingestHandler({
            method: 'POST',
            headers: { authorization: 'Bearer wrong-token' },
            body: { event_id: 'evt_unauth_1234567890', anonId: 'w_vps_1', type: 'visit' }
        }, unauth);
        assert.equal(unauth.statusCode, 401);

        // 3. Rejects missing event_id
        const missingId = response();
        await ingestHandler({
            method: 'POST',
            headers: { authorization: 'Bearer vps-secret-token-123' },
            body: { anonId: 'w_vps_1', type: 'visit' }
        }, missingId);
        assert.equal(missingId.statusCode, 400);

        // 4. Records calc event once and deduplicates repeat event_id
        const beforeCalcs = engine._memoryStore.calcsTotal;
        const req = {
            method: 'POST',
            headers: { authorization: 'Bearer vps-secret-token-123' },
            body: {
                event_id: '11111111-2222-3333-4444-555555555555',
                anonId: 'w_vps_dedup_user',
                type: 'calc',
                calcType: 'gpa',
                platform: 'web'
            }
        };

        const first = response();
        await ingestHandler(req, first);
        assert.equal(first.statusCode, 200);
        assert.deepEqual(first.body, { ok: true, duplicate: false });
        assert.equal(engine._memoryStore.calcsTotal, beforeCalcs + 1);

        const second = response();
        await ingestHandler(req, second);
        assert.equal(second.statusCode, 200);
        assert.deepEqual(second.body, { ok: true, duplicate: true });
        assert.equal(engine._memoryStore.calcsTotal, beforeCalcs + 1);

        // 5. Accepts 'tracker' calcType without 400
        const trackerRes = response();
        await ingestHandler({
            method: 'POST',
            headers: { authorization: 'Bearer vps-secret-token-123' },
            body: {
                event_id: '22222222-3333-4444-5555-666666666666',
                anonId: 'w_vps_tracker_user',
                type: 'calc',
                calcType: 'tracker',
                platform: 'web'
            }
        }, trackerRes);
        assert.equal(trackerRes.statusCode, 200);
        assert.equal(trackerRes.body.ok, true);
        assert.equal(engine._memoryStore.calcsTotal, beforeCalcs + 2);
    } finally {
        if (savedToken === undefined) delete process.env.ANALYTICS_INGEST_TOKEN;
        else process.env.ANALYTICS_INGEST_TOKEN = savedToken;
    }
});

test('VPS receiver uses atomic Redis EVAL and returns 503 when KV fails', async () => {
    const originalFetch = global.fetch;
    const saved = {
        token: process.env.ANALYTICS_INGEST_TOKEN,
        kvUrl: process.env.KV_REST_API_URL,
        kvToken: process.env.KV_REST_API_TOKEN
    };
    const commands = [];
    try {
        process.env.ANALYTICS_INGEST_TOKEN = 'vps-secret-token-kv';
        process.env.KV_REST_API_URL = 'https://mock-kv.upstash.io';
        process.env.KV_REST_API_TOKEN = 'mock-kv-token';

        global.fetch = async (url, options) => {
            commands.push(JSON.parse(options.body));
            return { ok: true, json: async () => ({ result: commands.length === 1 ? 1 : 0 }) };
        };

        const req = {
            method: 'POST',
            headers: { authorization: 'Bearer vps-secret-token-kv' },
            body: {
                event_id: '33333333-4444-5555-6666-777777777777',
                anonId: 'w_kv_user',
                type: 'calc',
                calcType: 'total'
            }
        };

        const res1 = response();
        await ingestHandler(req, res1);
        assert.equal(res1.statusCode, 200);
        assert.deepEqual(res1.body, { ok: true, duplicate: false });
        assert.equal(commands[0][0], 'EVAL');
        assert.equal(commands[0][2], '8');
        assert.equal(commands[0][3], 'gm:evt:33333333-4444-5555-6666-777777777777');

        const res2 = response();
        await ingestHandler(req, res2);
        assert.equal(res2.statusCode, 200);
        assert.deepEqual(res2.body, { ok: true, duplicate: true });

        // KV failure must return 503 (never fake 200)
        global.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
        const failed = response();
        await ingestHandler(req, failed);
        assert.equal(failed.statusCode, 503);
        assert.equal(failed.body.ok, false);
    } finally {
        global.fetch = originalFetch;
        if (saved.token === undefined) delete process.env.ANALYTICS_INGEST_TOKEN;
        else process.env.ANALYTICS_INGEST_TOKEN = saved.token;
        if (saved.kvUrl === undefined) delete process.env.KV_REST_API_URL;
        else process.env.KV_REST_API_URL = saved.kvUrl;
        if (saved.kvToken === undefined) delete process.env.KV_REST_API_TOKEN;
        else process.env.KV_REST_API_TOKEN = saved.kvToken;
    }
});
