const test = require('node:test');
const assert = require('node:assert/strict');
const telegram = require('../api/_lib/telegram.js');

async function withEnv(vars, fn) {
    const saved = {};
    for (const [name, value] of Object.entries(vars)) {
        saved[name] = process.env[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    try {
        return await fn();
    } finally {
        for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
}

async function withFetch(mock, fn) {
    const originalFetch = global.fetch;
    global.fetch = mock;
    try {
        return await fn();
    } finally {
        global.fetch = originalFetch;
    }
}

const jsonReply = (data) => ({ ok: true, status: 200, json: async () => data });

function mockRes() {
    const res = {
        statusCode: null,
        body: null,
        setHeader() { },
        status(code) { res.statusCode = code; return res; },
        json(data) { res.body = data; return res; },
        end() { return res; }
    };
    return res;
}

test('splitMessage: chunks stay within the limit and lose no content', () => {
    const lines = Array.from({ length: 700 }, (_, i) => `строка ${i} ${'x'.repeat(i % 40)}`).join('\n');
    const chunks = telegram.splitMessage(lines);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) assert.ok(chunk.length <= 4096);
    assert.equal(chunks.join('\n'), lines, 'cuts happen at line breaks, which are dropped from the next chunk');

    const longLine = 'y'.repeat(9000);
    const hardCut = telegram.splitMessage(longLine);
    assert.deepEqual(hardCut.map(c => c.length), [4096, 4096, 808]);
    assert.equal(hardCut.join(''), longLine);

    assert.deepEqual(telegram.splitMessage('short'), ['short']);
    assert.deepEqual(telegram.splitMessage(`${'z'.repeat(4096)}\n`), ['z'.repeat(4096)], 'no empty trailing chunk');
});

test('callTelegram: retries 429 after retry_after and throws TelegramError on other failures', async () => {
    await withEnv({ TELEGRAM_BOT_TOKEN: '1:test' }, async () => {
        let calls = 0;
        await withFetch(async () => {
            calls++;
            return calls === 1
                ? jsonReply({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0 } })
                : jsonReply({ ok: true, result: { message_id: 7 } });
        }, async () => {
            const result = await telegram.callTelegram('sendMessage', { chat_id: 1, text: 'hi' });
            assert.deepEqual(result, { message_id: 7 });
            assert.equal(calls, 2);
        });

        calls = 0;
        await withFetch(async () => {
            calls++;
            return jsonReply({ ok: false, error_code: 400, description: 'Bad Request: chat not found' });
        }, async () => {
            await assert.rejects(telegram.callTelegram('sendMessage', { chat_id: 1, text: 'hi' }), (err) => {
                assert.ok(err instanceof telegram.TelegramError);
                assert.equal(err.code, 400);
                assert.equal(err.method, 'sendMessage');
                return true;
            });
            assert.equal(calls, 1, 'client errors are not retried');
        });
    });
});

test('webhook: refused in long-polling mode and fails closed in production without a secret', async () => {
    const bot = require('../api/bot/index.js');
    const update = { message: { message_id: 1, chat: { id: 4242, type: 'private' }, from: { id: 4242 }, text: '/start' } };
    let calls = 0;
    await withFetch(async () => { calls++; return jsonReply({ ok: true, result: {} }); }, async () => {
        await withEnv({ BOT_POLLING: 'true', TELEGRAM_BOT_TOKEN: '1:test', TELEGRAM_SECRET_TOKEN: undefined }, async () => {
            const res = mockRes();
            await bot({ method: 'POST', headers: {}, body: update }, res);
            assert.equal(res.statusCode, 403);
        });
        await withEnv({ BOT_POLLING: undefined, NODE_ENV: 'production', TELEGRAM_BOT_TOKEN: '1:test', TELEGRAM_SECRET_TOKEN: undefined }, async () => {
            const res = mockRes();
            await bot({ method: 'POST', headers: {}, body: update }, res);
            assert.equal(res.statusCode, 503);
        });
    });
    assert.equal(calls, 0, 'a refused update must not reach the handlers');
});

test('cron keeps snapshots and retries an undelivered admin report without contacting students', async t => {
    const cron = require('../api/cron.js');
    const engine = require('../api/stats/engine.js');
    t.mock.method(engine, 'getKvBackend', () => null);
    const snapshot = t.mock.method(engine, 'saveDailySnapshot', async () => {});
    t.mock.method(engine, 'getStatsSummary', async () => ({
        dauYesterday: 10, calcsYesterday: 21, totalUsers: 100, totalCalcs: 350
    }));
    const kv = t.mock.method(engine, 'kvCommand', async () => null);
    const deliveries = [];
    await withEnv({ ADMIN_CHAT_ID: '87654', TELEGRAM_BOT_TOKEN: '123:fixture' }, async () => {
        await withFetch(async (url, opts) => {
            deliveries.push({ url, body: JSON.parse(opts.body) });
            return deliveries.length === 1 ? jsonReply({ ok: false, error_code: 400 }) : jsonReply({ ok: true });
        }, async () => {
            const now = new Date('2026-12-27T03:00:00Z');
            assert.equal((await cron.runCron({ now })).dailySent, 0);
            assert.equal((await cron.runCron({ now })).dailySent, 1);
            assert.equal((await cron.runCron({ now })).dailySent, 0);
            assert.equal((await cron.runCron({ now: new Date('2026-12-28T15:00:00Z') })).dailySent, 0);
        });
    });
    assert.equal(snapshot.mock.calls[0].arguments[0], '2026-12-26');
    assert.equal(snapshot.mock.calls[3].arguments[0], '2026-12-27');
    assert.equal(deliveries.length, 2);
    assert.ok(deliveries.every(d => d.body.chat_id === '87654' && d.url.endsWith('/sendMessage')));
    assert.ok(kv.mock.calls.every(c => c.arguments[0][1] === 'gm:alert:admin_stats:87654:2026-12-27'));
    assert.equal(kv.mock.calls.filter(c => c.arguments[0][0] === 'SET').length, 1);
});

test('server.js: serves only the public site and rejects oversized bodies', async () => {
    const server = require('../server.js');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        for (const path of ['/backup_kv.json', '/package.json', '/server.js', '/.env', '/.git/config', '/%2e%2e/server.js']) {
            assert.equal((await fetch(base + path)).status, 404, path);
        }

        const apiSource = await fetch(`${base}/api/bot/index.js`);
        assert.equal(apiSource.status, 404);
        assert.equal((await apiSource.json()).ok, false);
        assert.equal((await fetch(`${base}/api/quizzes`)).status, 404);

        const page = await fetch(`${base}/index.html`);
        assert.equal(page.status, 200);
        assert.match(page.headers.get('content-security-policy') || '', /default-src 'self'/);

        const tooLarge = await fetch(`${base}/api/stats`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: 'x'.repeat(1.5 * 1024 * 1024)
        });
        assert.equal(tooLarge.status, 413);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});
