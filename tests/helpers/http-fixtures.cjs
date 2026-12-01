// Functional endpoint tests authenticate like their real clients. Security tests
// deliberately call the handler directly to exercise missing/incorrect secrets.
const { signAdminRequest } = require('../../api/_lib/replay.js');
let updateId = 900000;
const signingKey = 'fixture-only-admin-signing-key-32-bytes-plus';
async function authorized(handler, req, res, key, header, prefix = '') {
    const previous = process.env[key];
    const previousSigning = process.env.ADMIN_SIGNING_KEY;
    const token = 'fixture-only-secret-42f9ac59842b4a278c27';
    process.env[key] = token;
    process.env.ADMIN_SIGNING_KEY = signingKey;
    if (!res.setHeader) res.setHeader = () => {};
    try {
        const request = { ...req, method: req.method || 'GET', headers: { ...req.headers, [header]: prefix + token } };
        if (key === 'TELEGRAM_SECRET_TOKEN' && request.method === 'POST') {
            request.body = { ...req.body, update_id: req.body?.update_id ?? ++updateId };
        }
        if (key === 'CRON_SECRET' || request.method === 'GET' && (req.query?.setup || req.query?.action)) {
            request.url ||= (key === 'CRON_SECRET' ? '/api/cron' : '/api/bot') + (req.query ? '?' + new URLSearchParams(req.query) : '');
            Object.assign(request.headers, signAdminRequest(request, signingKey));
        }
        return await handler(request, res);
    } finally {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
        if (previousSigning === undefined) delete process.env.ADMIN_SIGNING_KEY;
        else process.env.ADMIN_SIGNING_KEY = previousSigning;
    }
}

module.exports = {
    signedAdmin: async (handler, req, res) => {
        const previous = process.env.ADMIN_SIGNING_KEY;
        process.env.ADMIN_SIGNING_KEY = signingKey;
        const request = { ...req, url: req.url || '/api/bot?' + new URLSearchParams(req.query), headers: { ...req.headers } };
        Object.assign(request.headers, signAdminRequest(request, signingKey));
        try { return await handler(request, res); }
        finally {
            if (previous === undefined) delete process.env.ADMIN_SIGNING_KEY;
            else process.env.ADMIN_SIGNING_KEY = previous;
        }
    },
    authorizedWebhook: (handler, req, res) => authorized(handler, req, res, 'TELEGRAM_SECRET_TOKEN', 'x-telegram-bot-api-secret-token'),
    authorizedCron: (handler, req, res) => authorized(handler, req, res, 'CRON_SECRET', 'authorization', 'Bearer ')
};
