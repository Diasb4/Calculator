// Integration check for a fresh disposable localhost Redis. Never loads .env,
// flushes a database or connects to a remote host.
const assert = require('node:assert/strict');

async function main() {
    const url = new URL(process.argv[2] || '');
    assert.equal(url.protocol, 'redis:');
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(url.port && url.port !== '6379', 'Use the random port of a disposable container');
    assert.equal(url.username + url.password + url.search + url.hash, '');
    assert.equal(url.pathname, '/0');
    process.env.REDIS_URL = url.href;
    process.env.KV_ENVIRONMENT = 'development';
    process.env.NODE_ENV = 'development';
    delete process.env.VERCEL_ENV;
    delete process.env.ANALYTICS_BACKEND_URL;
    delete process.env.ANALYTICS_BACKEND_TOKEN;
    const engine = require('../../api/stats/engine.js');
    async function scan() {
        let cursor = '0';
        const keys = [];
        do {
            const result = await engine.kvCommand(['SCAN', cursor, 'COUNT', '1000']);
            assert.ok(Array.isArray(result));
            [cursor] = result;
            keys.push(...result[1]);
        } while (String(cursor) !== '0');
        return [...new Set(keys)].sort();
    }
    try {
        assert.equal(await engine.kvCommand(['PING']), 'PONG');
        assert.deepEqual(await scan(), ['__gm_environment'], 'Refusing to test Redis containing anything except its environment marker');
        assert.equal(await engine.kvCommand(['GET', '__gm_environment']), 'development');
        assert.equal((await engine.ingestWebEvent({ event_id: 'fixture_product_target_123456', anonId: 'w_fixture', type: 'calc', calcType: 'target' })).ok, true);
        const before = await engine.getStatsSummary();
        const beforeKeys = new Set(await scan());
        for (const event of [
            { event_id: 'fixture_fin_view_web_123456', finAction: 'support_view', platform: 'web' },
            { event_id: 'fixture_fin_view_bot_123456', finAction: 'support_view', platform: 'bot' },
            { event_id: 'fixture_fin_select_200_123456', finAction: 'tip_select', amount: 200, platform: 'web' },
            { event_id: 'fixture_fin_select_custom_123456', finAction: 'tip_select', amount: 321.25, platform: 'web' }
        ]) assert.equal((await engine.recordFinancialEvent(event)).ok, true);
        const repeated = await Promise.all(Array.from({ length: 12 }, () => engine.ingestWebEvent({
            type: 'fin', event_id: 'fixture_fin_click_repeat_123456', anonId: 'w_fixture', finAction: 'tip_click', amount: 500
        })));
        assert.equal(repeated.filter(result => result.ok && !result.duplicate).length, 1);
        assert.equal(repeated.filter(result => result.ok && result.duplicate).length, 11);
        const after = await engine.getStatsSummary();
        for (const key of ['dau', 'dauWeb', 'dauBot', 'wau', 'mau', 'totalUsers', 'totalCalcs', 'calcsToday', 'calcsByType', 'calcsByPlatform']) assert.deepEqual(after[key], before[key], key);
        assert.equal(after.finStats.views, 2);
        assert.equal(after.finStats.selects, 2);
        assert.equal(after.finStats.clicks, 1);
        assert.deepEqual(after.finStats.byPlatform, { web: 4, bot: 1 });
        assert.equal(after.finStats.amounts.selects.custom, 1);
        const newKeys = (await scan()).filter(key => !beforeKeys.has(key));
        assert.ok(newKeys.length > 0 && newKeys.every(key => key.startsWith('gm:fin:')));
        assert.equal(newKeys.some(key => key.includes('321.25')), false, 'Custom amounts must not create unbounded keys');
        const date = engine.getTodayDateStr();
        assert.ok((await engine.kvCommand(['TTL', `gm:fin:clicks:${date}`])) > 0);
        assert.equal(await engine.kvCommand(['TTL', 'gm:fin:clicks:total']), -1);
        const snapshot = await engine.saveDailySnapshot(date);
        assert.equal(snapshot.ok, true);
        assert.equal(snapshot.snapshot.finStats.today.clicks, 1);
        assert.equal(await engine.kvCommand(['TTL', `gm:snapshot:${date}`]), -1);
        assert.equal((await engine.getDailySnapshots())[0].finStats.today.views, 2);
        assert.equal(await engine.kvCommand(['GET', 'gm:calcs:type:target']), '1');
        await engine.kvCommand(['SET', 'gm:fin:clicks:total', 'corrupted-fixture']);
        const retryEvent = { event_id: 'fixture_fin_retry_after_fault_123456', finAction: 'tip_click', amount: 200, platform: 'web' };
        assert.equal((await engine.recordFinancialEvent(retryEvent)).ok, false);
        assert.equal((await engine.getFinancialSummary()).available, false, 'Corrupt counters must not be reported as zero');
        assert.equal(await engine.kvCommand(['EXISTS', 'gm:fin:evt:fixture_fin_retry_after_fault_123456']), 0, 'A rejected event must remain retryable');
        assert.equal(await engine.kvCommand(['GET', `gm:fin:clicks:${date}`]), '1', 'No partial daily increment');
        await engine.kvCommand(['SET', 'gm:fin:clicks:total', '1']);
        assert.equal((await engine.recordFinancialEvent(retryEvent)).ok, true);
        assert.equal((await engine.getFinancialSummary()).clicks, 2);
        assert.equal((await engine.getDailySnapshots())[0].finStats.today.clicks, 1, 'Saved snapshots must not change with later events');
        await engine.ingestWebEvent({ type: 'fin', anonId: 'w_fixture', event_id: 'fixture_fin_without_amount_123456', finAction: 'tip_click' });
        await engine.ingestWebEvent({ type: 'fin', anonId: 'w_fixture', event_id: 'fixture_fin_zero_amount_123456', finAction: 'tip_click', amount: 0 });
        const optional = await engine.getFinancialSummary();
        assert.equal(optional.amounts.clicks.unspecified, 2);
        assert.equal(optional.amounts.clicks['500'], 1, 'Missing amounts must not become the default suggestion');
        assert.equal(await engine.kvCommand(['GET', 'gm:calcs:total']), '1');
        console.log('Redis integration passed: concurrent Lua deduplication, gm:fin isolation, failure/retry without partial writes, bounded amount buckets, TTLs and permanent snapshots');
    } finally { await engine.closeKv(); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
