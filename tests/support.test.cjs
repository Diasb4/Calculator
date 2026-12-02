const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const support = require('../api/_lib/support.js');
const configHandler = require('../api/support.js');
const { normalizeEvent } = require('../api/_lib/analytics-relay.js');
const engine = require('../api/stats/engine.js');
const root = path.resolve(__dirname, '..');

function env(t, values) {
    const previous = new Map(Object.keys(values).map(key => [key, process.env[key]]));
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    t.after(() => { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
const noKv = { REDIS_URL: undefined, KV_REST_API_URL: undefined, KV_REST_API_TOKEN: undefined, UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined };
function response() { return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(n) { this.code = n; return this; }, json(value) { this.body = value; return this; }, end() {} }; }

test('support configuration is disabled by default and only exposes an explicitly enabled Kaspi link', t => {
    env(t, { TIP_JAR_ENABLED: undefined, TIP_JAR_URL: 'https://pay.kaspi.kz/pay/fixture', TIP_JAR_BOT_ENABLED: undefined });
    assert.equal(support.getSupportConfig().enabled, false);
    assert.equal(support.canLinkSupportFromBot(), false);
    assert.equal(support.getSupportConfig().paymentUrl, null);
    process.env.TIP_JAR_ENABLED = 'true';
    assert.equal(support.getSupportConfig().enabled, true);
    assert.equal(support.canLinkSupportFromBot(), false);
    assert.equal(support.getBotSupportResponse().reply_markup, undefined);
    process.env.TIP_JAR_BOT_ENABLED = 'true';
    assert.ok(support.getBotSupportResponse().reply_markup.inline_keyboard[0][0].url.endsWith('/support'));
    assert.equal(support.getSupportConfig().amountMode, 'manual');
    for (const value of ['javascript:alert(1)', 'http://pay.kaspi.kz/pay/x', 'https://kaspi.kz.attacker.invalid/pay/x', 'https://user:pass@kaspi.kz/pay/x', 'https://kaspi.kz:444/pay/x', 'https://kaspi.kz/', 'https://kaspi.kz/pay/x#secret']) {
        assert.equal(support.kaspiPaymentUrl(value), null, value);
    }
});

test('support endpoint cannot process payments, ignores user-supplied URLs and is never cached', async t => {
    env(t, { TIP_JAR_ENABLED: 'false', TIP_JAR_URL: undefined });
    const res = response();
    await configHandler({ method: 'GET', query: { url: 'https://attacker.invalid' } }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.enabled, false);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    const post = response();
    await configHandler({ method: 'POST' }, post);
    assert.equal(post.code, 405);
});

test('financial telemetry validates amounts, strips untrusted fields and preserves deduplication IDs', () => {
    const event = { event_id: 'fixture_fin_event_123456', anonId: 'w_fixture', type: 'fin', finAction: 'tip_select', amount: 200, platform: 'bot', paid: true, provider: 'untrusted' };
    assert.deepEqual(normalizeEvent(event), { event_id: event.event_id, anonId: event.anonId, type: 'fin', finAction: 'tip_select', amount: 200, platform: 'web' });
    for (const amount of [-1, 1000001, Infinity, NaN, '500', 0.001]) assert.equal(normalizeEvent({ ...event, amount }), null);
    const withoutAmount = { ...event };
    delete withoutAmount.amount;
    assert.equal(Object.hasOwn(normalizeEvent(withoutAmount), 'amount'), false);
    assert.equal(normalizeEvent({ ...event, amount: 0 }).amount, 0);
    assert.equal(normalizeEvent({ ...event, finAction: 'payment_success' }), null);
    assert.equal(normalizeEvent({ ...event, finAction: '__proto__' }), null);
});

test('the browser financial helper supports missing/zero amounts and rejects invalid values before sending', () => {
    const events = [];
    const fetch = (url, options) => { events.push(JSON.parse(options.body)); return Promise.resolve({ ok: true }); };
    let sequence = 0;
    const window = { fetch, crypto: { randomUUID: () => `fixture_browser_event_${++sequence}` } };
    const sandbox = {
        window, fetch, navigator: {}, Intl, Date,
        localStorage: { getItem: () => 'w_fixture', setItem() {} },
        sessionStorage: { getItem: () => '1', setItem() {} }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(root, 'js/analytics.js'), 'utf8'), sandbox);
    window.trackFinancialEvent('tip_click');
    window.trackFinancialEvent('tip_select', 0);
    for (const amount of [-1, Infinity, 1000001, 0.001, '500']) window.trackFinancialEvent('tip_click', amount);
    assert.equal(events.length, 2);
    assert.ok(events.every(event => event.type === 'fin'));
    assert.equal(Object.hasOwn(events[0], 'amount'), false);
    assert.equal(events[1].amount, 0);
});

test('financial events are deduplicated and leave all calculator and user metrics unchanged', async t => {
    env(t, noKv);
    const before = await engine.getStatsSummary();
    const finBefore = await engine.getFinancialSummary();
    const event = { event_id: 'fixture_fin_memory_123456', finAction: 'tip_click', amount: 321.25, platform: 'web' };
    assert.deepEqual(await engine.recordFinancialEvent(event), { ok: true, duplicate: false });
    assert.deepEqual(await engine.recordFinancialEvent(event), { ok: true, duplicate: true });
    const after = await engine.getStatsSummary();
    for (const key of ['dau', 'dauBot', 'dauWeb', 'wau', 'mau', 'totalUsers', 'totalCalcs', 'calcsToday', 'calcsByType', 'calcsByPlatform']) assert.deepEqual(after[key], before[key], key);
    assert.equal(after.finStats.clicks, finBefore.clicks + 1);
    assert.equal(after.finStats.amounts.clicks.custom, finBefore.amounts.clicks.custom + 1);
    assert.equal(Object.hasOwn(after.finStats, 'revenue'), false);
    const snapshot = await engine.saveDailySnapshot(engine.getTodayDateStr(), { overwrite: true });
    assert.equal(snapshot.snapshot.finStats.today.clicks, after.finStats.today.clicks);
    assert.equal(snapshot.snapshot.calcsByType.target, before.calcsByType.target);
});

test('optional and zero financial amounts remain unspecified rather than becoming a suggested donation', async t => {
    env(t, noKv);
    const before = await engine.getStatsSummary();
    await engine.ingestWebEvent({ event_id: 'fixture_fin_without_amount_123456', anonId: 'w_fixture', type: 'fin', finAction: 'tip_click' });
    await engine.ingestWebEvent({ event_id: 'fixture_fin_zero_amount_123456', anonId: 'w_fixture', type: 'fin', finAction: 'tip_click', amount: 0 });
    const after = await engine.getStatsSummary();
    assert.equal(after.finStats.clicks, before.finStats.clicks + 2);
    assert.equal(after.finStats.amounts.clicks.unspecified, before.finStats.amounts.clicks.unspecified + 2);
    assert.equal(after.finStats.amounts.clicks['500'], before.finStats.amounts.clicks['500']);
    assert.equal(after.totalCalcs, before.totalCalcs);
});

test('VPS financial Lua only receives gm:fin keys and storage failure never falls back to successful memory counting', async t => {
    env(t, { ...noKv, KV_REST_API_URL: 'https://kv.fixture.invalid', KV_REST_API_TOKEN: 'fixture' });
    const previousFetch = global.fetch;
    t.after(() => { global.fetch = previousFetch; });
    let command;
    global.fetch = async (url, options) => { command = JSON.parse(options.body); return { ok: true, json: async () => ({ result: 1 }) }; };
    const event = { event_id: 'fixture_fin_lua_123456', anonId: 'w_fixture', type: 'fin', finAction: 'tip_select', amount: 500 };
    assert.equal((await engine.ingestWebEvent(event)).ok, true);
    assert.equal(command[0], 'EVAL');
    assert.equal(command[2], '6');
    assert.ok(command.slice(3, 9).every(key => key.startsWith('gm:fin:')));
    assert.equal(command.some(value => String(value).includes('gm:calcs:')), false);
    const memoryBefore = engine._memoryStore.financial.totals.selects;
    global.fetch = async () => ({ ok: false, status: 503, text: async () => 'unavailable' });
    assert.equal((await engine.ingestWebEvent({ ...event, event_id: 'fixture_fin_failure_123456' })).ok, false);
    assert.equal(engine._memoryStore.financial.totals.selects, memoryBefore);
    assert.equal((await engine.getFinancialSummary()).available, false);
});

test('unavailable financial counters do not block the product snapshot or become fabricated zeros', async t => {
    env(t, { ...noKv, KV_REST_API_URL: 'https://kv.fixture.invalid', KV_REST_API_TOKEN: 'fixture' });
    const previousFetch = global.fetch;
    t.after(() => { global.fetch = previousFetch; });
    let stored;
    global.fetch = async (url, options) => {
        const commands = JSON.parse(options.body);
        if (commands.every(command => String(command[1]).startsWith('gm:fin:'))) return { ok: false, status: 503 };
        return { ok: true, json: async () => commands.map(command => {
            if (command[0] === 'SET') { stored = JSON.parse(command[2]); return { result: 'OK' }; }
            return { result: command[0] === 'GET' ? '0' : 0 };
        }) };
    };
    const result = await engine.saveDailySnapshot('2026-12-01', { overwrite: true });
    assert.equal(result.ok, true);
    assert.equal(stored.totalCalcs, 0);
    assert.equal(stored.finStats.available, false);
    assert.equal(Object.hasOwn(stored.finStats, 'clicks'), false);
});

test('admin support callback shows unavailable on failed reads and real counters after recovery', async t => {
    const chatId = 456789;
    const secret = 'admin-support-fixture';
    const token = '123456:fixture';
    const kvUrl = 'https://kv.fixture.invalid';
    env(t, { ...noKv, NODE_ENV: 'production', VERCEL_ENV: undefined,
        KV_REST_API_URL: kvUrl, KV_REST_API_TOKEN: 'fixture', TELEGRAM_BOT_TOKEN: token,
        TELEGRAM_SECRET_TOKEN: secret, ADMIN_CHAT_ID: String(chatId), BOT_POLLING: 'false' });
    const bot = require('../api/bot/index.js');
    const messages = [];
    let financialResponse;
    t.mock.method(global, 'fetch', async (url, options) => {
        const body = JSON.parse(options.body);
        if (url === kvUrl + '/pipeline') {
            if (body.every(([command, key]) => command === 'GET' && key.startsWith('gm:fin:'))) {
                return financialResponse(body);
            }
            return { ok: true, json: async () => body.map(() => ({ result: 1 })) };
        }
        if (url === kvUrl) return { ok: true, json: async () => ({ result: 1 }) };
        assert.ok(url.startsWith('https://api.telegram.org/bot' + token + '/'));
        if (url.endsWith('/sendMessage')) messages.push(body);
        return { ok: true, json: async () => ({ ok: true, result: true }) };
    });
    async function openSupport() {
        const res = response();
        await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': secret }, body: {
            callback_query: { id: 'support-fixture', from: { id: chatId }, data: 'adm_fin',
                message: { chat: { type: 'private', id: chatId }, message_id: 1 } }
        } }, res);
        assert.equal(res.code, 200);
        assert.equal(messages.length, 1);
        const message = messages.pop();
        assert.equal(message.reply_markup.inline_keyboard[0][0].callback_data, 'adm_panel');
        return message.text;
    }
    const unavailable = async () => {
        const text = await openSupport();
        assert.match(text, /Данные временно недоступны/);
        assert.doesNotMatch(text, /\d/);
    };
    financialResponse = () => ({ ok: false, status: 503 });
    await unavailable();
    financialResponse = commands => ({ ok: true, json: async () =>
        commands.map((_, i) => i === 0 ? { error: 'read failed' } : { result: null }) });
    await unavailable();

    const counts = new Map();
    financialResponse = commands => ({ ok: true, json: async () =>
        commands.map(([, key]) => ({ result: counts.get(key) ?? null })) });
    assert.match(await openSupport(), /Переходов в Kaspi Pay: <b>0<\/b>/);
    counts.set('gm:fin:clicks:total', '3');
    counts.set('gm:fin:clicks:amount:500', '2');
    const recovered = await openSupport();
    assert.match(recovered, /Переходов в Kaspi Pay: <b>3<\/b>/);
    assert.match(recovered, /500 ₸: <code>2<\/code>/);
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
    await unavailable();
    assert.match(await engine.formatStatsTelegram(), /Аналитика поддержки:<\/b> Данные временно недоступны/);
});

