const test = require('node:test');
const assert = require('node:assert/strict');
const grades = require('../api/bot/lms_grades.js');
const { fetchLms } = require('../api/bot/lms-network.js');

test('LMS spaces requests to the same host at least one second apart', async (t) => {
    const starts = [];
    t.mock.method(global, 'fetch', async () => {
        starts.push(performance.now());
        return new Response('ok');
    });
    await Promise.all([
        fetchLms('https://fixture.example/first', {}, 15000),
        fetchLms('https://fixture.example/second', {}, 15000)
    ]);
    assert.equal(starts.length, 2);
    assert.ok(starts[1] - starts[0] >= 990);
});

test('LMS grade requests honor Retry-After, pause the queue and resume after backoff', async t => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const statuses = [429, 403, 200];
    const fetch = t.mock.method(global, 'fetch', async () => {
        const status = statuses.shift();
        return new Response('', { status, headers: { 'Retry-After': '1200' } });
    });
    const sync = () => grades.fetchMoodleStudentGrades('fixture-session-123456');
    const [limited, queued] = await Promise.all([sync(), sync()]);
    assert.match(limited.error, /HTTP 429/);
    assert.match(queued.error, /приостановлены/);
    assert.equal(fetch.mock.callCount(), 1);

    t.mock.timers.setTime(start + 19 * 60000);
    assert.equal((await sync()).retryLater, true);
    assert.equal(fetch.mock.callCount(), 1);
    t.mock.timers.setTime(start + 20 * 60000);
    assert.match((await sync()).error, /HTTP 403/);
    t.mock.timers.setTime(start + 49 * 60000);
    assert.equal((await sync()).retryLater, true);
    assert.equal(fetch.mock.callCount(), 2);
    t.mock.timers.setTime(start + 50 * 60000);
    assert.match((await sync()).error, /Не найдены активные курсы/);
    assert.equal(fetch.mock.callCount(), 3);
});

test('LMS pauses after three consecutive network failures', async (t) => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const url = 'https://failure-fixture.example/grade/report/overview';
    let fetchCount = 0;
    t.mock.method(global, 'fetch', async () => {
        fetchCount++;
        throw new DOMException('Timeout', 'TimeoutError');
    });
    for (let i = 0; i < 3; i++) {
        t.mock.timers.setTime(start + i * 1000);
        await assert.rejects(fetchLms(url, {}, 15000), { name: 'TimeoutError' });
    }
    await assert.rejects(fetchLms(url, {}, 15000), { code: 'LMS_PAUSED' });
    assert.equal(fetchCount, 3);
});
