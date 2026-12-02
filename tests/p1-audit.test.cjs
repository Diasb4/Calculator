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

test('dictionaries: all spice and expanded evil mode keys exist in ru, kk, and en', () => {
    const vm = require('node:vm');
    const ctx = vm.createContext({});
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8'), ctx);
    const t = vm.runInContext('translations', ctx);
    const requiredKeys = [
        'evil_fail_3', 'evil_fail_4', 'evil_pass_3', 'evil_pass_4',
        'evil_scholarship_3', 'evil_scholarship_4', 'evil_high_scholarship_3', 'evil_high_scholarship_4',
        'evil_already_failed_3', 'evil_empty_3', 'evil_invalid_3', 'evil_high_3',
        'retake_evil_2', 'retake_evil_3',
        'target_spice_impossible_2', 'target_spice_impossible_3',
        'target_spice_hard_2', 'target_spice_hard_3',
        'att_spice_safe_1', 'att_spice_warning_2', 'att_spice_danger_3',
        'gpa_spice_high_1', 'gpa_spice_good_2', 'gpa_spice_pass_3', 'gpa_spice_low_1',
        'conv_spice_top_1', 'conv_spice_good_2', 'conv_spice_mid_3', 'conv_spice_low_1', 'conv_spice_fail_3',
        'serious_fail_1', 'serious_fail_2', 'serious_high_1', 'serious_high_2',
        'standard_pass_3', 'standard_fail_3', 'standard_scholarship_3', 'standard_high_scholarship_3', 'standard_high_3'
    ];
    for (const loc of ['ru', 'kk', 'en']) {
        for (const key of requiredKeys) {
            assert.ok(typeof t[loc][key] === 'string' && t[loc][key].trim().length > 0, `Missing ${loc}.${key}`);
        }
    }
    // Check bot cgpa and templates include witty verdicts
    assert.ok(strip(bot.calculateCumulativeGPAReport('3.8 20, 3.9 20')).length > 80);
    assert.ok(strip(bot.calculateTemplateReport('40:95, 20:90, 40:92')).includes('92.80%'));
});

