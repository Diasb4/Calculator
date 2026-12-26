const test = require('node:test');
const assert = require('node:assert/strict');
const { protectApi, getClientIp } = require('../api/_lib/security.js');
const stats = require('../api/stats.js');
const feedback = require('../api/telegram.js');
const support = require('../api/support.js');
const bot = require('../api/bot/index.js');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');

const noKv = { REDIS_URL: '', KV_REST_API_URL: '', KV_REST_API_TOKEN: '', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '', ANALYTICS_BACKEND_URL: '', ANALYTICS_BACKEND_TOKEN: '' };
function env(t, values) {
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
}
function response() {
    return { statusCode: 200, headers: {},
        setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
        end() { return this; }
    };
}

test('public pages keep executable inline scripts and event attributes out of the strict CSP', () => {
    const root = path.resolve(__dirname, '..');
    const pages = ['index.html', ...fs.readdirSync(path.join(root, 'main')).filter(file => file.endsWith('.html')).map(file => `main/${file}`)];
    for (const file of pages) {
        const { document } = parseHTML(fs.readFileSync(path.join(root, file), 'utf8'));
        for (const script of document.querySelectorAll('script:not([src])')) assert.equal(script.textContent.trim(), '', file);
        for (const element of document.querySelectorAll('*')) {
            for (const attribute of element.attributes) assert.equal(/^on/i.test(attribute.name), false, `${file}: ${attribute.name}`);
            for (const name of ['href', 'src']) assert.doesNotMatch(element.getAttribute(name) || '', /^\s*javascript:/i, file);
        }
    }
});

test('privileged HTTP endpoints fail closed without secrets in development, preview and production', async t => {
    env(t, { ...noKv, NODE_ENV: '', VERCEL_ENV: '', CRON_SECRET: '', TELEGRAM_SECRET_TOKEN: '', BOT_POLLING: 'false' });
    const previousFetch = global.fetch;
    global.fetch = async () => { throw new Error('No outbound request is permitted'); };
    t.after(() => { global.fetch = previousFetch; });
    for (const mode of ['development', 'preview', 'production']) {
        process.env.NODE_ENV = mode === 'production' ? 'production' : 'development';
        process.env.VERCEL_ENV = mode === 'preview' ? 'preview' : '';
        for (const [handler, method] of [[stats, 'GET'], [require('../api/cron.js'), 'POST'], [bot, 'POST']]) {
            const res = response();
            await handler({ method, headers: {}, body: {} }, res);
            assert.equal(res.statusCode, 503, mode);
            assert.equal(res.headers['cache-control'], 'no-store');
            assert.equal(res.headers['vercel-cdn-cache-control'], 'no-store');
            assert.equal(res.headers['access-control-allow-origin'], undefined);
        }
    }
});

test('browser API boundaries reject foreign and opaque origins before side effects and allow configured origins', async t => {
    env(t, { ...noKv, NODE_ENV: 'production', VERCEL_ENV: '', WEBAPP_URL: 'https://calculator.example', ALLOWED_WEB_ORIGINS: 'https://preview.example', TIP_JAR_ENABLED: 'false' });
    for (const origin of ['https://attacker.example', 'null', 'https://calculator.example.attacker.example']) {
        for (const [handler, method] of [[stats, 'POST'], [feedback, 'POST'], [support, 'GET']]) {
            const res = response();
            await handler({ method, headers: { origin }, body: {} }, res);
            assert.equal(res.statusCode, 403);
            assert.equal(res.headers['access-control-allow-origin'], undefined);
        }
    }
    for (const origin of ['https://calculator.example', 'https://preview.example']) {
        const res = response();
        await support({ method: 'GET', headers: { origin } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['access-control-allow-origin'], origin);
        assert.equal(res.headers.vary, 'Origin');
    }
    const crossSite = response();
    await stats({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: {} }, crossSite);
    assert.equal(crossSite.statusCode, 403);
    const preflight = response();
    await feedback({ method: 'OPTIONS', headers: { origin: 'https://attacker.example' } }, preflight);
    assert.equal(preflight.statusCode, 403);
});

test('platform-independent payload limits and JSON-only writes run before external calls', async () => {
    for (const [handler, size] of [[stats, 8193], [feedback, 32769], [bot, 262145], [require('../api/analytics/events.js'), 8193]]) {
        const res = response();
        await handler({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { value: 'x'.repeat(size) } }, res);
        assert.equal(res.statusCode, 413);
    }
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp']) {
        const res = response();
        assert.equal(protectApi({ method: 'POST', headers: { 'content-type': type }, body: '{}' }, res, { methods: ['POST'] }), false);
        assert.equal(res.statusCode, 415);
    }
});

