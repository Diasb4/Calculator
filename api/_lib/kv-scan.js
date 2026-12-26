// SCAN may return an empty page before the cursor reaches zero.
async function* scanKeyBatches(kv, { match = 'gm:*', count = 500, timeoutMs = 15000 } = {}) {
    let cursor = '0';
    do {
        const page = await kv.kvCommand(['SCAN', cursor, 'MATCH', match, 'COUNT', String(count)], timeoutMs);
        if (page == null) throw Object.assign(new Error('KV SCAN unavailable'), { code: 'SCAN_UNAVAILABLE' });
        const [next, keys] = Array.isArray(page) ? page : [page.cursor, page.keys];
        if (!/^\d+$/.test(String(next)) || !Array.isArray(keys) || keys.some(key => typeof key !== 'string')) {
            throw new Error('Invalid KV SCAN response');
        }
        cursor = String(next);
        yield keys;
    } while (cursor !== '0');
}

module.exports = { scanKeyBatches };
