// tests/security.test.cjs
// Comprehensive security & protection tests for GradeMaster Bot and Website

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { authorizedWebhook, signedAdmin } = require('./helpers/http-fixtures.cjs');
const bot = require('../api/bot/index.js');

test('Security: analyzeMessageSecurity identifies BotFather, phishing and safe messages', () => {
    // 1. BotFather deep link (the exact case from user inquiry)
    const bfAnalysis = bot.analyzeMessageSecurity('https://t.me/botfather?startattach=aitugrademaster_bot');
    assert.strictEqual(bfAnalysis.hasLinks, true);
    assert.strictEqual(bfAnalysis.isBotFatherLink, true);
    assert.strictEqual(bfAnalysis.isSuspicious, true);
    assert.ok(bfAnalysis.warnings.some(w => w.includes('@BotFather')));

    // 2. Phishing / token theft attempt
    const phishAnalysis = bot.analyzeMessageSecurity('Перейдите по ссылке: https://fake-aitu-auth.com/login?token=abc');
    assert.strictEqual(phishAnalysis.hasLinks, true);
    assert.strictEqual(phishAnalysis.isBotFatherLink, false);
    assert.strictEqual(phishAnalysis.isSuspicious, true);
    assert.ok(phishAnalysis.warnings.some(w => w.includes('подозрительные маркеры')));

    // 3. Normal external educational link
    const normalLink = bot.analyzeMessageSecurity('Смотрите лекцию: https://astanait.edu.kz/study');
    assert.strictEqual(normalLink.hasLinks, true);
    assert.strictEqual(normalLink.isBotFatherLink, false);
    assert.strictEqual(normalLink.isSuspicious, false);
    assert.ok(normalLink.warnings.some(w => w.includes('внешняя ссылка')));

    // 4. Safe academic text without links
    const safeText = bot.analyzeMessageSecurity('Здравствуйте, подскажите как посчитать кумулятивный GPA за 2 триместра?');
    assert.strictEqual(safeText.hasLinks, false);
    assert.strictEqual(safeText.isBotFatherLink, false);
    assert.strictEqual(safeText.isSuspicious, false);
    assert.strictEqual(safeText.warnings.length, 0);

    // 5. Handles null/undefined safely
    const nullAnalysis = bot.analyzeMessageSecurity(null);
    assert.strictEqual(nullAnalysis.hasLinks, false);
    assert.strictEqual(nullAnalysis.warnings.length, 0);
});

test('Security: Bot provides safety alert to admin and guidance to student when BotFather link is sent', async () => {
    const origToken = process.env.TELEGRAM_BOT_TOKEN;
    const origAdmin = process.env.ADMIN_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = 'mock_bot_token_sec_123';
    process.env.ADMIN_CHAT_ID = '999888';
    const studentChatId = 'student_bf_test_101';
    const adminChatId = '999888';

    const originalFetch = global.fetch;
    const sentApiMessages = [];

    global.fetch = async (url, options = {}) => {
        if (url && url.includes('telegram.org')) {
            const body = options.body ? JSON.parse(options.body) : {};
            sentApiMessages.push({ url, body });
            return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true, result: { message_id: 999 } })
            };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const mockRes = {
        status: () => mockRes,
        json: () => mockRes,
        setHeader: () => mockRes
    };

    try {
        bot._userRateLimits.clear();
        sentApiMessages.length = 0;

        // Student sends BotFather startattach link
        await authorizedWebhook(bot, {
            method: 'POST',
            body: {
                message: {
                    chat: { id: studentChatId },
                    text: 'https://t.me/botfather?startattach=aitugrademaster_bot',
                    from: { id: studentChatId, username: 'tempoloss' }
                }
            }
        }, mockRes);

        // 1. Admin should receive a notification with a security warning
        const adminMsg = sentApiMessages.find(m => String(m.body.chat_id) === String(adminChatId));
        assert.ok(adminMsg, 'Admin must be notified of the message');
        assert.match(adminMsg.body.text, /🛡️ <b>Безопасность:<\/b>/);
        assert.match(adminMsg.body.text, /@BotFather/);
        assert.match(adminMsg.body.text, /Ни в коем случае не нажимайте/);
        assert.strictEqual(adminMsg.body.disable_web_page_preview, true, 'Link preview must be disabled for security');

        // 2. Student should receive guidance explaining that BotFather is not needed
        const studentMsg = sentApiMessages.find(m => String(m.body.chat_id) === String(studentChatId));
        assert.ok(studentMsg, 'Student must receive a response');
        assert.match(studentMsg.body.text, /ссылки на <b>@BotFather<\/b> не требуются/);
        assert.match(studentMsg.body.text, /\/help/);
        assert.strictEqual(studentMsg.body.disable_web_page_preview, true);

    } finally {
        global.fetch = originalFetch;
        bot._userRateLimits.clear();
        if (origToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = origToken;
        else delete process.env.TELEGRAM_BOT_TOKEN;
        if (origAdmin !== undefined) process.env.ADMIN_CHAT_ID = origAdmin;
        else delete process.env.ADMIN_CHAT_ID;
    }
});

