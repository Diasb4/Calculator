const statsEngine = require('./stats/engine.js');
const { normalizeEvent, relayEvent } = require('./_lib/analytics-relay.js');
const { safeCompare, BoundedMap } = require('./_lib/util.js');
const { protectApi, getClientIp } = require('./_lib/security.js');

const statsIpRateLimit = new BoundedMap(10000);
const STATS_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const STATS_RATE_LIMIT_MAX_COUNT = 60;

function isRateLimited(ip) {
    const now = Date.now();
    const timestamps = (statsIpRateLimit.get(ip) || []).filter(ts => now - ts < STATS_RATE_LIMIT_WINDOW_MS);
    if (timestamps.length >= STATS_RATE_LIMIT_MAX_COUNT) {
        return true;
    }
    timestamps.push(now);
    statsIpRateLimit.set(ip, timestamps);
    return false;
}

module.exports = async function handler(req, res) {
    if (!protectApi(req, res, { methods: ['GET', 'POST'], browser: req.method !== 'GET' })) return;

    // Admin GET endpoint to inspect stats JSON (timing-safe authentication).
    // Note: when deployed on Vercel with relay mode and no Upstash KV, this
    // reads only local/in-memory stats; authoritative metrics live on the VPS.
    if (req.method === 'GET') {
        const authHeader = req.headers ? (req.headers['authorization'] || req.headers['Authorization']) : null;
        const secret = (process.env.CRON_SECRET || '').trim();
        if (!secret) {
            return res.status(503).json({ ok: false, error: 'Stats secret is not configured' });
        }
        if (secret) {
            if (typeof authHeader !== 'string' || !safeCompare(authHeader, `Bearer ${secret}`)) {
                return res.status(401).json({ ok: false, error: 'Unauthorized' });
            }
        }
        const summary = await statsEngine.getStatsSummary();
        return res.status(200).json(summary);
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    // Rate limit per client IP
    const clientIp = getClientIp(req);

    if (clientIp && isRateLimited(clientIp)) {
        res.setHeader('Retry-After', '60');
        return res.status(429).json({ ok: false, error: 'Rate limit exceeded' });
    }

    try {
        let body = req.body || {};
        if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch { return res.status(400).json({ ok: false, error: 'Invalid JSON' }); }
        }

        const event = normalizeEvent(body);
        if (!event) return res.status(400).json({ ok: false, error: 'Invalid analytics event' });
        // Relay mode has exactly one destination; never silently count locally
        // when the shared backend is unavailable.
        if (await relayEvent(event)) return res.status(200).json({ ok: true });

        // Local / KV fallback mode: enforce the same event_id deduplication as VPS ingest.
        const result = await statsEngine.ingestWebEvent(event);
        if (!result.ok) {
            return res.status(503).json({ ok: false, error: 'Analytics storage unavailable' });
        }

        return res.status(200).json({ ok: true, duplicate: Boolean(result.duplicate) });
    } catch (err) {
        console.warn('API /api/stats: analytics delivery failed');
        return res.status(502).json({ ok: false, error: 'Analytics delivery failed' });
    }
};

