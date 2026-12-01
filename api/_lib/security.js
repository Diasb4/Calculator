// Shared boundary checks for both Vercel functions and the standalone server.
const { isIP } = require('node:net');
const { isProduction } = require('./util.js');

function allowedWebOrigin(raw) {
    if (typeof raw !== 'string' || raw.length > 2048) return false;
    let origin;
    try {
        origin = new URL(raw);
        if (origin.origin !== raw || origin.username || origin.password) return false;
    } catch { return false; }
    const local = !isProduction() && !process.env.VERCEL_ENV &&
        origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
    if (local) return true;
    if (origin.protocol !== 'https:') return false;
    const configured = [
        process.env.WEBAPP_URL || 'https://calculator-not-404.vercel.app',
        ...(process.env.ALLOWED_WEB_ORIGINS || '').split(','),
        ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL}`] : [])
    ];
    return configured.some(value => {
        try {
            const url = new URL(value.trim());
            return url.protocol === 'https:' && !url.username && !url.password && url.origin === raw;
        } catch { return false; }
    });
}

function getClientIp(req) {
    const headers = req.headers || {};
    // Vercel overwrites X-Forwarded-For. A self-hosted proxy must append the real
    // client IP and the application port must be inaccessible from the Internet.
    const trustForwarded = process.env.VERCEL === '1' || process.env.TRUST_PROXY === '1';
    const forwarded = headers['x-forwarded-for'];
    const address = trustForwarded && typeof forwarded === 'string'
        ? forwarded.split(',').at(-1).trim()
        : req.socket?.remoteAddress;
    return typeof address === 'string' && isIP(address) ? address : 'unknown';
}

function protectApi(req, res, { methods, browser = false, maxBytes = 8192 } = {}) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Allow', [...methods, 'OPTIONS'].join(', '));
    const deny = (status, code) => {
        res.status(status).json({ ok: false, success: false, code, error: code });
        return false;
    };
    if (browser) {
        res.setHeader('Vary', 'Origin');
        const origin = req.headers?.origin;
        if (origin !== undefined) {
            if (!allowedWebOrigin(origin)) return deny(403, 'ORIGIN_NOT_ALLOWED');
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Access-Control-Allow-Methods', [...methods, 'OPTIONS'].join(', '));
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        } else if (req.headers?.['sec-fetch-site'] === 'cross-site') {
            return deny(403, 'ORIGIN_NOT_ALLOWED');
        }
    }
    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return false;
    }
    if (!methods.includes(req.method)) return deny(405, 'METHOD_NOT_ALLOWED');
    if (!['GET', 'HEAD'].includes(req.method)) {
        const contentType = req.headers?.['content-type'];
        if (contentType && !/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(contentType)) {
            return deny(415, 'JSON_REQUIRED');
        }
        let size;
        try {
            size = Buffer.byteLength(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
        } catch { return deny(400, 'INVALID_JSON'); }
        const declared = Number(req.headers?.['content-length'] || 0);
        if (size > maxBytes || declared > maxBytes) return deny(413, 'PAYLOAD_TOO_LARGE');
    }
    return true;
}

module.exports = { allowedWebOrigin, getClientIp, protectApi };
