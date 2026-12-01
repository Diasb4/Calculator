const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect } = require('../.github/scripts/inspect-local-aggregates.js');

function fixture(t, contents) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-aggregate-'));
    t.after(() => { assert.equal(path.dirname(dir), fs.realpathSync(os.tmpdir())); fs.rmSync(dir, { recursive: true, force: true }); });
    const file = path.join(dir, 'fixture.json');
    fs.writeFileSync(file, contents);
    return file;
}

test('local aggregate report excludes credentials/member IDs and preserves unknown as null', t => {
    const secret = 'fixture-session-value-that-must-not-be-reported';
    const file = fixture(t, JSON.stringify({ dumpedAt: '2026-10-06T18:17:40.805Z', data: [
        { key: 'gm:user:99887766:session', type: 'string', value: secret },
        { key: 'gm:calcs:total', type: 'string', value: '12' },
        { key: 'gm:lms_subscribers', type: 'set', value: ['99887766', '11223344'] }
    ] }));
    const result = inspect(file);
    assert.equal(result.totalCalcs, 12);
    assert.equal(result.calcsByType.target, null);
    assert.equal(result.subscriberCounts.lms, 2);
    for (const value of [secret, '99887766', '11223344', 'gm:user:']) assert.equal(JSON.stringify(result).includes(value), false);
    assert.equal(result.currentProductionData, false);
});

test('a malformed local backup reports no raw JSON or secret-bearing parse context', t => {
    const file = fixture(t, '{"session":"fixture-private-parse-context", broken');
    assert.throws(() => inspect(file), error => error.message === 'Could not read the local backup; no contents were printed');
});