test('Security: /reply validates target ID format', async () => {
    const origToken = process.env.TELEGRAM_BOT_TOKEN;
    const origAdmin = process.env.ADMIN_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = 'mock_bot_token_sec_123';
    process.env.ADMIN_CHAT_ID = '999888';
    const adminChatId = '999888';
    const originalFetch = global.fetch;
    const sentApiMessages = [];

    global.fetch = async (url, options = {}) => {
        if (url && url.includes('telegram.org')) {
            sentApiMessages.push(JSON.parse(options.body));
            return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 111 } }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const mockRes = { status: () => mockRes, json: () => mockRes, setHeader: () => mockRes };

    try {
        // Calling /reply with invalid targetId (non-numeric / script injection)
        sentApiMessages.length = 0;
        await authorizedWebhook(bot, {
            method: 'POST',
            body: {
                message: {
                    chat: { id: adminChatId },
                    text: '/reply notanid Привет студент',
                    from: { id: adminChatId, username: 'admin' }
                }
            }
        }, mockRes);

        const responseMsg = sentApiMessages.find(m => String(m.chat_id) === String(adminChatId));
        assert.ok(responseMsg);
        assert.match(responseMsg.text, /некорректный ID пользователя/);
        assert.strictEqual(sentApiMessages.some(m => m.chat_id === 'notanid'), false, 'Must not send to invalid ID');
    } finally {
        global.fetch = originalFetch;
        if (origToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = origToken;
        else delete process.env.TELEGRAM_BOT_TOKEN;
        if (origAdmin !== undefined) process.env.ADMIN_CHAT_ID = origAdmin;
        else delete process.env.ADMIN_CHAT_ID;
    }
});

test('Security: Webhook setup endpoint enforces TELEGRAM_SECRET_TOKEN authentication', async () => {
    const originalSecret = process.env.TELEGRAM_SECRET_TOKEN;
    const originalToken = process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = 'mock_bot_token_sec_123';
    process.env.TELEGRAM_SECRET_TOKEN = 'super_secret_webhook_key_456';

    const originalFetch = global.fetch;
    global.fetch = async () => ({ ok: true, json: async () => ({ ok: true, result: true }) });

    try {
        let statusCode = null;
        let responsePayload = null;
        const mockRes = {
            setHeader: () => {},
            status: (code) => { statusCode = code; return mockRes; },
            json: (data) => { responsePayload = data; }
        };

        // 1. Without secret token -> 401 Unauthorized
        await bot({
            method: 'GET',
            query: { setup: '1' },
            headers: {}
        }, mockRes);
        assert.strictEqual(statusCode, 401);
        assert.strictEqual(responsePayload.ok, false);

        // 2. With wrong secret token -> 401 Unauthorized
        await bot({
            method: 'GET',
            query: { setup: '1' },
            headers: { 'x-telegram-bot-api-secret-token': 'wrong_secret' }
        }, mockRes);
        assert.strictEqual(statusCode, 401);

        // 3. With correct secret token via header -> 200 OK
        await signedAdmin(bot, {
            method: 'GET',
            query: { setup: '1' },
            headers: { 'x-telegram-bot-api-secret-token': 'super_secret_webhook_key_456' }
        }, mockRes);
        assert.strictEqual(statusCode, 200);
        assert.strictEqual(responsePayload.ok, true);

        // 4. Secret in the query string is no longer accepted (it leaks into logs) -> 401
        await bot({
            method: 'GET',
            query: { setup: '1', secret: 'super_secret_webhook_key_456' },
            headers: {}
        }, mockRes);
        assert.strictEqual(statusCode, 401);
        assert.strictEqual(responsePayload.ok, false);

        // 5. Bearer authorization header -> 200 OK
        await signedAdmin(bot, {
            method: 'GET',
            query: { setup: '1' },
            headers: { authorization: 'Bearer super_secret_webhook_key_456' }
        }, mockRes);
        assert.strictEqual(statusCode, 200);
        assert.strictEqual(responsePayload.ok, true);

    } finally {
        global.fetch = originalFetch;
        if (originalSecret !== undefined) process.env.TELEGRAM_SECRET_TOKEN = originalSecret;
        else delete process.env.TELEGRAM_SECRET_TOKEN;
        if (originalToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = originalToken;
        else delete process.env.TELEGRAM_BOT_TOKEN;
    }
});

test('Security: vercel.json includes complete security headers and restricted CORS methods', () => {
    const vercelConfigPath = path.join(__dirname, '../vercel.json');
    assert.ok(fs.existsSync(vercelConfigPath));
    const config = JSON.parse(fs.readFileSync(vercelConfigPath, 'utf8'));

    // Check headers rule for all pages /(.*)
    const globalRule = config.headers.find(h => h.source === '/(.*)');
    assert.ok(globalRule, 'Global security header rule must exist');

    const headersMap = {};
    for (const h of globalRule.headers) {
        headersMap[h.key.toLowerCase()] = h.value;
    }

    assert.strictEqual(headersMap['x-content-type-options'], 'nosniff');
    assert.strictEqual(headersMap['x-frame-options'], 'SAMEORIGIN');
    assert.strictEqual(headersMap['x-xss-protection'], '0');
    assert.strictEqual(headersMap['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.ok(headersMap['strict-transport-security'].includes('max-age=31536000'));
    assert.ok(headersMap['permissions-policy'].includes('camera=()'));

    // Private JSON responses must not be cached or opened to every browser origin.
    const apiRule = config.headers.find(h => h.source === '/api/(.*)');
    assert.ok(apiRule, 'API header rule must exist');
    assert.equal(apiRule.headers.find(h => h.key === 'Cache-Control').value, 'no-store');
    assert.ok(!apiRule.headers.some(h => h.key === 'Access-Control-Allow-Origin' && h.value === '*'));
});

test('Feature: extractTargetIdFromReply extracts user ID from various Telegram notification templates', () => {
    // Standard template
    const text1 = '📨 Сообщение от студента:\n\n👤 От: @tempoloss (ID: <code>8123089212</code>)\n💬 Текст:\nping\n\n💡 Чтобы ответить: просто ответьте на это сообщение (Reply)';
    assert.strictEqual(bot.extractTargetIdFromReply(text1), '8123089212');

    // Plain text without code tag
    const text2 = '📨 Сообщение от студента:\n👤 От: Иван (ID: 123456789)\n💬 Текст: привет';
    assert.strictEqual(bot.extractTargetIdFromReply(text2), '123456789');

    // From /reply command prompt
    const text3 = '💡 Чтобы ответить: /reply 987654321 Ваш ответ';
    assert.strictEqual(bot.extractTargetIdFromReply(text3), '987654321');

    // Negative ID (channels/groups)
    const text4 = '👤 От: Группа (ID: <code>-1001234567890</code>)';
    assert.strictEqual(bot.extractTargetIdFromReply(text4), '-1001234567890');

    // Irrelevant text
    assert.strictEqual(bot.extractTargetIdFromReply('Обычное сообщение без ID'), null);
    assert.strictEqual(bot.extractTargetIdFromReply(null), null);
});

test('Feature: Admin can swipe-reply directly to student notification without typing /reply', async () => {
    const origToken = process.env.TELEGRAM_BOT_TOKEN;
    const origAdmin = process.env.ADMIN_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = 'mock_bot_token_sec_123';
    process.env.ADMIN_CHAT_ID = '999888';
    const adminChatId = '999888';
    const targetStudentId = '8123089212';

    const originalFetch = global.fetch;
    const sentApiMessages = [];

    global.fetch = async (url, options = {}) => {
        if (url && url.includes('telegram.org')) {
            sentApiMessages.push(JSON.parse(options.body));
            return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 888 } }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const mockRes = { status: () => mockRes, json: () => mockRes, setHeader: () => mockRes };

    try {
        sentApiMessages.length = 0;

        // Admin swipes to reply to the bot's forwarded notification
        await authorizedWebhook(bot, {
            method: 'POST',
            body: {
                message: {
                    message_id: 555,
                    chat: { id: adminChatId },
                    from: { id: adminChatId, username: 'admin' },
                    text: 'Я буду ждать от тебя еще тестов :)',
                    reply_to_message: {
                        message_id: 444,
                        text: '📨 Сообщение от студента:\n\n👤 От: @tempoloss (ID: <code>8123089212</code>)\n💬 Текст:\nping\n\n💡 Чтобы ответить: просто ответьте на это сообщение (Reply) или /reply 8123089212 Ваш ответ'
                    }
                }
            }
        }, mockRes);

        // 1. Student receives the reply
        const studentMsg = sentApiMessages.find(m => String(m.chat_id) === targetStudentId);
        assert.ok(studentMsg, 'Student must receive the message from swipe reply');
        assert.match(studentMsg.text, /Я буду ждать от тебя еще тестов :\)/);
        assert.match(studentMsg.text, /Ответ от администратора GradeMaster/);

        // 2. Admin receives confirmation of successful delivery
        const confirmMsg = sentApiMessages.find(m => String(m.chat_id) === adminChatId);
        assert.ok(confirmMsg, 'Admin must receive delivery confirmation');
        assert.match(confirmMsg.text, /Ответ успешно доставлен студенту/);
        assert.match(confirmMsg.text, /8123089212/);

    } finally {
        global.fetch = originalFetch;
        if (origToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = origToken;
        else delete process.env.TELEGRAM_BOT_TOKEN;
        if (origAdmin !== undefined) process.env.ADMIN_CHAT_ID = origAdmin;
        else delete process.env.ADMIN_CHAT_ID;
    }
});

test('Security: Webhook POST enforces timing-safe TELEGRAM_SECRET_TOKEN verification', async () => {
    const origSecret = process.env.TELEGRAM_SECRET_TOKEN;
    const origToken = process.env.TELEGRAM_BOT_TOKEN;
    const origFetch = global.fetch;

    process.env.TELEGRAM_SECRET_TOKEN = 'secret_token_guard_777';
    process.env.TELEGRAM_BOT_TOKEN = '123456:mock_token_for_test';

    global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 1 } })
    });

    function createMockRes() {
        return {
            statusCode: 200,
            headers: {},
            setHeader(k, v) { this.headers[k] = v; },
            status(code) { this.statusCode = code; return this; },
            json(data) { this.body = data; return this; },
            end() { this.ended = true; return this; }
        };
    }

    try {
        // 1. Missing secret token on POST -> 401
        const resMissing = createMockRes();
        await bot({
            method: 'POST',
            headers: {},
            body: { message: { chat: { id: 123 }, text: '/start' } }
        }, resMissing);
        assert.strictEqual(resMissing.statusCode, 401);
        assert.deepStrictEqual(resMissing.body, { error: 'Unauthorized' });

        // 2. Wrong token on POST -> 401
        const resWrong = createMockRes();
        await bot({
            method: 'POST',
            headers: { 'x-telegram-bot-api-secret-token': 'wrong_attacker_token' },
            body: { message: { chat: { id: 123 }, text: '/start' } }
        }, resWrong);
        assert.strictEqual(resWrong.statusCode, 401);

        // 3. Different length token -> 401
        const resDiffLen = createMockRes();
        await bot({
            method: 'POST',
            headers: { 'x-telegram-bot-api-secret-token': 'secret_token' },
            body: { message: { chat: { id: 123 }, text: '/start' } }
        }, resDiffLen);
        assert.strictEqual(resDiffLen.statusCode, 401);

        // 4. Correct token on POST -> 200
        const resValid = createMockRes();
        await bot({
            method: 'POST',
            headers: { 'x-telegram-bot-api-secret-token': 'secret_token_guard_777' },
            body: { update_id: 500001, message: { chat: { id: 123 }, text: '/start' } }
        }, resValid);
        assert.strictEqual(resValid.statusCode, 200);
        assert.strictEqual(resValid.body.ok, true);
    } finally {
        global.fetch = origFetch;
        if (origSecret !== undefined) process.env.TELEGRAM_SECRET_TOKEN = origSecret;
        else delete process.env.TELEGRAM_SECRET_TOKEN;
        if (origToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = origToken;
        else delete process.env.TELEGRAM_BOT_TOKEN;
    }
});

