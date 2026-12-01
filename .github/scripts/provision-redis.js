// Generates separate credentials for one environment. Never prints passwords.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function provisionRedis(directory, environment, { host = environment === 'development' ? '127.0.0.1' : 'redis', port = environment === 'development' ? 6381 : 6379 } = {}) {
    if (!['production', 'development', 'preview'].includes(environment)) throw new Error('Invalid environment');
    const output = path.resolve(directory);
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    fs.mkdirSync(output, { mode: 0o700 }); // Refuses to overwrite existing credentials.
    const aclFile = path.join(output, 'users.acl');
    const common = '+ping +hello +client|setname +client|setinfo';
    const reads = '+get +mget +exists +type +ttl +pttl +smembers +scard +sismember +sunion +hget +hgetall +hlen +lrange +llen +zrange +zrevrange +zcard +zscore';
    const writes = '+set +mset +del +unlink +expire +pexpire +persist +incr +incrby +sadd +srem +sunionstore +hset +hincrby +rpush +lpush +zadd +zincrby +eval +evalsha +script|load';
    const permissions = {
        application: `~gm:* %R~__gm_environment ${common} ${reads} ${writes}`,
        backup: `~gm:* %R~__gm_environment ${common} ${reads} +scan`,
        restore: `~gm:* %R~__gm_environment ${common} ${reads} ${writes} +scan`,
        maintenance: `~__gm_environment ${common} +get +set +info +bgsave +lastsave`
    };
    const roles = {};
    const lines = ['user default reset on nopass -@all +ping'];
    for (const [role, rules] of Object.entries(permissions)) {
        const username = `${role}_${environment}`;
        const password = crypto.randomBytes(32).toString('base64url');
        const hash = crypto.createHash('sha256').update(password).digest('hex');
        lines.push(`user ${username} reset on #${hash} -@all ${rules}`);
        const url = `redis://${username}:${password}@${host}:${port}/0`;
        roles[role] = { username, password, url };
        fs.writeFileSync(path.join(output, `${role}.env`),
            `KV_ENVIRONMENT=${environment}\nREDIS_URL=${url}\nREDIS_ACL_FILE=${aclFile.split(path.sep).join('/')}\n`,
            { flag: 'wx', mode: 0o600 });
    }
    // Only SHA-256 password hashes, readable by Redis's non-root container user.
    fs.writeFileSync(aclFile, lines.join('\n') + '\n', { flag: 'wx', mode: 0o644 });
    return { directory: output, aclFile, roles };
}

if (require.main === module) {
    try {
        if (process.argv.length !== 4) throw new Error('Arguments required');
        provisionRedis(process.argv[3], process.argv[2]);
        console.log('Created separate application/backup/restore/maintenance environment files and hashed ACL. Credential values were not printed.');
    } catch {
        console.error('Redis provisioning failed. Usage: node provision-redis.js production|development|preview <NEW directory>');
        process.exitCode = 1;
    }
}
module.exports = { provisionRedis };
