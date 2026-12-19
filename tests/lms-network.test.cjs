const test = require('node:test');
const assert = require('node:assert/strict');
const lms = require('../api/bot/lms.js');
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

test('LMS shares cached deadlines, pauses queued requests and resumes with increasing cooldowns', async (t) => {
    const start = new Date('2026-12-19T10:00:00Z').getTime();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const url = 'https://lms.astanait.edu.kz/calendar/export_execute.php?userid=1&authtoken=fixture';
    const otherUrl = 'https://lms.astanait.edu.kz/calendar/export_execute.php?userid=2&authtoken=fixture';
    const calendar = [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:deadline@fixture',
        'SUMMARY:Lab assignment',
        'DTSTART:20261219T110300Z',
        'DTEND:20261219T110300Z',
        'END:VEVENT',
        'END:VCALENDAR'
    ].join('\r\n');

    let status = 200;
    let fetchCount = 0;
    t.mock.method(global, 'fetch', async () => {
        fetchCount++;
        return new Response(status === 200 ? calendar : '', {
            status,
            headers: status === 429 ? { 'Retry-After': '1200' } : {}
        });
    });

    const [first, concurrent] = await Promise.all([
        lms.getUpcomingDeadlines(url),
        lms.getUpcomingDeadlines(url, true)
    ]);
    assert.equal(fetchCount, 1);
    assert.equal(first.academicEvents[0].diffMinutes, 63);
    assert.equal(concurrent.academicEvents[0].diffMinutes, 63);
    assert.notEqual(first.academicEvents[0], concurrent.academicEvents[0]);

    t.mock.timers.setTime(start + 8 * 60000);
    const cached = await lms.getUpcomingDeadlines(url);
    assert.equal(fetchCount, 1);
    assert.equal(cached.academicEvents[0].diffMinutes, 55);
    assert.equal(cached.academicEvents[0].isCriticalHour, true);

    t.mock.timers.setTime(start + 14 * 60000);
    const cachedBeforeExpiry = await lms.getUpcomingDeadlines(url);
    assert.equal(fetchCount, 1);
    assert.equal(cachedBeforeExpiry.academicEvents[0].diffMinutes, 49);

    t.mock.timers.setTime(start + 15 * 60000);
    status = 429;
    const [limited, queued] = await Promise.all([
        lms.getUpcomingDeadlines(url),
        lms.getUpcomingDeadlines(otherUrl, true)
    ]);
    assert.equal(fetchCount, 2);
    assert.equal(limited.isStale, true);
    assert.match(limited.staleReason, /HTTP 429/);
    assert.equal(queued.ok, false);
    assert.equal(queued.retryLater, true);
    assert.match(queued.error, /приостановлены/);

    const gradesResult = await grades.fetchMoodleStudentGrades('fixture-session-123456');
    assert.equal(gradesResult.ok, false);
    assert.match(gradesResult.error, /приостановлены/);
    assert.equal(fetchCount, 2);

    t.mock.timers.setTime(start + 34 * 60000);
    assert.equal((await lms.getUpcomingDeadlines(url, true)).isStale, true);
    assert.equal(fetchCount, 2);

    // Retry-After requires a 20-minute pause. A denied recovery attempt doubles the cooldown.
    t.mock.timers.setTime(start + 35 * 60000);
    status = 403;
    const denied = await lms.getUpcomingDeadlines(url, true);
    assert.equal(denied.isStale, true);
    assert.equal(denied.sessionExpired, undefined);
    assert.match(denied.staleReason, /HTTP 403/);
    assert.equal(fetchCount, 3);

    t.mock.timers.setTime(start + 64 * 60000);
    const expired = await lms.getUpcomingDeadlines(url, true);
    assert.equal(expired.isStale, true);
    assert.equal(expired.academicEvents.length, 0);
    assert.equal(expired.allEvents[0].isPast, true);
    assert.equal(fetchCount, 3);

    t.mock.timers.setTime(start + 65 * 60000);
    status = 200;
    const recovered = await lms.getUpcomingDeadlines(url, true);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.isStale, undefined);
    assert.equal(fetchCount, 4);
});

test('LMS adapts calendar refresh from 60 to 30 to 15 minutes before the next academic deadline', async (t) => {
    const due = new Date('2026-12-22T12:00:00Z').getTime();
    const start = due - 26 * 60 * 60000;
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const url = 'https://lms.astanait.edu.kz/calendar/export_execute.php?userid=3&authtoken=fixture';
    const calendar = [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:attendance@fixture',
        'SUMMARY:Attendance',
        'DTSTART:20261221T110000Z',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:assignment@fixture',
        'SUMMARY:Lab assignment',
        'DTSTART:20261222T120000Z',
        'END:VEVENT',
        'END:VCALENDAR'
    ].join('\r\n');
    let fetchCount = 0;
    t.mock.method(global, 'fetch', async () => {
        fetchCount++;
        return new Response(calendar);
    });

    const check = async (now, expectedFetchCount) => {
        t.mock.timers.setTime(now);
        const result = await lms.getUpcomingDeadlines(url);
        assert.equal(result.ok, true);
        assert.equal(fetchCount, expectedFetchCount);
        return result;
    };

    await check(start, 1);
    await check(start + 59 * 60000, 1);
    await check(start + 60 * 60000, 2);
    await check(due - 24 * 60 * 60000 - 60000, 2);
    await check(due - 24 * 60 * 60000, 3);
    await check(due - (24 * 60 - 29) * 60000, 3);
    await check(due - (24 * 60 - 30) * 60000, 4);

    await check(due - 140 * 60000, 5);
    await check(due - 121 * 60000, 5);
    await check(due - 120 * 60000, 6);
    await check(due - 106 * 60000, 6);
    await check(due - 105 * 60000, 7);

    await check(due - 60000, 8);
    const afterDeadline = await check(due + 15 * 60000, 8);
    assert.equal(afterDeadline.academicEvents.length, 0);
    await check(due + 59 * 60000, 9);
});

test('LMS pauses after three consecutive network failures', async (t) => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const url = 'https://failure-fixture.example/calendar';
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
