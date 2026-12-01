// scripts/import_kv.js
// Восстановление дампа (scripts/export_kv.js) в настроенный KV: Redis (REDIS_URL)
// или Upstash / Vercel KV REST (KV_REST_API_URL + KV_REST_API_TOKEN).
//
//   node --env-file=.env scripts/import_kv.js <файл_дампа.json> [--no-verify]
//
// Сессии студентов (gm:user:<id>:session, gm:user:<id>:lms_session) шифруются
// при записи, если задан SESSION_ENC_KEY (в production SESSION_ENC_KEY обязателен).

const fs = require('node:fs');
const statsEngine = require('../api/stats/engine.js');
const { sealSecret, openSecret, isSealed, hasEncryptionKey, isProduction } = require('../api/_lib/util.js');
const { normalizeValue } = require('./export_kv.js');

const SECRET_KEY_PATTERN = /^gm:user:[^:]+:(session|lms_session)$/;
const SUPPORTED_TYPES = new Set(['string', 'set', 'list', 'hash', 'zset']);
const BATCH_SIZE = 50;
const PIPELINE_TIMEOUT_MS = 15000;

const toArg = (v) => (typeof v === 'object' ? JSON.stringify(v) : String(v));

function validateDump(dump) {
    if (!dump || (typeof dump !== 'object')) {
        throw new Error('Некорректный формат дампа: ожидается JSON-объект или массив');
    }
    const records = Array.isArray(dump) ? dump : dump.data;
    if (!Array.isArray(records)) {
        throw new Error('Некорректный формат дампа: отсутствует массив data');
    }
    for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        if (!rec || typeof rec !== 'object' || typeof rec.key !== 'string' || !rec.key.trim()) {
            throw new Error(`Некорректная запись дампа #${i}: отсутствует key`);
        }
        if (typeof rec.type !== 'string' || !rec.type.trim()) {
            throw new Error(`Некорректная запись дампа #${i} (${rec.key}): отсутствует type`);
        }
        if (!Number.isInteger(rec.ttl) || rec.ttl < -2) throw new Error(`Invalid backup TTL at record #${i}`);
    }
    return records;
}

function isRecordSkippable(record) {
    if (!record || !record.key) return true;
    if (record.type === 'none' || Number(record.ttl) === -2 || Number(record.ttl) === 0) return true;
    if (!SUPPORTED_TYPES.has(record.type)) return true;
    if (record.value === null || record.value === undefined) return true;
    if (record.type === 'set' && (!Array.isArray(record.value) || record.value.length === 0)) return true;
    if (record.type === 'list' && (!Array.isArray(record.value) || record.value.length === 0)) return true;
    if (record.type === 'zset' && (!Array.isArray(record.value) || record.value.length === 0)) return true;
    if (record.type === 'hash') {
        const entries = Array.isArray(record.value) ? record.value : Object.entries(record.value || {}).flat();
        if (entries.length === 0) return true;
    }
    return false;
}

function buildCommands({ key, type, ttl, value }, sealSecrets) {
    if (!key || type === 'none' || Number(ttl) === -2 || Number(ttl) === 0 || value === null || value === undefined) return [];
    const numericTtl = Number(ttl);
    const expire = Number.isFinite(numericTtl) && numericTtl > 0 ? [['EXPIRE', key, Math.ceil(numericTtl)]] : [];

    if (type === 'string') {
        let str = toArg(value);
        if (sealSecrets && SECRET_KEY_PATTERN.test(key) && !isSealed(str)) {
            str = sealSecret(str);
        }
        return [numericTtl > 0 ? ['SET', key, str, 'EX', Math.ceil(numericTtl)] : ['SET', key, str]];
    }
    if (type === 'set' && Array.isArray(value) && value.length > 0) {
        return [['DEL', key], ['SADD', key, ...value.map(toArg)], ...expire];
    }
    if (type === 'list' && Array.isArray(value) && value.length > 0) {
        // DEL first so that a re-run does not append the list twice.
        return [['DEL', key], ['RPUSH', key, ...value.map(toArg)], ...expire];
    }
    if (type === 'hash' && value && typeof value === 'object') {
        // HGETALL comes back as a flat [field, value, ...] array; older dumps hold an object.
        const entries = Array.isArray(value) ? value : Object.entries(value).flat();
        return entries.length > 0 ? [['DEL', key], ['HSET', key, ...entries.map(toArg)], ...expire] : [];
    }
    if (type === 'zset' && Array.isArray(value) && value.length > 0) {
        value = normalizeValue(type, value);
        // WITHSCORES dump is [member, score, member, score, ...]; ZADD wants score member.
        const zArgs = [];
        for (let idx = 0; idx < value.length; idx += 2) {
            zArgs.push(value[idx + 1], value[idx]);
        }
        return zArgs.length > 0 ? [['DEL', key], ['ZADD', key, ...zArgs], ...expire] : [];
    }
    return [];
}

