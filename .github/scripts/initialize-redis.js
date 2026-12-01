const { createClient } = require('redis');
const { safeErrorLabel } = require('../../api/_lib/util.js');

async function initialize() {
    const environment = process.env.KV_ENVIRONMENT;
    if (!['production', 'development', 'preview'].includes(environment) || !process.env.REDIS_URL) throw new Error('Configuration missing');
    const client = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } });
    client.on('error', () => {});
    try {
        await client.connect();
        const previous = await client.get('__gm_environment');
        if (previous !== null && previous !== environment) throw new Error('Environment mismatch');
        await client.set('__gm_environment', environment, { NX: true });
        if (await client.get('__gm_environment') !== environment) throw new Error('Environment mismatch');
        console.log('Redis environment identity verified. No application data was modified.');
    } finally { client.destroy(); }
}
if (require.main === module) initialize().catch(error => { console.error('Redis initialization failed:', safeErrorLabel(error)); process.exitCode = 1; });
module.exports = { initialize };
