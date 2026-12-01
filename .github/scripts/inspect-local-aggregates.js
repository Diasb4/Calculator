// Local-only audit of an existing logical backup. Output is a fixed allowlist of
// aggregate counters/counts; no sessions, tokens, URLs or member IDs are printed.
const fs = require('node:fs');

function inspect(file) {
    let dump;
    try { dump = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new Error('Could not read the local backup; no contents were printed'); }
    if (!Array.isArray(dump.data)) throw new Error('Unsupported local backup format');
    const rows = new Map(dump.data.map(row => [row.key, row]));
    function count(key) {
        const value = rows.get(key)?.value;
        return (typeof value === 'number' || typeof value === 'string') && /^\d{1,16}$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
    }
    function size(key) {
        const row = rows.get(key);
        return row?.type === 'set' && Array.isArray(row.value) ? row.value.length : null;
    }
    const types = ['total', 'gpa', 'cumulative', 'attendance', 'target', 'tracker', 'tracker_lms_sync', 'convert', 'other'];
    return {
        source: 'local-backup',
        dumpedAt: typeof dump.dumpedAt === 'string' && /^\d{4}-\d\d-\d\dT[0-9:.Z+-]+$/.test(dump.dumpedAt) ? dump.dumpedAt : null,
        currentProductionData: false,
        totalCalcs: count('gm:calcs:total'),
        calcsByType: Object.fromEntries(types.map(type => [type, count(`gm:calcs:type:${type}`)])),
        calcsByPlatform: { web: count('gm:calcs:platform:web'), bot: count('gm:calcs:platform:bot') },
        subscriberCounts: { learn: size('gm:quiz_subscribers'), lms: size('gm:lms_subscribers') },
        productPseudonyms: size('gm:users:all'),
        registeredBotIds: size('gm:all_users'),
        unknownValuesAreNull: true
    };
}
if (require.main === module) {
    try { console.log(JSON.stringify(inspect(process.argv[2] || 'backup_kv.json'), null, 2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { inspect };