function normalizeHashPairs(raw) {
    if (Array.isArray(raw)) {
        const obj = {};
        for (let i = 0; i < raw.length; i += 2) {
            obj[String(raw[i])] = String(raw[i + 1]);
        }
        return obj;
    }
    if (raw && typeof raw === 'object') {
        const obj = {};
        for (const [k, v] of Object.entries(raw)) {
            obj[String(k)] = String(v);
        }
        return obj;
    }
    return {};
}

function readCommandForVerify(key, type) {
    switch (type) {
        case 'string': return ['GET', key];
        case 'set': return ['SMEMBERS', key];
        case 'hash': return ['HGETALL', key];
        case 'list': return ['LRANGE', key, '0', '-1'];
        case 'zset': return ['ZRANGE', key, '0', '-1', 'WITHSCORES'];
        default: return null;
    }
}

async function verifyRestoredData(records, options = {}) {
    const kv = options.kv || statsEngine;
    const sealSecrets = options.sealSecrets !== undefined ? Boolean(options.sealSecrets) : hasEncryptionKey();
    const timeoutMs = options.timeoutMs || PIPELINE_TIMEOUT_MS;

    const expected = records.filter(r => !isRecordSkippable(r));
    const mismatches = [];
    let verified = 0;

    for (let i = 0; i < expected.length; i += BATCH_SIZE) {
        const batch = expected.slice(i, i + BATCH_SIZE);
        const meta = await kv.kvPipeline(batch.flatMap(r => [['TYPE', r.key], ['TTL', r.key]]), timeoutMs);
        if (!meta) {
            throw new Error('Ошибка сверки после восстановления: KV недоступен');
        }
        const values = await kv.kvPipeline(batch.map(r => readCommandForVerify(r.key, r.type)), timeoutMs);
        if (!values) {
            throw new Error('Ошибка чтения значений при сверке после восстановления');
        }

        batch.forEach((rec, idx) => {
            const actualType = meta[idx * 2];
            const actualTtl = Number(meta[idx * 2 + 1]);
            const actualVal = values[idx];

            if (actualType !== rec.type) {
                mismatches.push({ key: rec.key, reason: `type mismatch: expected ${rec.type}, got ${actualType}` });
                return;
            }
            const expectedTtl = Number(rec.ttl);
            if (Number.isFinite(expectedTtl) && expectedTtl > 0) {
                if (!Number.isFinite(actualTtl) || actualTtl <= 0) {
                    mismatches.push({ key: rec.key, reason: `ttl mismatch: expected >0, got ${actualTtl}` });
                    return;
                }
            } else if (expectedTtl === -1 && actualTtl !== -1) {
                mismatches.push({ key: rec.key, reason: `ttl mismatch: expected -1, got ${actualTtl}` });
                return;
            }

            if (rec.type === 'string') {
                const expectedStr = toArg(rec.value);
                if (typeof actualVal !== 'string') {
                    mismatches.push({ key: rec.key, reason: 'missing string value' });
                    return;
                }
                if (SECRET_KEY_PATTERN.test(rec.key) && sealSecrets) {
                    if (!isSealed(actualVal)) {
                        mismatches.push({ key: rec.key, reason: 'secret key was not sealed' });
                        return;
                    }
                    const expectedPlain = isSealed(expectedStr) ? openSecret(expectedStr) : expectedStr;
                    const actualPlain = openSecret(actualVal);
                    if (expectedPlain !== null && actualPlain !== expectedPlain) {
                        mismatches.push({ key: rec.key, reason: 'sealed secret round-trip mismatch' });
                        return;
                    }
                } else if (actualVal !== expectedStr) {
                    mismatches.push({ key: rec.key, reason: 'string value mismatch' });
                    return;
                }
            } else if (rec.type === 'set') {
                const expSet = new Set(rec.value.map(toArg));
                const actSet = new Set(Array.isArray(actualVal) ? actualVal.map(String) : []);
                if (expSet.size !== actSet.size || [...expSet].some(m => !actSet.has(m))) {
                    mismatches.push({ key: rec.key, reason: 'set members mismatch' });
                    return;
                }
            } else if (rec.type === 'list') {
                const expList = rec.value.map(toArg);
                const actList = Array.isArray(actualVal) ? actualVal.map(String) : [];
                if (expList.length !== actList.length || expList.some((v, j) => v !== actList[j])) {
                    mismatches.push({ key: rec.key, reason: 'list elements mismatch' });
                    return;
                }
            } else if (rec.type === 'hash') {
                const expObj = normalizeHashPairs(rec.value);
                const actObj = normalizeHashPairs(normalizeValue('hash', actualVal));
                const expKeys = Object.keys(expObj);
                const actKeys = Object.keys(actObj);
                if (expKeys.length !== actKeys.length || expKeys.some(k => expObj[k] !== actObj[k])) {
                    mismatches.push({ key: rec.key, reason: 'hash fields mismatch' });
                    return;
                }
            } else if (rec.type === 'zset') {
                const expArr = normalizeValue('zset', rec.value);
                const actArr = normalizeValue('zset', actualVal) || [];
                if (expArr.length !== actArr.length || expArr.some((v, j) => v !== actArr[j])) {
                    mismatches.push({ key: rec.key, reason: 'zset elements mismatch' });
                    return;
                }
            }

            verified++;
        });
    }

    return {
        ok: mismatches.length === 0,
        expectedCount: expected.length,
        verifiedCount: verified,
        mismatches
    };
}