function loadSupport(config, options = {}) {
    const { document, window: domWindow } = parseHTML(fs.readFileSync(path.join(root, 'main/Support.html'), 'utf8'));
    const events = [];
    const listeners = new Map();
    const navigator = { onLine: true };
    const window = {
        trackFinancialEvent: (...event) => events.push(event),
        addEventListener(type, fn) { listeners.set(type, fn); }
    };
    const sandbox = { window, document, navigator, URL, Intl, AbortSignal,
        fetch: async () => { if (options.fail) throw new Error('offline'); return { ok: true, json: async () => config }; }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(root, 'js/language.js'), 'utf8'), sandbox);
    const translations = vm.runInContext('translations', sandbox);
    sandbox.getTranslation = (key, params = {}) => (translations[document.documentElement.lang] || translations.ru)[key].replace(/\{(\w+)\}/g, (_, key) => String(params[key]));
    vm.runInContext(fs.readFileSync(path.join(root, 'js/support.js'), 'utf8'), sandbox);
    return { document, events, navigator, listeners, Event: domWindow.Event };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('support page keeps payments inactive for missing config, offline mode and unsafe URLs', async () => {
    for (const [config, options] of [[{ enabled: false }, {}], [{ enabled: true, paymentUrl: 'https://attacker.invalid/pay' }, {}], [null, { fail: true }]]) {
        const app = loadSupport(config, options);
        await settle();
        assert.equal(app.document.getElementById('support-pay').hasAttribute('href'), false);
        assert.equal(app.events.filter(event => event[0] === 'support_view').length, 1);
        app.document.getElementById('support-pay').dispatchEvent(new app.Event('click', { cancelable: true }));
        assert.equal(app.events.some(event => event[0] === 'tip_click'), false);
    }
});

