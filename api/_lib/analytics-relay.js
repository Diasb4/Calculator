const { randomUUID } = require('node:crypto');
const { normalizeFinancialFields } = require('./financial.js');

// Only allow the documented event fields across the server boundary.
function normalizeEvent(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const anonId = typeof body.anonId === 'string' ? body.anonId.trim() : '';
    const type = body.type || 'visit';
    const calcType = typeof body.calcType === 'string' ? body.calcType.trim().toLowerCase() : undefined;
    if (!/^[a-zA-Z0-9_-]{3,32}$/.test(anonId) || !['visit', 'calc', 'fin'].includes(type)) return null;
    if (type === 'calc' && !['total', 'gpa', 'cumulative', 'attendance', 'target', 'tracker', 'tracker_lms_sync', 'convert'].includes(calcType)) return null;
    if (body.event_id !== undefined && (typeof body.event_id !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(body.event_id))) return null;
    const financial = type === 'fin' ? normalizeFinancialFields(body) : null;
    if (type === 'fin' && !financial) return null;
    return { event_id: body.event_id || randomUUID(), anonId, type,
        ...(type === 'calc' ? { calcType } : {}), ...(financial || {}), platform: 'web' };
}

async function relayEvent(event) {
    const rawUrl = (process.env.ANALYTICS_BACKEND_URL || '').trim();
    const token = (process.env.ANALYTICS_BACKEND_TOKEN || '').trim();
    if (!rawUrl && !token) return false; // Existing local storage mode.
    let url;
    try { url = new URL(rawUrl); } catch { throw new Error('Analytics relay configuration invalid'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !token) {
        throw new Error('Analytics relay requires HTTPS and a server token');
    }
    const response = await fetch(url.href, {
        method: 'POST',
        redirect: 'error', // Never send credentials to a redirected host.
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('Analytics backend rejected event');
    return true;
}

module.exports = { normalizeEvent, relayEvent };
