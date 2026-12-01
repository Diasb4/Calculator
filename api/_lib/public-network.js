const dns = require('node:dns');
const { BlockList, isIP } = require('node:net');
const { Agent } = require('undici');

const blocked = new BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 4], ['240.0.0.0', 4]
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
    // Conservatively exclude IETF special-purpose assignments, transition and documentation ranges.
    ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
]) blocked.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address) {
    const family = isIP(address);
    if (family === 4) return !blocked.check(address, 'ipv4');
    // Mapped IPv4, NAT64, ULA, link-local, multicast and loopback are excluded.
    return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function makePublicLookup(resolve = dns.lookup) {
    return (hostname, options, callback) => {
        resolve(hostname, { all: true, verbatim: true }, (error, addresses) => {
            if (error) return callback(error);
            if (!Array.isArray(addresses) || !addresses.length || addresses.some(item => !isPublicAddress(item.address))) {
                const denied = new Error('Destination must resolve exclusively to public addresses');
                denied.code = 'SSRF_DESTINATION_BLOCKED';
                return callback(denied);
            }
            const requestedFamily = typeof options === 'number' ? options : options?.family;
            const eligible = requestedFamily ? addresses.filter(item => item.family === requestedFamily) : addresses;
            if (!eligible.length) return callback(Object.assign(new Error('No permitted address'), { code: 'ENOTFOUND' }));
            // Return the checked addresses directly to the socket: no second DNS lookup.
            if (options?.all) return callback(null, eligible);
            callback(null, eligible[0].address, eligible[0].family);
        });
    };
}

const publicDispatcher = new Agent({ connect: { lookup: makePublicLookup() } });
async function readTextLimited(response, maximum = 2 * 1024 * 1024) {
    if (!response.body?.getReader) {
        const text = await response.text();
        if (Buffer.byteLength(text) > maximum) throw Object.assign(new Error('Response too large'), { code: 'RESPONSE_TOO_LARGE' });
        return text;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maximum) {
                await reader.cancel().catch(() => {});
                throw Object.assign(new Error('Response too large'), { code: 'RESPONSE_TOO_LARGE' });
            }
            chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks).toString('utf8');
    } finally { reader.releaseLock(); }
}
module.exports = { isPublicAddress, makePublicLookup, publicDispatcher, readTextLimited };
