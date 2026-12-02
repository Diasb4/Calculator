// api/stats/engine.js
const { safeErrorLabel } = require('../_lib/util.js');
// Privacy-preserving anonymous analytics engine for GradeMaster, plus the shared
// KV access layer: Redis over TCP (REDIS_URL) or Upstash / Vercel KV over REST,
// with an in-memory fallback when neither is configured.

const crypto = require('node:crypto');
const { BoundedSet } = require('../_lib/util.js');
const { FIN_ACTION_BUCKETS, FIN_AMOUNT_BUCKETS, normalizeFinancialFields, financialAmountBucket } = require('../_lib/financial.js');

const EVENT_DEDUP_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const RETENTION_TTL_SEC = 90 * 24 * 60 * 60;  // 90 days
const KNOWN_CALC_TYPES = ['total', 'gpa', 'cumulative', 'attendance', 'target', 'tracker', 'tracker_lms_sync', 'convert'];

function normalizeCalcType(calcType) {
    const normalized = typeof calcType === 'string' ? calcType.trim().toLowerCase() : '';
    return KNOWN_CALC_TYPES.includes(normalized) ? normalized : 'other';
}

const UNION_CARD_LUA = `
local count = redis.call('SUNIONSTORE', KEYS[1], unpack(KEYS, 2))
redis.call('DEL', KEYS[1])
return count
`.trim();

const INGEST_WEB_EVENT_LUA = `
if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[1]) then
  redis.call('SADD', KEYS[2], ARGV[2])
  redis.call('EXPIRE', KEYS[2], ARGV[3])
  redis.call('SADD', KEYS[3], ARGV[2])
  redis.call('EXPIRE', KEYS[3], ARGV[3])
  redis.call('SADD', KEYS[4], ARGV[2])
  if ARGV[4] == 'calc' then
    redis.call('INCR', KEYS[5])
    redis.call('INCR', KEYS[6])
    redis.call('EXPIRE', KEYS[6], ARGV[3])
    redis.call('INCR', KEYS[7])
    redis.call('INCR', KEYS[8])
  end
  return 1
end
return 0
`.trim();

// Financial intent is isolated even at the deduplication-key level. It never
// changes product activity, calculator counts, user sets or confirmed revenue.
const INGEST_FINANCIAL_EVENT_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
-- Lua execution is atomic but Redis does not roll back a script's earlier writes
-- on a runtime error. Validate every counter before writing the deduplication key.
for i = 2, 6 do
  if i ~= 5 or ARGV[3] == '1' then
    local kind = redis.call('TYPE', KEYS[i]).ok
    if kind ~= 'none' and kind ~= 'string' then return redis.error_reply('Invalid financial counter') end
    local value = redis.call('GET', KEYS[i])
    if value and ((value ~= '0' and not string.match(value, '^[1-9][0-9]*$')) or tonumber(value) >= 9007199254740991) then
      return redis.error_reply('Invalid financial counter')
    end
  end
end
if redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[1]) then
  redis.call('INCR', KEYS[2])
  redis.call('INCR', KEYS[3])
  redis.call('EXPIRE', KEYS[3], ARGV[2])
  redis.call('INCR', KEYS[4])
  if ARGV[3] == '1' then redis.call('INCR', KEYS[5]) end
  redis.call('INCR', KEYS[6])
  redis.call('EXPIRE', KEYS[6], ARGV[2])
  return 1