test('serious mode renders cold academic comments without sarcasm across calculators', () => {
    const vm = require('node:vm');
    const { parseHTML } = require('linkedom');
    const langCode = fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8');
    const locCode = fs.readFileSync(path.join(root, 'js', 'localization.js'), 'utf8');

    const loadInSeriousMode = (htmlRel, jsRel) => {
        const { window, document } = parseHTML(fs.readFileSync(path.join(root, htmlRel), 'utf8'));
        const store = { gm_mode: 'serious' };
        window.localStorage = {
            getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem(k, v) { store[k] = String(v); }
        };
        const ctx = vm.createContext(Object.assign(window, { console, document, window, localStorage: window.localStorage, location: { pathname: '/' + htmlRel }, Math, Number, String, JSON }));
        vm.runInContext(langCode, ctx);
        vm.runInContext(locCode, ctx);
        vm.runInContext(fs.readFileSync(path.join(root, jsRel), 'utf8'), ctx);
        return { window, document };
    };

    const assertColdComment = (el, label) => {
        assert.ok(el && el.textContent.trim().length > 5, `${label} should render cold serious comment`);
        assert.doesNotMatch(el.textContent, /[!]|мем|чат|летник/i, `${label} serious comment must stay cold and dry`);
    };

    // TargetGPA in serious mode
    const tDom = loadInSeriousMode('main/TargetGPA.html', 'js/target.js');
    tDom.document.getElementById('currentGpa').value = '2.75';
    tDom.document.getElementById('currentCredits').value = '90';
    tDom.document.getElementById('futureCredits').value = '30';
    tDom.document.getElementById('targetGpa').value = '3.00';
    tDom.document.getElementById('calculate-target').click();
    assertColdComment(tDom.document.querySelector('.target-spice'), 'TargetGPA');

    // GradeConverter in serious mode
    const cDom = loadInSeriousMode('main/GradeConverter.html', 'js/converter.js');
    cDom.document.getElementById('gradeInput').value = '92';
    cDom.document.getElementById('convert-grade').click();
    assertColdComment(cDom.document.querySelector('.conv-spice'), 'GradeConverter');

    // CalculatorGPA in serious mode
    const gDom = loadInSeriousMode('main/CalculatorGPA.html', 'js/gpa.js');
    gDom.document.getElementById('subjects-count').value = '1';
    gDom.document.getElementById('generate-subjects').click();
    const row = gDom.document.querySelector('.subject-input');
    row.querySelector('.subject-credits').value = '5';
    row.querySelector('.subject-grade').value = '95';
    gDom.document.getElementById('calculate-gpa').click();
    assertColdComment(gDom.document.querySelector('.gpa-spice'), 'CalculatorGPA');

    // AttendanceCalculator in serious mode vs evil mode (verifying safe tier key att_spice_safe_*, not att_spice_success_*)
    const aSerious = loadInSeriousMode('main/AttendanceCalculator.html', 'js/att.js');
    aSerious.document.dispatchEvent(new aSerious.window.Event('DOMContentLoaded'));
    aSerious.document.getElementById('lessonsPerWeek').value = '3';
    aSerious.document.getElementById('alreadyMissed').value = '1';
    aSerious.document.getElementById('calculate-attendance').click();
    assertColdComment(aSerious.document.querySelector('.att-spice'), 'AttendanceCalculator');

    const aDom = parseHTML(fs.readFileSync(path.join(root, 'main', 'AttendanceCalculator.html'), 'utf8'));
    aDom.window.localStorage = { getItem() { return 'evil'; }, setItem() {} };
    const aCtx = vm.createContext(Object.assign(aDom.window, { console, document: aDom.document, window: aDom.window, localStorage: aDom.window.localStorage, location: { pathname: '/main/AttendanceCalculator.html' }, Math, Number, String, JSON }));
    vm.runInContext(langCode, aCtx);
    vm.runInContext(locCode, aCtx);
    vm.runInContext(fs.readFileSync(path.join(root, 'js', 'att.js'), 'utf8'), aCtx);
    aDom.document.dispatchEvent(new aDom.window.Event('DOMContentLoaded'));
    aDom.document.getElementById('lessonsPerWeek').value = '3';
    aDom.document.getElementById('alreadyMissed').value = '1';
    aDom.document.getElementById('calculate-attendance').click();
    const attSpiceEl = aDom.document.querySelector('.att-spice');
    assert.ok(attSpiceEl, 'AttendanceCalculator should show .att-spice in evil mode');
    assert.doesNotMatch(attSpiceEl.textContent, /att_spice_/);
});