async function importKv(inputFileOrDump, options = {}) {
    const kv = options.kv || statsEngine;
    const verify = options.verify !== false;
    const silent = Boolean(options.silent);
    const timeoutMs = options.timeoutMs || PIPELINE_TIMEOUT_MS;

    const backend = kv.getKvBackend();
    if (!backend) {
        throw new Error('KV не настроен: задайте REDIS_URL или KV_REST_API_URL + KV_REST_API_TOKEN');
    }

    if (isProduction() && !hasEncryptionKey() && !options.allowUnencryptedInProd) {
        throw new Error('SESSION_ENC_KEY is required in production before importing KV dumps');
    }

    let dump = inputFileOrDump;
    if (typeof inputFileOrDump === 'string') {
        try { dump = JSON.parse(fs.readFileSync(inputFileOrDump, 'utf8')); }
        catch { throw new Error('Backup JSON cannot be read or parsed'); }
    }
    const savedAt = Date.parse(dump?.dumpedAt);
    if (Number.isFinite(savedAt) && savedAt > Date.now() + 300000) throw new Error('Backup timestamp is in the future');
    if (!Number.isFinite(savedAt) && validateDump(dump).some(record => record.ttl > 0)) throw new Error('Expiring backup records require a valid dumpedAt timestamp');
    const elapsed = Number.isFinite(savedAt) ? Math.max(0, Math.floor((Date.now() - savedAt) / 1000)) : 0;
    const records = validateDump(dump).map(record => {
        if (!record.key.startsWith('gm:')) throw new Error('Backup contains keys outside the application namespace');
        return record.ttl > 0 ? { ...record, ttl: record.ttl > elapsed ? record.ttl - elapsed : -2 } : record;
    });
    const sealSecrets = options.sealSecrets !== undefined ? Boolean(options.sealSecrets) : hasEncryptionKey();

    if (!silent) {
        console.log(`📦 Записей: ${records.length} → ${backend}${sealSecrets ? ' (сессии шифруются)' : ''}`);
    }

    let imported = 0;
    let skipped = 0;
    let errors = 0;

    for (let i = 0; i < records.length; i += BATCH_SIZE) {
        const slice = records.slice(i, i + BATCH_SIZE);
        const commands = [];
        const owners = [];
        slice.forEach((record, idx) => {
            if (isRecordSkippable(record)) {
                skipped++;
                return;
            }
            const built = buildCommands(record, sealSecrets);
            if (built.length === 0) {
                skipped++;
                return;
            }
            for (const command of built) {
                commands.push(command);
                owners.push(idx);
            }
        });

        if (commands.length > 0) {
            const results = await kv.kvPipeline(commands, timeoutMs);
            const failed = new Set();
            commands.forEach((_, j) => {
                if (!results || results[j] === null || results[j] === undefined) {
                    errors++;
                    failed.add(owners[j]);
                }
            });
            imported += new Set(owners).size - failed.size;
        }

        if (!silent) {
            process.stdout.write(`\r   ${Math.min(i + BATCH_SIZE, records.length)} / ${records.length}`);
        }
    }

    let verification = null;
    if (verify) {
        verification = await verifyRestoredData(records, { kv, sealSecrets, timeoutMs });
        if (!verification.ok) {
            errors += verification.mismatches.length;
        }
    }

    if (!silent) {
        console.log(`\nImported ${imported} keys, skipped ${skipped}, ${errors} errors`);
        if (verification) {
            console.log(`✅ Post-restore check: ${verification.verifiedCount}/${verification.expectedCount} keys verified`);
        }
    }

    return {
        ok: errors === 0 && (!verification || verification.ok),
        imported,
        skipped,
        errors,
        verification
    };
}

async function main() {
    const args = process.argv.slice(2);
    const noVerify = args.includes('--no-verify');
    const inputFile = args.find(a => !a.startsWith('--'));
    if (!inputFile) {
        console.error('Использование: node --env-file=.env scripts/import_kv.js <файл_дампа.json> [--no-verify]');
        process.exit(1);
    }
    const backend = statsEngine.getKvBackend();
    if (!backend) {
        console.error('❌ KV не настроен: задайте REDIS_URL или KV_REST_API_URL + KV_REST_API_TOKEN');
        process.exit(1);
    }

    try {
        const res = await importKv(inputFile, { verify: !noVerify });
        if (!res.ok) {
            process.exitCode = 1;
        }
    } finally {
        await statsEngine.closeKv();
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error('\n❌ Ошибка восстановления:', err.message);
        process.exit(1);
    });
}

module.exports = {
    SECRET_KEY_PATTERN,
    validateDump,
    isRecordSkippable,
    buildCommands,
    verifyRestoredData,
    importKv
};