end
return 0
`.trim();

// In-memory fallback for local development / testing when KV is not configured
const memoryStore = {
    financial: {
        seenEvents: new BoundedSet(10000),
        totals: { views: 0, selects: 0, clicks: 0 },
        days: new Map(),
        byPlatform: { web: 0, bot: 0 },
        amounts: { selects: { 200: 0, 500: 0, 1000: 0, custom: 0, unspecified: 0 }, clicks: { 200: 0, 500: 0, 1000: 0, custom: 0, unspecified: 0 } }
    },
    dau: new Map(), // dateStr -> Set of anonIds
    dauBot: new Map(),
    dauWeb: new Map(),
    usersAll: new Set(),
    seenEvents: new BoundedSet(10000),
    snapshots: new Map(), // dateStr -> snapshot object
    calcsTotal: 0,
    calcsToday: new Map(), // dateStr -> count
    calcsByType: {
        total: 0,
        gpa: 0,
        cumulative: 0,
        attendance: 0,
        target: 0,
        tracker: 0,
        tracker_lms_sync: 0,
        convert: 0,
        other: 0
    },
    calcsByPlatform: {
        web: 0,
        bot: 0
    }
};

/**
 * Get current date string in Astana timezone (UTC+5 / Asia/Almaty) -> YYYY-MM-DD
 */
function getTodayDateStr(offsetDays = 0) {
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Almaty',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });
    const todayAlmaty = formatter.format(new Date()); // YYYY-MM-DD in Asia/Almaty
    if (!offsetDays) return todayAlmaty;
    const [year, month, day] = todayAlmaty.split('-').map(Number);
    const shifted = new Date(Date.UTC(year, month - 1, day + offsetDays));
    return shifted.toISOString().slice(0, 10);
}

/**
 * Anonymize Telegram Chat ID into a permanent, one-way 12-char pseudonym.
 * It is impossible to recover the student's identity, chat_id, or username from this hash.
 */
function anonymizeUserId(rawId) {
    if (!rawId) return 'anon_unknown';
    const salt = (process.env.ANALYTICS_SALT || process.env.TELEGRAM_BOT_TOKEN || 'gm_secure_salt_grade_master_2026').trim();
    return crypto.createHmac('sha256', salt).update(String(rawId)).digest('hex').slice(0, 12);
}

function getUpstashConfig() {
    const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim();
    const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
    return url && token ? { url, token } : null;
}

/** 'redis' (REDIS_URL), 'upstash' (REST URL + token) or null (memory fallback). */
function getKvBackend() {
    if ((process.env.REDIS_URL || '').trim()) return 'redis';
    if (getUpstashConfig()) return 'upstash';
    return null;
}

let redisClient = null;
let redisConnectPromise = null;
let redisIdentity = null;
let redisVerified = false;
let redisVerification = null;
let lastRedisErrorLogAt = 0;

function getStorageEnvironment() {
    if (process.env.VERCEL_ENV === 'preview') return 'preview';
    return process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production' ? 'production' : 'development';
}

function getRedisClient() {
    const identity = crypto.createHash('sha256').update((process.env.REDIS_URL || '') + ':' + getStorageEnvironment()).digest('hex');
    if (redisClient && redisIdentity !== identity) {
        redisClient.destroy();
        redisClient = null;
        redisVerified = false;
        redisVerification = null;
    }
    if (redisClient) return redisClient;
    redisIdentity = identity;
    const { createClient } = require('redis');
    redisClient = createClient({
        url: process.env.REDIS_URL,
        disableOfflineQueue: true,
        socket: {
            connectTimeout: 5000,
            reconnectStrategy: (retries) => Math.min(1000 * 2 ** retries, 30000)
        }
    });
    redisClient.on('error', (err) => {
        const now = Date.now();
        if (now - lastRedisErrorLogAt >= 60000) {
            lastRedisErrorLogAt = now;
            console.warn('Redis error:', safeErrorLabel(err));
        }
    });
    redisClient.on('ready', () => { redisVerified = false; redisVerification = null; });
    redisConnectPromise = redisClient.connect();
    redisConnectPromise.catch(() => { });
    return redisClient;
}

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The connected Redis client, or null if it is not ready within `timeoutMs`. */
async function getReadyRedisClient(timeoutMs) {
    const expected = getStorageEnvironment();
    if (process.env.KV_ENVIRONMENT !== expected) return null;
    const client = getRedisClient();
    if (!client.isReady) {
        await withTimeout(redisConnectPromise, timeoutMs).catch(() => { });
    }
    if (!client.isReady) return null;
    if (!redisVerified) {
        redisVerification ||= withTimeout(client.sendCommand(['GET', '__gm_environment']), timeoutMs)
            .then(value => value === expected).catch(() => false);
        redisVerified = await redisVerification;
        if (!redisVerified) redisVerification = null;
    }
    return redisVerified ? client : null;
}

/**
 * Execute one Redis command. Returns null when no backend is configured or the
 * command fails, which callers treat as "fall back to memory".
 */
async function kvCommand(commandArray, timeoutMs = 3000) {
    const backend = getKvBackend();

    if (backend === 'redis') {
        const client = await getReadyRedisClient(timeoutMs);
        if (!client) return null;
        try {
            return await withTimeout(client.sendCommand(commandArray.map(String)), timeoutMs);
        } catch {
            console.warn(`KV command failed: ${commandArray[0]}`);
            return null;
        }
    }

    if (backend !== 'upstash') {
        return null; // Signals fallback to memoryStore
    }

    const { url: rawUrl, token } = getUpstashConfig();
    const cleanUrl = rawUrl.replace(/\/+$/, '');

    try {
        const res = await fetch(cleanUrl, {
            method: 'POST',
            redirect: 'error',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(commandArray),
            signal: AbortSignal.timeout(timeoutMs)
        });

        if (!res.ok) {
            console.warn('KV command HTTP error:', res.status);
            return null;
        }

        const data = await res.json();
        return data?.result !== undefined ? data.result : null;
    } catch (err) {
        if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message?.includes('aborted')) {
            return null; // Graceful timeout fallback to memoryStore without polluting logs
        }
        console.warn('KV command network warning:', safeErrorLabel(err));
        return null;
    }
}

/**
 * Execute several commands in one round trip. Returns one result per command
 * (undefined for a failed command, null for a missing key), or null if the
 * backend is unavailable.
 */
async function kvPipeline(commands, timeoutMs = 2500) {
    const backend = getKvBackend();
    if (!backend || !Array.isArray(commands) || commands.length === 0) {
        return null;
    }

    if (backend === 'redis') {
        const client = await getReadyRedisClient(timeoutMs);
        if (!client) return null;
        try {
            const settled = await withTimeout(
                Promise.allSettled(commands.map(cmd => client.sendCommand(cmd.map(String)))),
                timeoutMs
            );
            return settled.map(r => (r.status === 'fulfilled' ? r.value : undefined));
        } catch {
            console.warn(`KV pipeline timed out (${commands.length} commands)`);
            return null;
        }
    }

    const { url: rawUrl, token } = getUpstashConfig();
    const cleanUrl = rawUrl.replace(/\/+$/, '');
    const pipelineUrl = cleanUrl.endsWith('/pipeline') ? cleanUrl : `${cleanUrl}/pipeline`;

    try {
        const res = await fetch(pipelineUrl, {
            method: 'POST',
            redirect: 'error',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(commands),
            signal: AbortSignal.timeout(timeoutMs)
        });

        if (!res.ok) {
            console.warn('KV pipeline HTTP error:', res.status);
            return null;
        }

        const data = await res.json();
        return Array.isArray(data) ? data.map(item => item?.error ? undefined : item?.result) : null;
    } catch (err) {
        if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message?.includes('aborted')) {
            return null; // Graceful timeout fallback to memoryStore without polluting logs
        }
        console.warn('KV pipeline network warning:', safeErrorLabel(err));
        return null;
    }
}

function isKvReady() {
    const backend = getKvBackend();
    if (backend === 'redis') return redisClient?.isReady === true && redisVerified;
    return backend === 'upstash';
}

/** Closes the Redis connection (no-op for Upstash and memory). */
async function closeKv() {
    if (!redisClient) return;
    const client = redisClient;
    redisClient = null;
    redisConnectPromise = null;
    redisIdentity = null;
    redisVerified = false;
    redisVerification = null;
    try {
        await withTimeout(client.close(), 5000);
    } catch {
        try { client.destroy(); } catch { }
    }
}

/**
 * Record an anonymous visit (DAU / MAU)
 * @param {Object} opts
 * @param {string} opts.anonId - 12-char pseudonym (bot) or w_xxxxxx (web)
 * @param {'bot'|'web'} opts.platform
 */
async function recordVisit({ anonId, platform = 'bot' }) {
    if (!anonId) return false;
    const cleanId = String(anonId).slice(0, 32);
    const today = getTodayDateStr();

    // 1. Update memory fallback
    if (!memoryStore.dau.has(today)) memoryStore.dau.set(today, new Set());
    memoryStore.dau.get(today).add(cleanId);

    if (platform === 'bot') {
        if (!memoryStore.dauBot.has(today)) memoryStore.dauBot.set(today, new Set());
        memoryStore.dauBot.get(today).add(cleanId);
    } else {
        if (!memoryStore.dauWeb.has(today)) memoryStore.dauWeb.set(today, new Set());
        memoryStore.dauWeb.get(today).add(cleanId);
    }
    memoryStore.usersAll.add(cleanId);

    // 2. Persist to Vercel KV / Upstash Redis
    const commands = [
        ['SADD', `gm:dau:${today}`, cleanId],
        ['EXPIRE', `gm:dau:${today}`, 7776000], // 90 days retention
        ['SADD', `gm:dau:${platform}:${today}`, cleanId],
        ['EXPIRE', `gm:dau:${platform}:${today}`, 7776000],
        ['SADD', 'gm:users:all', cleanId]
    ];

    const pipelineRes = await kvPipeline(commands, 1500);
    return pipelineRes !== null;
}

/**
 * Record a calculation event
 * @param {Object} opts
 * @param {'total'|'gpa'|'cumulative'|'attendance'|'target'|'tracker'|'tracker_lms_sync'|'convert'} opts.calcType
 * @param {'bot'|'web'} opts.platform
 */
async function recordCalculation({ calcType = 'total', platform = 'bot' }) {
    const today = getTodayDateStr();
    const type = normalizeCalcType(calcType);
    const plat = platform === 'web' ? 'web' : 'bot';

    // 1. Memory fallback
    memoryStore.calcsTotal++;
    memoryStore.calcsToday.set(today, (memoryStore.calcsToday.get(today) || 0) + 1);
    memoryStore.calcsByType[type] = (memoryStore.calcsByType[type] || 0) + 1;
    memoryStore.calcsByPlatform[plat] = (memoryStore.calcsByPlatform[plat] || 0) + 1;

    // 2. Persist to Vercel KV / Upstash Redis
    const commands = [
        ['INCR', 'gm:calcs:total'],
        ['INCR', `gm:calcs:${today}`],
        ['EXPIRE', `gm:calcs:${today}`, 7776000],
        ['INCR', `gm:calcs:type:${type}`],
        ['INCR', `gm:calcs:platform:${plat}`]
    ];

    const pipelineRes = await kvPipeline(commands, 1500);
    return pipelineRes !== null;
}

/**
 * Atomically deduplicate and persist a relayed web analytics event.
 * Uses a single Redis Lua EVAL when a KV backend is configured so dedup and
 * metric increments succeed or fail together; falls back to memoryStore only
 * when no KV backend is configured (local dev / tests).
 */
async function ingestWebEvent(event) {
    if (event?.type === 'fin') return recordFinancialEvent({ ...event, platform: 'web' });
    const { event_id: eventId, anonId, type = 'visit', calcType } = event;
    if (!eventId || !anonId) return { ok: false, duplicate: false };
    const cleanId = String(anonId).slice(0, 32);
    const today = getTodayDateStr();
    const mappedType = normalizeCalcType(calcType);

    const backend = getKvBackend();
    if (backend) {
        const res = await kvCommand([
            'EVAL',
            INGEST_WEB_EVENT_LUA,
            '8',
            `gm:evt:${eventId}`,
            `gm:dau:${today}`,
            `gm:dau:web:${today}`,
            'gm:users:all',
            'gm:calcs:total',
            `gm:calcs:${today}`,
            `gm:calcs:type:${mappedType}`,
            'gm:calcs:platform:web',
            String(EVENT_DEDUP_TTL_SEC),
            cleanId,
            String(RETENTION_TTL_SEC),
            type === 'calc' ? 'calc' : 'visit'
        ], 3000);

        if (res === null) {
            return { ok: false, duplicate: false };
        }
        return { ok: true, duplicate: Number(res) === 0 };
    }

    // In-memory fallback (when no KV backend is configured)
    if (memoryStore.seenEvents.has(eventId)) {
        return { ok: true, duplicate: true };
    }
    memoryStore.seenEvents.add(eventId);

    if (!memoryStore.dau.has(today)) memoryStore.dau.set(today, new Set());
    memoryStore.dau.get(today).add(cleanId);
    if (!memoryStore.dauWeb.has(today)) memoryStore.dauWeb.set(today, new Set());
    memoryStore.dauWeb.get(today).add(cleanId);
    memoryStore.usersAll.add(cleanId);

    if (type === 'calc') {
        memoryStore.calcsTotal++;
        memoryStore.calcsToday.set(today, (memoryStore.calcsToday.get(today) || 0) + 1);
        memoryStore.calcsByType[mappedType] = (memoryStore.calcsByType[mappedType] || 0) + 1;
        memoryStore.calcsByPlatform.web++;
    }

    return { ok: true, duplicate: false };
}

async function recordFinancialEvent(event) {
    const fields = normalizeFinancialFields(event);
    const eventId = event?.event_id === undefined ? crypto.randomUUID() : event.event_id;
    const platform = event?.platform || 'bot';
    if (!fields || !['web', 'bot'].includes(platform) || typeof eventId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(eventId)) {
        return { ok: false, duplicate: false };
    }
    const today = getTodayDateStr();
    const bucket = FIN_ACTION_BUCKETS[fields.finAction];
    const amountBucket = financialAmountBucket(fields.amount);
    if (getKvBackend()) {
        const result = await kvCommand([
            'EVAL', INGEST_FINANCIAL_EVENT_LUA, '6',
            `gm:fin:evt:${eventId}`, `gm:fin:${bucket}:total`, `gm:fin:${bucket}:${today}`,
            `gm:fin:platform:${platform}`, `gm:fin:${bucket}:amount:${amountBucket}`,
            `gm:fin:platform:${platform}:${today}`,
            String(EVENT_DEDUP_TTL_SEC), String(RETENTION_TTL_SEC), bucket === 'views' ? '0' : '1'
        ], 3000);
        return { ok: result !== null, duplicate: result !== null && Number(result) === 0 };
    }
    const financial = memoryStore.financial;
    if (financial.seenEvents.has(eventId)) return { ok: true, duplicate: true };
    financial.seenEvents.add(eventId);
    if (!financial.days.has(today)) financial.days.set(today, { views: 0, selects: 0, clicks: 0, byPlatform: { web: 0, bot: 0 } });
    financial.totals[bucket]++;
    financial.days.get(today)[bucket]++;
    financial.byPlatform[platform]++;
    financial.days.get(today).byPlatform[platform]++;
    if (bucket !== 'views') financial.amounts[bucket][amountBucket]++;
    const oldest = getTodayDateStr(-90);
    for (const date of financial.days.keys()) if (date < oldest) financial.days.delete(date);
    return { ok: true, duplicate: false };
}

async function getFinancialSummary(date = getTodayDateStr()) {
    const unavailable = { available: false, date, currency: 'KZT', intentOnly: true };
    if (!getKvBackend()) {
        if (getStorageEnvironment() !== 'development') return unavailable;
        const financial = memoryStore.financial;
        const day = financial.days.get(date) || { views: 0, selects: 0, clicks: 0, byPlatform: { web: 0, bot: 0 } };
        return {
            available: true, date, currency: 'KZT', intentOnly: true,
            ...financial.totals, today: { ...day, byPlatform: { ...day.byPlatform } },
            byPlatform: { ...financial.byPlatform },
            amounts: { selects: { ...financial.amounts.selects }, clicks: { ...financial.amounts.clicks } }
        };
    }
    const keys = [
        ...['views', 'selects', 'clicks'].map(bucket => `gm:fin:${bucket}:total`),
        ...['views', 'selects', 'clicks'].map(bucket => `gm:fin:${bucket}:${date}`),
        'gm:fin:platform:web', 'gm:fin:platform:bot',
        `gm:fin:platform:web:${date}`, `gm:fin:platform:bot:${date}`,
        ...['selects', 'clicks'].flatMap(bucket => FIN_AMOUNT_BUCKETS.map(amount => `gm:fin:${bucket}:amount:${amount}`))
    ];
    const results = await kvPipeline(keys.map(key => ['GET', key]), 3000);
    if (!Array.isArray(results) || results.length !== keys.length || results.some(value =>
        value !== null && ((typeof value !== 'string' && typeof value !== 'number') || !/^(0|[1-9][0-9]*)$/.test(String(value)) || !Number.isSafeInteger(Number(value)))
    )) return unavailable;
    const count = index => parseInt(results[index], 10) || 0;
    return {
        available: true, date, currency: 'KZT', intentOnly: true,
        views: count(0), selects: count(1), clicks: count(2),
        today: { views: count(3), selects: count(4), clicks: count(5), byPlatform: { web: count(8), bot: count(9) } },
        byPlatform: { web: count(6), bot: count(7) },
        amounts: {
            selects: Object.fromEntries(FIN_AMOUNT_BUCKETS.map((amount, index) => [amount, count(10 + index)])),
            clicks: Object.fromEntries(FIN_AMOUNT_BUCKETS.map((amount, index) => [amount, count(10 + FIN_AMOUNT_BUCKETS.length + index)]))
        }
    };
}

/**
 * Get aggregated analytics metrics
 */
async function getStatsSummary() {
    const today = getTodayDateStr();
    const yesterday = getTodayDateStr(-1);

    const backend = getKvBackend();
    if (backend) {
        // Collect last 7 days dates for WAU
        const past7DaysKeys = [];
        for (let i = 0; i < 7; i++) {
            past7DaysKeys.push(`gm:dau:${getTodayDateStr(-i)}`);
        }

        // Collect last 30 days dates for MAU
        const past30DaysKeys = [];
        for (let i = 0; i < 30; i++) {
            past30DaysKeys.push(`gm:dau:${getTodayDateStr(-i)}`);
        }

        const wauUnionCmd = backend === 'redis'
            ? ['EVAL', UNION_CARD_LUA, String(1 + past7DaysKeys.length), `gm:tmp:wau:${crypto.randomUUID()}`, ...past7DaysKeys]
            : ['SUNION', ...past7DaysKeys];
        const mauUnionCmd = backend === 'redis'
            ? ['EVAL', UNION_CARD_LUA, String(1 + past30DaysKeys.length), `gm:tmp:mau:${crypto.randomUUID()}`, ...past30DaysKeys]
            : ['SUNION', ...past30DaysKeys];

        const commands = [
            ['SCARD', `gm:dau:${today}`],              // 0: DAU today
            ['SCARD', `gm:dau:bot:${today}`],          // 1: Bot today
            ['SCARD', `gm:dau:web:${today}`],          // 2: Web today
            ['SCARD', `gm:dau:${yesterday}`],          // 3: DAU yesterday
            ['SCARD', 'gm:users:all'],                 // 4: Total users all time
            ['GET', 'gm:calcs:total'],                 // 5: Total calcs all time
            ['GET', `gm:calcs:${today}`],              // 6: Calcs today
            ['GET', `gm:calcs:${yesterday}`],          // 7: Calcs yesterday
            ['GET', 'gm:calcs:type:total'],            // 8
            ['GET', 'gm:calcs:type:gpa'],              // 9
            ['GET', 'gm:calcs:type:cumulative'],       // 10
            ['GET', 'gm:calcs:type:attendance'],       // 11
            ['GET', 'gm:calcs:type:target'],           // 12
            ['GET', 'gm:calcs:type:tracker'],          // 13
            ['GET', 'gm:calcs:type:tracker_lms_sync'], // 14
            ['GET', 'gm:calcs:type:convert'],          // 15
            ['GET', 'gm:calcs:type:other'],            // 16
            ['GET', 'gm:calcs:platform:web'],          // 17
            ['GET', 'gm:calcs:platform:bot'],          // 18
            wauUnionCmd,                               // 19: WAU unique union
            mauUnionCmd                                // 20: MAU unique union
        ];

        const results = await kvPipeline(commands, 3500);

        if (Array.isArray(results) && results.length >= 21) {
            const dauToday = parseInt(results[0], 10) || 0;
            const dauBot = parseInt(results[1], 10) || 0;
            const dauWeb = parseInt(results[2], 10) || 0;
            const dauYesterday = parseInt(results[3], 10) || 0;
            const totalUsers = parseInt(results[4], 10) || dauToday;
            const totalCalcs = parseInt(results[5], 10) || 0;
            const calcsToday = parseInt(results[6], 10) || 0;
            const calcsYesterday = parseInt(results[7], 10) || 0;

            const calcTotal = parseInt(results[8], 10) || 0;
            const calcGPA = parseInt(results[9], 10) || 0;
            const calcCum = parseInt(results[10], 10) || 0;
            const calcAtt = parseInt(results[11], 10) || 0;
            const calcTarget = parseInt(results[12], 10) || 0;
            const calcTracker = parseInt(results[13], 10) || 0;
            const calcTrackerLmsSync = parseInt(results[14], 10) || 0;
            const calcConvert = parseInt(results[15], 10) || 0;
            const calcOther = parseInt(results[16], 10) || 0;
            const calcsWeb = parseInt(results[17], 10) || 0;
            const calcsBot = parseInt(results[18], 10) || 0;

            const wau = Array.isArray(results[19])
                ? results[19].length
                : (results[19] !== null && results[19] !== undefined && !Number.isNaN(Number(results[19])) ? Number(results[19]) : dauToday);
            const mau = Array.isArray(results[20])
                ? results[20].length
                : (results[20] !== null && results[20] !== undefined && !Number.isNaN(Number(results[20])) ? Number(results[20]) : Math.max(wau, dauToday));

            return {
                finStats: await getFinancialSummary(today),
                storage: 'kv',
                backend,
                today,
                dau: dauToday,
                dauBot,
                dauWeb,
                dauYesterday,
                wau,
                mau,
                totalUsers,
                totalCalcs,
                calcsToday,
                calcsYesterday,
                calcsByType: {
                    total: calcTotal,
                    gpa: calcGPA,
                    cumulative: calcCum,
                    attendance: calcAtt,
                    target: calcTarget,
                    tracker: calcTracker,
                    tracker_lms_sync: calcTrackerLmsSync,
                    convert: calcConvert,
                    other: calcOther
                },
                calcsByPlatform: {
                    web: calcsWeb,
                    bot: calcsBot
                }
            };
        }
    }

    // Memory store fallback
    const dauToday = memoryStore.dau.get(today)?.size || 0;
    const dauBot = memoryStore.dauBot.get(today)?.size || 0;
    const dauWeb = memoryStore.dauWeb.get(today)?.size || 0;
    const dauYesterday = memoryStore.dau.get(yesterday)?.size || 0;

    const wauSet = new Set();
    for (let i = 0; i < 7; i++) {
        const daySet = memoryStore.dau.get(getTodayDateStr(-i));
        if (daySet) daySet.forEach(id => wauSet.add(id));
    }
    const mauSet = new Set();
    for (let i = 0; i < 30; i++) {
        const daySet = memoryStore.dau.get(getTodayDateStr(-i));
        if (daySet) daySet.forEach(id => mauSet.add(id));
    }

    return {
        finStats: await getFinancialSummary(today),
        storage: 'memory',
        today,
        dau: dauToday,
        dauBot,
        dauWeb,
        dauYesterday,
        wau: wauSet.size,
        mau: mauSet.size,
        totalUsers: memoryStore.usersAll.size || dauToday,
        totalCalcs: memoryStore.calcsTotal,
        calcsToday: memoryStore.calcsToday.get(today) || 0,
        calcsYesterday: memoryStore.calcsToday.get(yesterday) || 0,
        calcsByType: { ...memoryStore.calcsByType },
        calcsByPlatform: { ...memoryStore.calcsByPlatform }
    };
}

/**
 * Persist a permanent (no-TTL) daily statistical snapshot for `dateStr` (YYYY-MM-DD).
 * Defaults to yesterday in Asia/Almaty. Idempotent unless `overwrite: true`.
 */
async function saveDailySnapshot(dateStr = getTodayDateStr(-1), { overwrite = false } = {}) {
    const targetDate = (typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim()))
        ? dateStr.trim()
        : getTodayDateStr(-1);

    let snapshot;
    const backend = getKvBackend();

    if (backend) {
        const results = await kvPipeline([
            ['SCARD', `gm:dau:${targetDate}`],              // 0
            ['SCARD', `gm:dau:web:${targetDate}`],          // 1
            ['SCARD', `gm:dau:bot:${targetDate}`],          // 2
            ['SCARD', 'gm:users:all'],                      // 3
            ['GET', 'gm:calcs:total'],                      // 4
            ['GET', `gm:calcs:${targetDate}`],              // 5
            ['GET', 'gm:calcs:type:total'],                 // 6
            ['GET', 'gm:calcs:type:gpa'],                   // 7
            ['GET', 'gm:calcs:type:cumulative'],            // 8
            ['GET', 'gm:calcs:type:attendance'],            // 9
            ['GET', 'gm:calcs:type:target'],                // 10
            ['GET', 'gm:calcs:type:tracker'],               // 11
            ['GET', 'gm:calcs:type:tracker_lms_sync'],      // 12
            ['GET', 'gm:calcs:type:convert'],               // 13
            ['GET', 'gm:calcs:type:other'],                 // 14
            ['GET', 'gm:calcs:platform:web'],               // 15
            ['GET', 'gm:calcs:platform:bot']                // 16
        ], 3000);

        if (!Array.isArray(results) || results.length < 17) {
            return { ok: false, created: false, date: targetDate, snapshot: null };
        }

        const dau = parseInt(results[0], 10) || 0;
        snapshot = {
            finStats: await getFinancialSummary(targetDate),
            date: targetDate,
            dau,
            dauWeb: parseInt(results[1], 10) || 0,
            dauBot: parseInt(results[2], 10) || 0,
            totalUsers: parseInt(results[3], 10) || dau,
            totalCalcs: parseInt(results[4], 10) || 0,
            calcsToday: parseInt(results[5], 10) || 0,
            calcsByType: {
                total: parseInt(results[6], 10) || 0,
                gpa: parseInt(results[7], 10) || 0,
                cumulative: parseInt(results[8], 10) || 0,
                attendance: parseInt(results[9], 10) || 0,
                target: parseInt(results[10], 10) || 0,
                tracker: parseInt(results[11], 10) || 0,
                tracker_lms_sync: parseInt(results[12], 10) || 0,
                convert: parseInt(results[13], 10) || 0,
                other: parseInt(results[14], 10) || 0
            },
            calcsByPlatform: {
                web: parseInt(results[15], 10) || 0,
                bot: parseInt(results[16], 10) || 0
            },
            savedAt: new Date().toISOString()
        };

        const setCmd = overwrite
            ? ['SET', `gm:snapshot:${targetDate}`, JSON.stringify(snapshot)]
            : ['SET', `gm:snapshot:${targetDate}`, JSON.stringify(snapshot), 'NX'];

        const saveRes = await kvPipeline([
            setCmd,
            ['SADD', 'gm:snapshots:dates', targetDate]
        ], 3000);

        if (!Array.isArray(saveRes)) {
            return { ok: false, created: false, date: targetDate, snapshot: null };
        }

        const created = saveRes[0] === 'OK' || saveRes[0] === 1 || saveRes[0] === true;
        if (overwrite || !memoryStore.snapshots.has(targetDate)) {
            memoryStore.snapshots.set(targetDate, snapshot);
        }
        return { ok: true, created, date: targetDate, snapshot };
    }

    // Memory store fallback
    const dau = memoryStore.dau.get(targetDate)?.size || 0;
    snapshot = {
        finStats: await getFinancialSummary(targetDate),
        date: targetDate,
        dau,
        dauWeb: memoryStore.dauWeb.get(targetDate)?.size || 0,
        dauBot: memoryStore.dauBot.get(targetDate)?.size || 0,
        totalUsers: memoryStore.usersAll.size || dau,
        totalCalcs: memoryStore.calcsTotal,
        calcsToday: memoryStore.calcsToday.get(targetDate) || 0,
        calcsByType: { ...memoryStore.calcsByType },
        calcsByPlatform: { ...memoryStore.calcsByPlatform },
        savedAt: new Date().toISOString()
    };

    const existed = memoryStore.snapshots.has(targetDate);
    if (!existed || overwrite) {
        memoryStore.snapshots.set(targetDate, snapshot);
    }
    return {
        ok: true,
        created: !existed || overwrite,
        date: targetDate,
        snapshot: memoryStore.snapshots.get(targetDate)
    };
}

/**
 * Retrieve persisted daily statistical snapshots (newest first, up to `limit`).
 */
async function getDailySnapshots(limit = 30) {
    const safeLimit = Math.min(365, Math.max(1, parseInt(limit, 10) || 30));
    const backend = getKvBackend();

    if (backend) {
        const datesRes = await kvCommand(['SMEMBERS', 'gm:snapshots:dates'], 3000);
        if (Array.isArray(datesRes)) {
            const sortedDates = datesRes
                .map(d => String(d))
                .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
                .sort((a, b) => b.localeCompare(a))
                .slice(0, safeLimit);

            if (sortedDates.length === 0) return [];

            const snapResults = await kvPipeline(
                sortedDates.map(d => ['GET', `gm:snapshot:${d}`]),
                3000
            );
            if (Array.isArray(snapResults)) {
                const snapshots = [];
                for (const raw of snapResults) {
                    if (typeof raw === 'string' && raw.trim()) {
                        try {
                            snapshots.push(JSON.parse(raw));
                        } catch {
                            // Skip malformed snapshot JSON
                        }
                    } else if (raw && typeof raw === 'object') {
                        snapshots.push(raw);
                    }
                }
                return snapshots;
            }
        }
    }

    return Array.from(memoryStore.snapshots.values())
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
        .slice(0, safeLimit);
}

/**
 * Formats statistics for Telegram admin display
 */
async function formatStatsTelegram() {
    const stats = await getStatsSummary();

    const totalCalculations = stats.totalCalcs;
    const t = stats.calcsByType || {};
    const p = stats.calcsByPlatform || { web: 0, bot: 0 };
    const trackerTotal = (t.tracker || 0) + (t.tracker_lms_sync || 0);
    const sumByType = (t.total || 0) + (t.gpa || 0) + (t.cumulative || 0) + (t.attendance || 0) +
        (t.target || 0) + trackerTotal + (t.convert || 0) + (t.other || 0);
    const denom = totalCalculations || sumByType || 1;
    const pct = (val) => Math.round(((val || 0) / denom) * 100);

    const pTotal = pct(t.total);
    const pGPA = pct(t.gpa);
    const pCum = pct(t.cumulative);
    const pAtt = pct(t.attendance);
    const pTarget = pct(t.target);
    const pTracker = pct(trackerTotal);
    const pConvert = pct(t.convert);

    const storageBadge = stats.backend === 'redis'
        ? '🟢 Redis'
        : (stats.backend === 'upstash' ? '🟢 Upstash Redis' : '🟡 In-Memory');

    const trackerDetail = t.tracker_lms_sync ? ` (в т.ч. LMS sync: ${t.tracker_lms_sync})` : '';
    const otherLine = (t.other || 0) > 0
        ? `\n• 📦 Прочие: <b>${pct(t.other)}%</b> (<code>${t.other}</code>)`
        : '';
    const fin = stats.finStats;
    const financialSection = fin?.available
        ? `☕ <b>Поддержка проекта (события, не платежи):</b>\n` +
          `• Просмотры: <code>${fin.views}</code> (сегодня ${fin.today.views})\n` +
          `• Выбор суммы: <code>${fin.selects}</code> (сегодня ${fin.today.selects})\n` +
          `• Переходы в Kaspi: <code>${fin.clicks}</code> (сегодня ${fin.today.clicks})\n\n`
        : `☕ <b>Аналитика поддержки:</b> Данные временно недоступны\n\n`;

    return `📊 <b>Статистика использования GradeMaster:</b>\n\n` +
        `👥 <b>Уникальные пользователи:</b>\n` +
        `• <b>Сегодня (DAU):</b> <code>${stats.dau}</code> (🤖 Бот: <b>${stats.dauBot}</b> | 🌐 Сайт: <b>${stats.dauWeb}</b>)\n` +
        `• <b>Вчера:</b> <code>${stats.dauYesterday}</code>\n` +
        `• <b>За 7 дней (WAU):</b> <code>${stats.wau}</code>\n` +
        `• <b>За 30 дней (MAU):</b> <code>${stats.mau}</code>\n` +
        `• <b>Всего за всё время:</b> <code>${stats.totalUsers}</code>\n\n` +
        `🧮 <b>Выполненные расчёты:</b>\n` +
        `• <b>Сегодня:</b> <code>${stats.calcsToday}</code>\n` +
        `• <b>Всего:</b> <code>${totalCalculations}</code> (🤖 Бот: <b>${p.bot || 0}</b> | 🌐 Сайт: <b>${p.web || 0}</b>)\n\n` +
        `📈 <b>Популярность калькуляторов:</b>\n` +
        `• 📝 Итоговая оценка: <b>${pTotal}%</b> (<code>${t.total || 0}</code>)\n` +
        `• 🎓 GPA триместра: <b>${pGPA}%</b> (<code>${t.gpa || 0}</code>)\n` +
        `• 📚 Кумулятивный GPA: <b>${pCum}%</b> (<code>${t.cumulative || 0}</code>)\n` +
        `• 🚪 Посещаемость: <b>${pAtt}%</b> (<code>${t.attendance || 0}</code>)\n` +
        `• 🎯 Целевой GPA: <b>${pTarget}%</b> (<code>${t.target || 0}</code>)\n` +
        `• 🏆 Трекер стипендии: <b>${pTracker}%</b> (<code>${trackerTotal}</code>)${trackerDetail}\n` +
        `• 🔄 Конвертер GPA: <b>${pConvert}%</b> (<code>${t.convert || 0}</code>)${otherLine}\n\n` +
        financialSection +
        `🔒 <i>100% Анонимно: Персональные данные отсутствуют. Идентификаторы зашифрованы HMAC-SHA256.</i>\n` +
        `⚙️ <i>Хранилище: ${storageBadge}</i>`;
}

module.exports = {
    getStorageEnvironment,
    anonymizeUserId,
    getTodayDateStr,
    recordVisit,
    recordCalculation,
    recordFinancialEvent,
    getFinancialSummary,
    ingestWebEvent,
    getStatsSummary,
    saveDailySnapshot,
    getDailySnapshots,
    formatStatsTelegram,
    kvCommand,
    kvPipeline,
    getKvBackend,
    isKvReady,
    closeKv,
    _memoryStore: memoryStore
};