test('IP attribution ignores spoofed headers and uses the last hop only when a proxy is explicitly trusted', t => {
    env(t, { TRUST_PROXY: '', VERCEL: '' });
    const req = { socket: { remoteAddress: '192.0.2.1' }, headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.2', 'x-real-ip': '198.51.100.99' } };
    assert.equal(getClientIp(req), '192.0.2.1');
    process.env.TRUST_PROXY = '1';
    assert.equal(getClientIp(req), '203.0.113.2');
    assert.equal(getClientIp({ headers: { 'x-forwarded-for': 'not-an-ip' } }), 'unknown');
});

test('groups cannot import personal grades or open admin controls, while public calculations still work', async t => {
    env(t, { ...noKv, ADMIN_CHAT_ID: '-100123456', TELEGRAM_BOT_TOKEN: '123456:fixture' });
    const previousFetch = global.fetch;
    const calls = [];
    global.fetch = async (url, options) => {
        assert.equal(new URL(url).hostname, 'api.telegram.org', 'personal grades must never be requested');
        calls.push({ method: url.split('/').at(-1), body: JSON.parse(options.body) });
        return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 123 } }) };
    };
    t.after(() => { global.fetch = previousFetch; });
    bot._setBotInfoForTesting({ id: '123456', username: 'fixture_bot' });
    const chat = { id: -100123456, type: 'supergroup' };
    assert.equal(bot.isAdmin(chat.id), false);
    for (const text of ['/sync_lms@fixture_bot moodle_fixture_12345678', '/tracker sync moodle_fixture_12345678', '/admin']) {
        await bot.handleMessage({ chat, message_id: 80, from: { id: 12345 }, text });
    }
    await require('./helpers/http-fixtures.cjs').authorizedWebhook(bot, { method: 'POST', body: {
        callback_query: { id: 'cb-fixture', data: 'adm_panel', from: { id: 12345 }, message: { chat, message_id: 81 } }
    } }, response());
    assert.ok(calls.some(call => call.method === 'answerCallbackQuery' && /личном чате/.test(call.body.text)));
    assert.equal(calls.filter(call => call.method === 'deleteMessage').length, 2);
    assert.doesNotMatch(JSON.stringify(calls), /moodle_fixture/);
    calls.length = 0;
    await bot.handleMessage({ chat, message_id: 82, from: { id: 12345 }, text: '/att 3' });
    assert.ok(calls.some(call => call.method === 'sendMessage' && /9/.test(call.body.text)));
});

