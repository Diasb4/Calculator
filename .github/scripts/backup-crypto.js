const crypto = require('node:crypto');
const fs = require('node:fs');
const MAGIC = Buffer.from('GMBAK1\0');
const MAX_BYTES = 128 * 1024 * 1024;

function keyFromEnvironment() {
    const raw = (process.env.BACKUP_ENC_KEY || '').trim();
    const key = Buffer.from(raw, 'base64');
    if (!raw || key.length !== 32 || key.toString('base64') !== raw) throw new Error('BACKUP_ENC_KEY must be 32 bytes in canonical base64');
    return key;
}
function encryptBackup(plain, key) {
    if (plain.length > MAX_BYTES || key.length !== 32) throw new Error('Invalid backup size or key');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(MAGIC);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}
function decryptBackup(blob, key) {
    if (blob.length < MAGIC.length + 28 || blob.length > MAX_BYTES + 35 || !blob.subarray(0, MAGIC.length).equals(MAGIC) || key.length !== 32) throw new Error('Invalid encrypted backup');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(MAGIC.length, MAGIC.length + 12));
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(blob.subarray(MAGIC.length + 12, MAGIC.length + 28));
    // No plaintext is returned or written until authentication succeeds.
    return Buffer.concat([decipher.update(blob.subarray(MAGIC.length + 28)), decipher.final()]);
}
if (require.main === module) {
    try {
        const [operation, input, output] = process.argv.slice(2);
        if (!['encrypt', 'decrypt'].includes(operation) || !input || !output || process.argv.length !== 5) throw new Error('Invalid arguments');
        if (fs.statSync(input).size > MAX_BYTES + 35) throw new Error('Backup too large');
        const result = operation === 'encrypt' ? encryptBackup(fs.readFileSync(input), keyFromEnvironment()) : decryptBackup(fs.readFileSync(input), keyFromEnvironment());
        fs.writeFileSync(output, result, { flag: 'wx', mode: 0o600 });
        console.log('Backup operation completed; an existing destination is never overwritten.');
    } catch {
        console.error('Backup operation failed: check key, file integrity, size and NEW output path. No plaintext or key was printed.');
        process.exitCode = 1;
    }
}
module.exports = { encryptBackup, decryptBackup };
