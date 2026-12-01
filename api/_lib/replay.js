const crypto = require('node:crypto');
const engine = require('../stats/engine.js');
const { BoundedMap, getBotToken, isProduction, safeCompare } = require('./util.js');

const memory = new BoundedMap(10000);
const CLAIM_LUA = `
local previous = redis.call('GET', KEYS[1])
if previous then
  if previous == ARGV[1] then return 0 else return -1 end
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

async function reserve(key, value, seconds) {
    if (engine.getKvBackend()) {
        const result = await engine.kvCommand(['EVAL', CLAIM_LUA, '1', key, value, String(seconds)]);
        return result === 1 ? 'claimed' : result === 0 ? 'duplicate' : result === -1 ? 'conflict' : 'unavailable';
    }
    // Persistence is mandatory in deployed environments. Local fixtures may use memory.
    if (isProduction() || process.env.VERCEL_ENV) return 'unavailable';
    const previous = memory.get(key);
    if (previous && previous.expires > Date.now()) return previous.value === value ? 'duplicate' : 'conflict';
    memory.set(key, { value, expires: Date.now() + seconds * 1000 });
    return 'claimed';
}

async function claimTelegramUpdate(update) {
    if (!update || typeof update !== 'object' || Array.isArray(update) ||
        !Number.isSafeInteger(update.update_id) || update.update_id < 0) return 'invalid';
    const namespace = digest(getBotToken()).slice(0, 24);
    return reserve(`gm:security:telegram:${namespace}:${update.update_id}`, digest(JSON.stringify(update)), 7 * 86400);
}

function canonicalRequest(req, timestamp, nonce) {
    const url = new URL(req.url, 'http://localhost');
    return [req.method, url.pathname + url.search, timestamp, nonce,
        digest(JSON.stringify(req.body ?? {}))].join('\n');
}

function signAdminRequest(req, key, { timestamp = String(Math.floor(Date.now() / 1000)), nonce = crypto.randomBytes(18).toString('base64url') } = {}) {
    const signature = crypto.createHmac('sha256', key).update(canonicalRequest(req, timestamp, nonce)).digest('hex');
    return { 'x-gm-timestamp': timestamp, 'x-gm-nonce': nonce, 'x-gm-signature': `v1=${signature}` };
}

async function protectAdminReplay(req, res) {
    const reject = (status, code) => { res.status(status).json({ ok: false, error: code }); return false; };
    const key = (process.env.ADMIN_SIGNING_KEY || '').trim();
    if (key.length < 32) return reject(503, 'Admin signing key is not configured');
    const headers = req.headers || {};
    const timestamp = headers['x-gm-timestamp'];
    const nonce = headers['x-gm-nonce'];
    const signature = headers['x-gm-signature'];
    if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || typeof nonce !== 'string' ||
        !/^[a-zA-Z0-9_-]{22,80}$/.test(nonce) || typeof signature !== 'string') return reject(401, 'Invalid request signature');
    const age = Math.floor(Date.now() / 1000) - Number(timestamp);
    if (age > 300 || age < -30) return reject(401, 'Expired request signature');
    let expected;
    try { expected = signAdminRequest(req, key, { timestamp, nonce })['x-gm-signature']; }
    catch { return reject(400, 'Invalid request'); }
    if (!safeCompare(expected, signature)) return reject(401, 'Invalid request signature');
    const result = await reserve(`gm:security:admin:${digest(nonce)}`, digest(canonicalRequest(req, timestamp, nonce)), 600);
    if (result === 'unavailable') return reject(503, 'Replay protection storage unavailable');
    if (result !== 'claimed') return reject(409, 'Request already used');
    return true;
}

module.exports = { claimTelegramUpdate, protectAdminReplay, signAdminRequest };