test('retired commands and stale buttons cannot fetch tasks, store credentials or forward them to support', async t => {
    env(t, { ...noKv, TELEGRAM_BOT_TOKEN: '123456:fixture', ADMIN_CHAT_ID: '7811', BOT_POLLING: 'false' });
    const calls = [];
    t.mock.method(global, 'fetch', async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    });
    const commands = t.mock.method(bot.statsEngine, 'kvCommand', async () => null);
    const chat = { id: 7812, type: 'private' };
    const message = text => bot.handleMessage({ chat, from: { id: chat.id }, message_id: 1, text });
    for (const text of ['/start', '/help', 'Прочее']) await message(text);
    assert.doesNotMatch(JSON.stringify(calls), /дедлайн|Learn|cookie|quizzes|\/lms/i);
    for (const text of ['/cookie', '/lms', '/quizzes', '/done all', '/courses', '/all_deadlines', '/all_quizzes']) {
        await message(text);
        assert.match(calls.at(-1).body.text, /Неизвестная команда/);
    }
    const secret = 'fixture-session-00000001';
    for (const text of [
        '/set_cookie ' + secret, '/set_lms ' + secret, 'sessionid=' + secret, 'MoodleSession=' + secret,
        JSON.stringify([{ name: 'sessionid', value: secret }]),
        'https://lms.astanait.edu.kz/calendar/export_execute.php?authtoken=' + secret
    ]) {
        await message('Отзыв / Поддержка');
        await message(text);
        assert.match(calls.at(-1).body.text, /авторизации/);
    }
    for (const data of ['learn_view_week', 'user_lms_refresh', 'mark_all_everything', 'wiz_cookie_guide']) {
        const count = calls.length;
        await require('./helpers/http-fixtures.cjs').authorizedWebhook(bot, { method: 'POST', body: {
            callback_query: { id: 'cb', data, from: { id: chat.id }, message: { chat, message_id: 1 } }
        } }, response());
        assert.equal(calls.length, count + 1);
        assert.match(calls.at(-1).url, /answerCallbackQuery$/);
    }
    assert.ok(calls.every(call => new URL(call.url).hostname === 'api.telegram.org' && call.body.chat_id !== '7811'));
    assert.ok(commands.mock.calls.every(call => call.arguments[0][1] === 'gm:all_users'));
    assert.ok(!JSON.stringify(calls).includes(secret));
});

test('explicit private grade sync still works without a persistent Moodle session', async t => {
    env(t, { ...noKv, TELEGRAM_BOT_TOKEN: '123456:fixture' });
    const grades = require('../api/bot/lms_grades.js');
    const sync = t.mock.method(grades, 'fetchMoodleStudentGrades', async () => ({
        ok: true, courses: [{ name: 'Physics', regmid: 80, regend: 90, regterm: 85, regfinal: 90 }]
    }));
    const commands = t.mock.method(bot.statsEngine, 'kvCommand', async () => null);
    const replies = [];
    t.mock.method(global, 'fetch', async (url, options) => {
        replies.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ ok: true, result: {} }) };
    });
    const chat = { id: 7822, type: 'private' };
    for (const prefix of ['/sync_lms', '/tracker sync', '/stipend sync']) {
        await bot.handleMessage({ chat, from: { id: chat.id }, text: prefix + ' MoodleSession=fixture-session-00000001' });
        assert.match(replies.at(-1).text, /Physics/);
    }
    assert.equal(sync.mock.callCount(), 3);
    assert.ok(commands.mock.calls.every(c => c.arguments[0][1] === 'gm:all_users'));
    assert.doesNotMatch(JSON.stringify(replies), /fixture-session/);
});

test('local HTTP boundary rejects unsupported methods, includes security headers on errors and rate-limits spoofed IP rotations', async t => {
    env(t, { ...noKv, NODE_ENV: 'development', TRUST_PROXY: '', VERCEL: '' });
    const server = require('../server.js');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const rejected = await fetch(base + '/index.html', { method: 'POST' });
    assert.equal(rejected.status, 405);
    assert.match(rejected.headers.get('content-security-policy'), /script-src-attr 'none'/);
    const missing = await fetch(base + '/api/private-source.js');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.equal(missing.headers.get('access-control-allow-origin'), null);
    let limited = false;
    for (let i = 0; i < 61; i++) {
        const res = await fetch(base + '/api/stats', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${i + 1}` }, body: JSON.stringify({ anonId: 'fixture-client', type: 'visit' }) });
        if (res.status === 429) { limited = true; assert.equal(res.headers.get('retry-after'), '60'); break; }
        assert.equal(res.status, 200);
    }
    assert.equal(limited, true);
});
