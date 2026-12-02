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

test('parity: bot templates calculator validates weights and computes weighted total', () => {
    const ok = strip(bot.calculateTemplateReport('Лабы 40:95, Квизы 20:80, Файнал 40:75'));
    assert.match(ok, /84\.00%/);
    assert.match(ok, /B/);
    assert.match(strip(bot.calculateTemplateReport('30:80, 30:80')), /100%/);
    assert.match(strip(bot.calculateTemplateReport('30:120, 70:80')), /от 0 до 100/);
});

test('parity: bot keyboard uses compact 2-row menu and help text surfaces Tracker and Templates', () => {
    const kb = JSON.stringify(bot.getMainKeyboard('12345'));
    assert.match(kb, /Итоговая оценка/);
    assert.match(kb, /Калькулятор GPA/);
    assert.match(kb, /Калькуляторы/);
    assert.match(kb, /Прочее/);
    const help = bot.getFoolproofHelpText();
    assert.match(help, /\/tracker/);
    assert.match(help, /\/templates/);
});

test('parity: website GradeConverter.html and js/converter.js convert % and letters', () => {
    const vm = require('node:vm');
    const { parseHTML } = require('linkedom');
    const html = fs.readFileSync(path.join(root, 'main', 'GradeConverter.html'), 'utf8');
    const { window, document } = parseHTML(html);
    window.localStorage = { getItem() { return null; }, setItem() {} };
    const ctx = vm.createContext(Object.assign(window, { console, document, window, location: { pathname: '/main/CalculatorGPA.html' }, Math, Number, String, JSON }));
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8'), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'localization.js'), 'utf8'), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'converter.js'), 'utf8'), ctx);

    const p87 = window.convertGradeValue('87');
    assert.equal(p87.letter, 'B+');
    assert.equal(p87.gpa, 3.33);
    assert.equal(p87.ects, 'C');

    const lA = window.convertGradeValue('a-');
    assert.equal(lA.letter, 'A-');
    assert.equal(lA.gpa, 3.67);

    assert.equal(window.convertGradeValue('150'), null);
});

test('parity: website CalculatorGPA.html accepts both letter grades and percentages', () => {
    const vm = require('node:vm');
    const { parseHTML } = require('linkedom');
    const html = fs.readFileSync(path.join(root, 'main', 'CalculatorGPA.html'), 'utf8');
    const { window, document } = parseHTML(html);
    window.localStorage = { getItem() { return null; }, setItem() {} };
    const ctx = vm.createContext(Object.assign(window, { console, document, window, location: { pathname: '/main/CalculatorGPA.html' }, Math, Number, String, JSON }));
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8'), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'localization.js'), 'utf8'), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'gpa.js'), 'utf8'), ctx);

    document.getElementById('subjects-count').value = '2';
    document.getElementById('generate-subjects').click();
    const rows = document.querySelectorAll('.subject-input');
    rows[0].querySelector('.subject-credits').value = '5';
    rows[0].querySelector('.subject-grade').value = 'A';
    rows[1].querySelector('.subject-credits').value = '5';
    rows[1].querySelector('.subject-grade').value = '80';
    document.getElementById('calculate-gpa').click();

    const resultText = document.getElementById('result').textContent;
    assert.match(resultText, /3\.50/);
});

test('target GPA: reverse cumulative GPA formula, reachability, and forecast table', () => {
    const vm = require('node:vm');
    const { parseHTML } = require('linkedom');
    const html = fs.readFileSync(path.join(root, 'main', 'TargetGPA.html'), 'utf8');
    const { window, document } = parseHTML(html);
    window.localStorage = { getItem() { return null; }, setItem() {} };
    const tracked = [];
    window.trackCalculation = (t) => tracked.push(t);
    const ctx = vm.createContext(Object.assign(window, { console, document, window, location: { pathname: '/main/TargetGPA.html' }, Math, Number, String, JSON }));
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8'), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'localization.js'), 'utf8'), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'target.js'), 'utf8'), ctx);

    // Achievable: current 2.75 (90 cr), remaining 30 cr, target 3.00 -> required 3.75 (A− / A)
    const ok = window.computeTargetGPA(2.75, 90, 30, 3.00);
    assert.equal(ok.status, 'achievable');
    assert.equal(Number(ok.requiredGpa.toFixed(2)), 3.75);
    assert.equal(ok.nearestLetter, 'A− / A');
    assert.equal(ok.forecast.length, 8);
    assert.ok(ok.forecast.some(r => r.isTargetRow && Math.abs(r.futureGpa - 3.75) < 0.001 && Math.abs(r.finalGpa - 3.0) < 0.001));

    // Impossible: current 2.00 (100 cr), remaining 20 cr, target 3.50 -> > 4.00
    const imp = window.computeTargetGPA(2.00, 100, 20, 3.50);
    assert.equal(imp.status, 'impossible');
    assert.ok(imp.requiredGpa > 4.0);
    assert.equal(Number(imp.maxPossibleGpa.toFixed(3)), 2.333);

    // Already reached: current 3.80 (100 cr), remaining 20 cr, target 3.00 -> <= 0
    const reached = window.computeTargetGPA(3.80, 100, 20, 3.00);
    assert.equal(reached.status, 'already_reached');

    // UI submission tracks 'target'
    document.getElementById('currentGpa').value = '2.75';
    document.getElementById('currentCredits').value = '90';
    document.getElementById('futureCredits').value = '30';
    document.getElementById('targetGpa').value = '3.00';
    document.getElementById('calculate-target').click();
    assert.match(document.getElementById('result').textContent, /3\.75/);
    assert.deepEqual(tracked, ['target']);
});