test('support presets/custom input and language changes preserve the amount without inventing Kaspi parameters or payments', async () => {
    const app = loadSupport({ enabled: true, paymentUrl: 'https://pay.kaspi.kz/pay/fixture', recipient: 'IP fixture' });
    await settle();
    const payment = app.document.getElementById('support-pay');
    assert.equal(app.document.querySelector('[data-amount="500"]').getAttribute('aria-pressed'), 'true');
    app.document.querySelector('[data-amount="200"]').dispatchEvent(new app.Event('click'));
    const custom = app.document.getElementById('support-custom');
    custom.value = '321.25';
    custom.dispatchEvent(new app.Event('input'));
    custom.dispatchEvent(new app.Event('change'));
    app.document.documentElement.lang = 'kk';
    app.listeners.get('languageChanged')();
    assert.equal(custom.value, '321.25');
    assert.match(app.document.getElementById('support-selection').textContent, /Таңдалды/);
    assert.equal(payment.getAttribute('href'), 'https://pay.kaspi.kz/pay/fixture');
    payment.dispatchEvent(new app.Event('click', { cancelable: true }));
    assert.ok(app.events.some(event => event[0] === 'tip_click' && event[1] === 321.25));
    custom.value = '-20';
    custom.dispatchEvent(new app.Event('input'));
    assert.equal(payment.hasAttribute('href'), false);
    app.navigator.onLine = false;
    app.listeners.get('offline')();
    assert.equal(payment.getAttribute('aria-disabled'), 'true');
});