test('Security: api/cron enforces timing-safe CRON_SECRET verification', async () => {
    const cronHandler = require('../api/cron.js');
    const origSecret = process.env.CRON_SECRET;
    process.env.CRON_SECRET = 'cron_secret_high_security_999';

    function createMockRes() {
        return {
            statusCode: 200,
            headers: {},
            setHeader(k, v) { this.headers[k] = v; },
            status(code) { this.statusCode = code; return this; },
            json(data) { this.body = data; return this; }
        };
    }

    try {
        // Missing auth header -> 401
        const res1 = createMockRes();
        await cronHandler({ method: 'GET', headers: {} }, res1);
        assert.strictEqual(res1.statusCode, 401);

        // Incorrect token -> 401
        const res2 = createMockRes();
        await cronHandler({ method: 'GET', headers: { authorization: 'Bearer wrong_cron_key' } }, res2);
        assert.strictEqual(res2.statusCode, 401);

        // Incorrect prefix -> 401
        const res3 = createMockRes();
        await cronHandler({ method: 'GET', headers: { authorization: 'cron_secret_high_security_999' } }, res3);
        assert.strictEqual(res3.statusCode, 401);
    } finally {
        if (origSecret !== undefined) process.env.CRON_SECRET = origSecret;
        else delete process.env.CRON_SECRET;
    }
});

test('Security: api/stats enforces IP rate-limiting to prevent Redis storage flooding', async () => {
    const statsEndpoint = require('../api/stats.js');

    function createMockRes() {
        return {
            statusCode: 200,
            headers: {},
            setHeader(k, v) { this.headers[k] = v; },
            status(code) { this.statusCode = code; return this; },
            json(data) { this.body = data; return this; }
        };
    }

    const testIp = '198.51.100.42';
    let hit429 = false;

    // Send 70 rapid telemetry visits from the same IP (limit is 60/min)
    for (let i = 0; i < 70; i++) {
        const res = createMockRes();
        await statsEndpoint({
            method: 'POST',
            headers: { 'x-forwarded-for': testIp },
            body: { anonId: `test_ip_flood_${i % 5}`, type: 'visit' }
        }, res);

        if (res.statusCode === 429) {
            hit429 = true;
            assert.strictEqual(res.body.ok, false);
            assert.match(res.body.error, /Rate limit exceeded/);
            break;
        }
    }

    assert.strictEqual(hit429, true, 'api/stats must rate limit aggressive IP after threshold');
});


