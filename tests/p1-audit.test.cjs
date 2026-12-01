// tests/p1-audit.test.cjs
// Regression tests for P1 audit fixes: tracker parsing, attendance bounds, translations, docs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bot = require('../api/bot/index.js');

const strip = (html) => String(html).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
const root = path.join(__dirname, '..');

test('tracker: a single digit before two scores is part of the subject name', () => {
    const report = strip(bot.calculateTrackerReport('Calculus 2 80 85\nPhysics 3 75 70'));
    assert.match(report, /Calculus 2: РТ 82\.5/);
    assert.match(report, /Physics 3: РТ 72\.5/);
});

test('tracker: three trailing numbers are still RegMid, RegEnd and Final', () => {
    const report = strip(bot.calculateTrackerReport('Math 80 85 90'));
    assert.match(report, /Math: Итог: 85\.5 \(Файнал: 90\)/);
});

test('tracker: out-of-range scores are rejected, not clamped', () => {
    assert.match(strip(bot.calculateTrackerReport('Math -5 80')), /от 0 до 100/);
    assert.match(strip(bot.calculateTrackerReport('Math 101 80')), /от 0 до 100/);
});

test('attendance: bot rejects NaN, fractions and >200 missed lessons', () => {
    for (const [lessons, missed] of [['abc', 0], [3.5, 0], [21, 0], [3, 'abc'], [3, 201], [3, -1]]) {
        assert.match(strip(bot.calculateAttendanceReport(lessons, missed)), /Ошибка/, `${lessons}/${missed}`);
    }
    assert.match(strip(bot.calculateAttendanceReport(3, 2)), /Расчёт посещаемости/);
});

test('grade scale: 50-59 is ECTS E, below 50 is F', () => {
    assert.equal(bot.percentageToGradeInfo(50).ects, 'E');
    assert.equal(bot.percentageToGradeInfo(59).ects, 'E');
    assert.equal(bot.percentageToGradeInfo(49).ects, 'F');
});

test('translations: share link text never claims a 24h expiry in any language', () => {
    const source = fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8');
    for (const match of source.matchAll(/"share_info":\s*"([^"]*)"/g)) {
        assert.doesNotMatch(match[1], /24/, match[1]);
    }
});

test('translations: every language defines regterm_invalid', () => {
    const source = fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8');
    assert.equal([...source.matchAll(/"regterm_invalid":/g)].length, 3);
});

test('docs: README reflects Node 22 and the real subscriber limits', () => {
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    assert.match(readme, /node-%3E%3D22/);
    assert.doesNotMatch(readme, /api\/stats\/index\.js/);
    const botReadme = fs.readFileSync(path.join(root, 'api', 'bot', 'README.md'), 'utf8');
    assert.match(botReadme, /70/);
    assert.match(botReadme, /200/);
    assert.doesNotMatch(botReadme, /MAX_SUBSCRIBERS_LIMIT\s*=\s*60/);
});
