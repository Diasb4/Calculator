// scripts/export_kv.js
// Полный дамп настроенного KV — Redis (REDIS_URL) или Upstash / Vercel KV REST
// (KV_REST_API_URL + KV_REST_API_TOKEN) — в JSON-файл для scripts/import_kv.js.
//
//   node --env-file=.env scripts/export_kv.js <файл_дампа.json>

const fs = require('node:fs');
const path = require('node:path');
const statsEngine = require('../api/stats/engine.js');
const { isSealed } = require('../api/_lib/util.js');

const BATCH_SIZE = 100;
const SCAN_COUNT = 200;
const TIMEOUT_MS = 15000;
const SECRET_KEY_PATTERN = /^gm:user:[^:]+:(session|lms_session|du_session)$/;

// RESP2/REST and RESP3 encode collections differently. Persist one JSON shape.
function normalizeValue(type, value) {
    if (type === 'set' && value instanceof Set) return Array.from(value);
    if (type === 'hash') {
        if (value instanceof Map) return Array.from(value.entries()).flat();
        if (Array.isArray(value)) return value.flat();
        if (value && typeof value === 'object') return Object.entries(value).flat();
    }
    if (type === 'zset') {
        if (value instanceof Map) value = Array.from(value.entries());
        if (Array.isArray(value)) return value.flatMap(item => {
            if (Array.isArray(item)) return item.map(String);
            if (item && typeof item === 'object' && 'value' in item && 'score' in item) return [String(item.value), String(item.score)];
            return [String(item)];
        }).map((item, index) => {
            if (index % 2 === 0) return item;
            const score = Number(item);
            if (!Number.isFinite(score)) throw new Error('Invalid sorted-set score');
            return String(score);
        });
    }
    return value;
}

function readCommandFor(key, type) {
    switch (type) {
        case 'string': return ['GET', key];
        case 'set': return ['SMEMBERS', key];
        case 'hash': return ['HGETALL', key];
        case 'list': return ['LRANGE', key, '0', '-1'];
        case 'zset': return ['ZRANGE', key, '0', '-1', 'WITHSCORES'];
        default: return null;
    }
}

function shouldSkipKey(key) {
    return typeof key !== 'string' || !key.startsWith('gm:') || key.startsWith('gm:tmp:');
}

async function scanAllKeys(kv = statsEngine, { match = 'gm:*', count = SCAN_COUNT, timeoutMs = TIMEOUT_MS } = {}) {
    const keys = new Set();
    let cursor = '0';

    do {
        const res = await kv.kvCommand(['SCAN', cursor, 'MATCH', match, 'COUNT', String(count)], timeoutMs);
        if (!res) {
            throw new Error('SCAN не выполнился: KV недоступен');
        }
        let nextCursor;
        let batch;
        if (Array.isArray(res)) {
            nextCursor = String(res[0]);
            batch = Array.isArray(res[1]) ? res[1] : [];
        } else if (typeof res === 'object' && res.cursor !== undefined) {
            nextCursor = String(res.cursor);
            batch = Array.isArray(res.keys) ? res.keys : [];
        } else {
            throw new Error('Некорректный ответ SCAN от KV');
        }
        for (const key of batch) {
            if (!shouldSkipKey(key)) {
                keys.add(key);
            }
        }
        cursor = nextCursor;
    } while (cursor !== '0');

    return Array.from(keys).sort();
}