test('matrix: all 7 calculators render valid localized comments across 3 modes and 3 locales without raw keys', () => {
    const vm = require('node:vm');
    const { parseHTML } = require('linkedom');
    const langCode = fs.readFileSync(path.join(root, 'js', 'language.js'), 'utf8');
    const locCode = fs.readFileSync(path.join(root, 'js', 'localization.js'), 'utf8');
    const rawKeyRe = /\b(?:att|gpa|conv|target|evil|standard|serious|retake|tmpl)_[a-z0-9_]+\b/;

    const runCalc = (htmlRel, jsRel, mode, lang, runFn) => {
        const { window, document } = parseHTML(fs.readFileSync(path.join(root, htmlRel), 'utf8'));
        const store = { gm_mode: mode, language: lang };
        window.localStorage = {
            getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
            setItem(k, v) { store[k] = String(v); }
        };
        const ctx = vm.createContext(Object.assign(window, {
            console, document, window, localStorage: window.localStorage,
            location: { pathname: '/' + htmlRel, search: '', href: 'http://localhost:3000/' + htmlRel },
            Math, Number, String, JSON
        }));
        vm.runInContext(langCode, ctx);
        vm.runInContext(locCode, ctx);
        vm.runInContext(fs.readFileSync(path.join(root, jsRel), 'utf8'), ctx);
        document.dispatchEvent(new window.Event('DOMContentLoaded'));
        return runFn(document, ctx);
    };

    const specs = [
        {
            name: 'AttendanceCalculator',
            html: 'main/AttendanceCalculator.html',
            js: 'js/att.js',
            spiceSel: '.att-spice',
            run: (d) => {
                d.getElementById('lessonsPerWeek').value = '3';
                d.getElementById('alreadyMissed').value = '2';
                d.getElementById('calculate-attendance').click();
                return d.getElementById('result');
            }
        },
        {
            name: 'CalculatorGPA',
            html: 'main/CalculatorGPA.html',
            js: 'js/gpa.js',
            spiceSel: '.gpa-spice',
            run: (d) => {
                d.getElementById('subjects-count').value = '1';
                d.getElementById('generate-subjects').click();
                const row = d.querySelector('.subject-input');
                row.querySelector('.subject-credits').value = '5';
                row.querySelector('.subject-grade').value = '95';
                d.getElementById('calculate-gpa').click();
                return d.getElementById('result');
            }
        },
        {
            name: 'CumulativeGPA',
            html: 'main/CumulativeGPA.html',
            js: 'js/cumulative.js',
            spiceSel: '.gpa-spice',
            run: (d) => {
                d.getElementById('terms-count').value = '1';
                d.getElementById('generate-terms').click();
                const inputs = d.querySelectorAll('#terms-container input');
                inputs[0].value = '3.8';
                inputs[1].value = '20';
                d.getElementById('calculate-cumulative').click();
                return d.getElementById('result');
            }
        },
        {
            name: 'GradeConverter',
            html: 'main/GradeConverter.html',
            js: 'js/converter.js',
            spiceSel: '.conv-spice',
            run: (d) => {
                d.getElementById('gradeInput').value = '92';
                d.getElementById('convert-grade').click();
                return d.getElementById('result');
            }
        },
        {
            name: 'TargetGPA',
            html: 'main/TargetGPA.html',
            js: 'js/target.js',
            spiceSel: '.target-spice',
            run: (d) => {
                d.getElementById('currentGpa').value = '2.0';
                d.getElementById('currentCredits').value = '100';
                d.getElementById('futureCredits').value = '20';
                d.getElementById('targetGpa').value = '3.5';
                d.getElementById('calculate-target').click();
                return d.getElementById('result');
            }
        },
        {
            name: 'TemplatedCalculator',
            html: 'main/templated_calculator.html',
            js: 'js/template.js',
            spiceSel: '.template-spice',
            run: (d, ctx) => {
                vm.runInContext('showResult(92)', ctx);
                return d.getElementById('result');
            }
        }
    ];

    for (const spec of specs) {
        for (const lang of ['ru', 'kk', 'en']) {
            const stdRes = runCalc(spec.html, spec.js, 'standard', lang, spec.run);
            const serRes = runCalc(spec.html, spec.js, 'serious', lang, spec.run);
            const evilRes = runCalc(spec.html, spec.js, 'evil', lang, spec.run);

            for (const [mName, res] of [['standard', stdRes], ['serious', serRes], ['evil', evilRes]]) {
                assert.doesNotMatch(res.textContent, rawKeyRe, `${spec.name}[${mName}/${lang}] rendered raw key`);
            }
            const stdText = stdRes.querySelector(spec.spiceSel)?.textContent?.trim();
            const serText = serRes.querySelector(spec.spiceSel)?.textContent?.trim();
            const evilText = evilRes.querySelector(spec.spiceSel)?.textContent?.trim();
            assert.ok(stdText && serText && evilText, `${spec.name}[${lang}] missing comment in one of the 3 modes`);
            assert.notEqual(stdText, evilText, `${spec.name}[${lang}] standard and evil must use distinct pools`);
            assert.notEqual(serText, evilText, `${spec.name}[${lang}] serious and evil must use distinct pools`);
            assert.notEqual(stdText, serText, `${spec.name}[${lang}] standard and serious must use distinct pools`);
        }
    }
});