test('support URLs are served by the local HTTP server with the same API and security headers', async t => {
    env(t, { ...noKv, TIP_JAR_ENABLED: 'false' });
    const server = require('../server.js');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const route of ['/support', '/support/', '/main/Support.html']) {
        const response = await fetch(base + route);
        assert.equal(response.status, 200, route);
        assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
        assert.match(await response.text(), /support-custom/);
    }
    assert.equal((await (await fetch(base + '/api/support')).json()).enabled, false);
});

test('support and donate commands route to project information without changing calculator counters', async t => {
    env(t, { ...noKv, TIP_JAR_ENABLED: 'false', TIP_JAR_BOT_ENABLED: 'true', TELEGRAM_BOT_TOKEN: '123456:fixture', WEBAPP_URL: 'https://grademaster.example' });
    const previousFetch = global.fetch;
    const sent = [];
    t.after(() => { global.fetch = previousFetch; });
    global.fetch = async (url, options) => {
        assert.ok(String(url).startsWith('https://api.telegram.org/bot123456:fixture/'));
        sent.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    };
    const bot = require('../api/bot/index.js');
    bot._setBotInfoForTesting({ username: 'grademaster_fixture_bot', id: '123456' });
    const before = await engine.getStatsSummary();
    for (const [index, text] of ['/support', '/donate', '/support@grademaster_fixture_bot'].entries()) {
        await bot.handleMessage({ message_id: 300 + index, text, from: { id: 456789 }, chat: { id: index === 2 ? -50001 : 456789, type: index === 2 ? 'group' : 'private' } });
    }
    assert.equal(sent.length, 3);
    for (const message of sent) {
        assert.match(message.text, /200 \/ 500 .*1 000/);
        assert.match(message.text, /остаются бесплатными/);
        assert.equal(message.reply_markup.inline_keyboard[0][0].url, 'https://grademaster.example/support');
    }
    const after = await engine.getStatsSummary();
    assert.equal(after.totalCalcs, before.totalCalcs);
    assert.equal(after.finStats.views, before.finStats.views + 3);
    assert.match(bot.getFoolproofHelpText(), /\/donate/);
});
