const storage = require('../stats/engine.js');
const { scanKeyBatches } = require('./kv-scan.js');

const MIGRATION_KEY = 'gm:migrations:remove_deadlines_v1';
const registries = ['gm:lms_subscribers', 'gm:quiz_subscribers'];
const fields = ['session', 'lms_session', 'completed', 'quiz_completed', 'lms_completed'];

// The alert namespace also contains admin reports and old schedule notifications.
function isRetiredKey(key) {
    if (registries.includes(key)) return true;
    const user = /^gm:user:[^:]+:([^:]+)$/.exec(key);
    if (user) return fields.includes(user[1]);
    return /^gm:alert:(?:expired|daily|evening|1h):(?:lms:)?-?\d+:/.test(key);
}

async function deleteKeys(kv, keys) {
    let removed = 0;
    for (let i = 0; i < keys.length; i += 100) {
        const result = await kv.kvCommand(['DEL', ...keys.slice(i, i + 100)]);
        if (!Number.isInteger(result) || result < 0) throw new Error('KV DEL failed');
        removed += result;
    }
    return removed;
}

// Older application ACLs allow SMEMBERS and DEL but reserve SCAN for maintenance.
// Remove indexed credentials even there. Only a full scan can certify completion.
async function cleanIndexedUsers(kv) {
    const ids = new Set();
    for (const key of [...registries, 'gm:all_users']) {
        const members = await kv.kvCommand(['SMEMBERS', key]);
        if (!Array.isArray(members)) throw new Error('KV SMEMBERS failed');
        for (const id of members) {
            if (/^[^:]+$/.test(id)) ids.add(id);
        }
    }
    const keys = [...ids].flatMap(id => fields.map(field => `gm:user:${id}:${field}`));
    const removed = await deleteKeys(kv, keys);
    return removed + await deleteKeys(kv, registries);
}

async function migrateRetiredKeys(kv = storage) {
    const done = await kv.kvCommand(['EXISTS', MIGRATION_KEY]);
    if (done === 1) return { complete: true, removed: 0 };
    if (done !== 0) throw new Error('KV migration status unavailable');

    let removed = 0;
    try {
        for await (const page of scanKeyBatches(kv)) {
            removed += await deleteKeys(kv, page.filter(isRetiredKey));
        }
    } catch (err) {
        if (err.code !== 'SCAN_UNAVAILABLE') throw err;
        removed += await cleanIndexedUsers(kv);
        return { complete: false, removed };
    }
    // A crash or failed command leaves the migration retryable. Concurrent DELs are safe.
    if (await kv.kvCommand(['SET', MIGRATION_KEY, '1']) !== 'OK') {
        throw new Error('KV migration status write failed');
    }
    return { complete: true, removed };
}

let pending;
let retryAfter = 0;
async function ensureRetiredKeysRemoved() {
    if (!storage.getKvBackend() || Date.now() < retryAfter) return;
    if (!pending) {
        pending = migrateRetiredKeys().then(({ complete, removed }) => {
            if (removed) console.log('Retired keys removed:', removed);
            if (!complete) throw new Error('SCAN required to finish');
        }).catch(() => {
            console.warn('Retired key cleanup incomplete. Check KV access and SCAN/DEL permissions. Will retry.');
            retryAfter = Date.now() + 15 * 60 * 1000;
            pending = null;
        });
    }
    return pending;
}

module.exports = { MIGRATION_KEY, isRetiredKey, migrateRetiredKeys, ensureRetiredKeysRemoved };

// Compose runs this in a short-lived container. The bot never receives the restore role.
async function runMigration() {
    if (process.env.APP_REDIS_URL) {
        if (!process.env.REDIS_URL) {
            console.log('No separate migration role. The bot will run cleanup on startup.');
            return;
        }
        const app = new URL(process.env.APP_REDIS_URL);
        const target = new URL(process.env.REDIS_URL);
        if (target.protocol !== app.protocol || target.host !== app.host || target.pathname !== app.pathname) {
            throw new Error('Different Redis target');
        }
    }
    const { complete, removed } = await migrateRetiredKeys();
    if (!complete) throw new Error('Incomplete migration');
    console.log('Retired key cleanup complete. Keys removed:', removed);
}

if (require.main === module) {
    runMigration().catch(() => {
        console.error('Retired key cleanup failed. Check the Redis target, environment marker and SCAN/DEL permissions.');
        process.exitCode = 1;
    }).finally(() => storage.closeKv());
}