async function exportKv(outputFile = null, options = {}) {
    // Start before scanning: export duration must never extend an original TTL.
    const dumpedAt = new Date().toISOString();
    const kv = options.kv || statsEngine;
    const timeoutMs = options.timeoutMs || TIMEOUT_MS;
    const silent = Boolean(options.silent);

    const backend = kv.getKvBackend();
    if (!backend) {
        throw new Error('KV не настроен: задайте REDIS_URL или KV_REST_API_URL + KV_REST_API_TOKEN');
    }

    if (!silent) console.log(`📡 Выгрузка из ${backend} (SCAN)...`);
    const keys = await scanAllKeys(kv, { timeoutMs });

    const records = [];
    let skippedExpired = 0;
    let skippedUnsupported = 0;
    let sealedSessionCount = 0;
    let plaintextSessionCount = 0;

    for (let i = 0; i < keys.length; i += BATCH_SIZE) {
        const batchKeys = keys.slice(i, i + BATCH_SIZE);
        const meta = await kv.kvPipeline(batchKeys.flatMap(k => [['TYPE', k], ['TTL', k]]), timeoutMs);
        if (!meta) throw new Error('TYPE/TTL не выполнились: KV недоступен');

        const activeEntries = [];
        batchKeys.forEach((key, j) => {
            const type = meta[j * 2];
            const ttl = Number(meta[j * 2 + 1]);
            if (!type || type === 'none' || ttl === -2 || ttl === 0) {
                skippedExpired++;
                return;
            }
            const cmd = readCommandFor(key, type);
            if (!cmd) {
                skippedUnsupported++;
                return;
            }
            activeEntries.push({ key, type, ttl, cmd });
        });

        if (activeEntries.length > 0) {
            const values = await kv.kvPipeline(activeEntries.map(e => e.cmd), timeoutMs);
            if (!values) throw new Error('Чтение значений не выполнилось: KV недоступен');

            activeEntries.forEach((entry, idx) => {
                const value = normalizeValue(entry.type, values[idx]);
                if (value === null || value === undefined) {
                    skippedExpired++;
                    return;
                }
                if (SECRET_KEY_PATTERN.test(entry.key) && typeof value === 'string') {
                    if (isSealed(value)) sealedSessionCount++;
                    else plaintextSessionCount++;
                }
                records.push({
                    key: entry.key,
                    type: entry.type,
                    ttl: entry.ttl,
                    value
                });
            });
        }

        if (!silent) {
            process.stdout.write(`\r   ${Math.min(i + BATCH_SIZE, keys.length)} / ${keys.length}`);
        }
    }

    const dump = {
        version: 2,
        dumpedAt,
        totalKeys: records.length,
        skippedExpired,
        skippedUnsupported,
        data: records
    };

    if (outputFile) {
        const dir = path.dirname(outputFile);
        if (dir && dir !== '.') {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        const json = JSON.stringify(dump, null, 2);
        fs.writeFileSync(outputFile, json, { mode: 0o600 });
        try {
            fs.chmodSync(outputFile, 0o600);
        } catch {
            // Best-effort permission tightening on non-POSIX filesystems
        }
        if (!silent) {
            console.log(`\n💾 Выгружено ключей: ${records.length} (пропущено истёкших: ${skippedExpired}, неподдерживаемых: ${skippedUnsupported}) → ${outputFile}`);
            console.log(`🔐 Сессий в дампе: зашифрованных=${sealedSessionCount}, открытых=${plaintextSessionCount}`);
            console.error('⚠️ dump contains student credentials — never commit it');
        }
    }

    return {
        dump,
        stats: {
            totalKeys: records.length,
            skippedExpired,
            skippedUnsupported,
            sealedSessionCount,
            plaintextSessionCount
        }
    };
}

async function main() {
    const outputFile = process.argv[2];
    if (!outputFile) {
        console.error('Использование: node --env-file=.env scripts/export_kv.js <файл_дампа.json>');
        process.exit(1);
    }
    const backend = statsEngine.getKvBackend();
    if (!backend) {
        console.error('❌ KV не настроен: задайте REDIS_URL или KV_REST_API_URL + KV_REST_API_TOKEN');
        process.exit(1);
    }

    try {
        await exportKv(outputFile);
    } finally {
        await statsEngine.closeKv();
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error('\n❌ Ошибка выгрузки:', err.message);
        process.exit(1);
    });
}

module.exports = {
    normalizeValue,
    readCommandFor,
    shouldSkipKey,
    scanAllKeys,
    exportKv
};
