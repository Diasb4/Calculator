// api/analytics/events.js
// Authenticated server-to-server ingestion endpoint for website analytics
// relayed from Vercel to the VPS Redis instance.

const statsEngine = require('../stats/engine.js');
const { normalizeEvent } = require('../_lib/analytics-relay.js');
const { safeCompare } = require('../_lib/util.js');

module.exports = async function handler(req, res) {
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    const token = (process.env.ANALYTICS_INGEST_TOKEN || '').trim();
    if (!token) {
        return res.status(503).json({ ok: false, error: 'Analytics ingest token is not configured' });
    }

    const authHeader = req.headers ? (req.headers['authorization'] || req.headers['Authorization']) : null;
    if (typeof authHeader !== 'string' || !safeCompare(authHeader, `Bearer ${token}`)) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try {
            body = JSON.parse(body);
        } catch {
            return res.status(400).json({ ok: false, error: 'Invalid JSON' });
        }
    }

    if (!body || typeof body !== 'object' || typeof body.event_id !== 'string') {
        return res.status(400).json({ ok: false, error: 'Missing event_id' });
    }

    const event = normalizeEvent(body);
    if (!event) {
        return res.status(400).json({ ok: false, error: 'Invalid analytics event' });
    }

    const result = await statsEngine.ingestWebEvent(event);
    if (!result.ok) {
        return res.status(503).json({ ok: false, error: 'Analytics storage unavailable' });
    }

    return res.status(200).json({ ok: true, duplicate: result.duplicate });
};

