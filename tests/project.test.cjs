const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { authorizedWebhook } = require('./helpers/http-fixtures.cjs');
const { parseHTML } = require('linkedom');

const root = path.resolve(__dirname, '..');
const pages = ['index.html', ...fs.readdirSync(path.join(root, 'main')).filter(f => f.endsWith('.html')).map(f => `main/${f}`)];

function loadPage(page, { language = 'ru', savedLanguage = language, storageBlocked = false, saved = {}, search = '' } = {}) {
    const { document, window: dom } = parseHTML(fs.readFileSync(path.join(root, page), 'utf8'));
    // Linkedom lacks the browser's writable HTMLSelectElement.value property.
    for (const select of document.querySelectorAll('select')) {
        Object.defineProperty(select, 'value', {
            get() { return Array.from(this.options).find(option => option.hasAttribute('selected'))?.value ?? this.options[0]?.value ?? ''; },
            set(value) { for (const option of this.options) option.toggleAttribute('selected', option.value === value); }
        });
    }
    const preferences = new Map(Object.entries({ language: savedLanguage, ...saved }));
    const localStorage = {
        getItem(key) { if (storageBlocked) throw new Error('Storage blocked'); return preferences.get(key) ?? null; },
        setItem(key, value) { if (storageBlocked) throw new Error('Storage blocked'); preferences.set(key, value); }
    };
    const window = { document, location: new URL(`https://example.test/${page}${search}`), addEventListener() {}, isSecureContext: true };
    const context = vm.createContext({
        window, document, localStorage, navigator: { language }, console,
        URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, AbortController,
        setTimeout() { return 1; }, clearTimeout() {},
        fetch() { throw new Error('Unexpected external request'); }
    });
    // Only local scripts execute; analytics and all network access stay disabled.
    for (const script of document.querySelectorAll('script[src]')) {
        if (/^https?:/.test(script.src)) continue;
        const filename = path.resolve(root, path.dirname(page), script.src);
        vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    }
    document.dispatchEvent(new dom.Event('DOMContentLoaded'));
    return { document, preferences, context, run: code => vm.runInContext(code, context), event: type => new dom.Event(type) };
}

function setValues(app, values) {
    for (const [id, value] of Object.entries(values)) app.document.getElementById(id).value = String(value);
}

for (const page of pages) {
    for (const language of ['ru', 'kk', 'en']) {
        test(`${page}: ${language} initialization, language change and theme`, () => {
            const app = loadPage(page, { language });
            const { document, run } = app;
            assert.equal(document.documentElement.lang, language);
            const keys = run('Object.keys(translations.ru).sort().join(",")');
            for (const locale of ['kk', 'en']) assert.equal(run(`Object.keys(translations.${locale}).sort().join(",")`), keys);
            for (const node of document.querySelectorAll('[data-translate]')) {
                assert.equal(run(`Object.hasOwn(translations.${language}, ${JSON.stringify(node.dataset.translate)})`), true, node.dataset.translate);
            }
            const valuesBefore = Array.from(document.querySelectorAll('input[type=number]')).map(node => node.value);
            const languageSelect = document.getElementById('language-toggle');
            languageSelect.value = 'kk';
            languageSelect.dispatchEvent(app.event('change'));
            assert.equal(document.documentElement.lang, 'kk');
            assert.equal(app.preferences.get('language'), 'kk');
            assert.equal(document.getElementById('language-toggle').value, 'kk');
            assert.deepEqual(Array.from(document.querySelectorAll('input[type=number]')).map(node => node.value), valuesBefore);
            const theme = document.getElementById('theme-toggle');
            theme.click();
            assert.equal(document.body.classList.contains('dark-mode'), true);
            assert.equal(theme.textContent, 'Тақырып: күңгірт');
            assert.equal(theme.getAttribute('aria-pressed'), 'true');
            run('switchLanguage("en")');
            assert.equal(theme.textContent, 'Theme: dark');
            assert.equal(theme.getAttribute('aria-pressed'), 'true');
            theme.click();
            assert.equal(document.body.classList.contains('dark-mode'), false);
            assert.equal(theme.textContent, 'Theme: light');
            assert.equal(theme.getAttribute('aria-pressed'), 'false');
        });
    }
}

test('locale fallback, persistence and denied storage do not break initialization', () => {
    assert.equal(loadPage('index.html', { language: 'en-US', savedLanguage: 'kk' }).document.documentElement.lang, 'kk');
    for (const page of pages) {
        const app = loadPage(page, { language: 'kk-KZ', savedLanguage: 'broken', saved: { gradeMaster_shareLinks: '{bad json' } });
        assert.equal(app.document.documentElement.lang, 'kk');
        app.run('switchLanguage("unknown")');
        assert.equal(app.document.documentElement.lang, 'kk');
        const blocked = loadPage(page, { language: 'en-US', storageBlocked: true });
        assert.equal(blocked.document.documentElement.lang, 'en');
        blocked.run('switchLanguage("kk")');
        assert.equal(blocked.document.documentElement.lang, 'kk');
    }
});

test('translation placeholders match across all languages', () => {
    const app = loadPage('index.html');
    const dictionaries = app.run('translations');
    const placeholders = value => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    for (const key of Object.keys(dictionaries.ru)) {
        for (const language of ['kk', 'en']) assert.deepEqual(placeholders(dictionaries[language][key]), placeholders(dictionaries.ru[key]), `${language}.${key}`);
    }
});

test('final grade: zero is a real exam score, empty is a forecast, invalid scores rejected', () => {
    const app = loadPage('main/TotalCalculator.html', { language: 'kk' });
    setValues(app, { regmid: 80, regend: 80, regterm: '', final: 0 });
    app.run('calculate()');
    const result = app.document.getElementById('result');
    assert.match(result.className, /danger/);
    assert.match(result.textContent, /48\.00/);
    for (const value of [-1, 101]) {
        setValues(app, { final: value }); app.run('calculate()');
        assert.ok(result.querySelector('[data-translate="error_invalid"]'));
    }
    setValues(app, { regend: 88, final: '' }); app.run('calculate()');
    assert.ok(result.querySelector('[data-translate="for_pass"]'));
    assert.deepEqual([...result.querySelectorAll('.prediction-score')].map(score => score.textContent.trim()), [
        '50 / 100', '50 / 100', '99 / 100'
    ]);
    setValues(app, { regend: 80, final: 80 }); app.run('calculate()');
    assert.match(result.textContent, /80\.00/);
    assert.ok(result.querySelector('[data-translate="scholarship_title"]'));
    // Language changes keep the displayed calculation even after editing inputs.
    setValues(app, { final: 10 }); app.run('switchLanguage("en")');
    assert.match(result.textContent, /80\.00/);
    assert.match(result.textContent, /Regular scholarship/);
    assert.match(result.textContent, /This calculation covers one course/);
});

test('tracker holds the overall forecast until all listed courses have valid grades', () => {
    const app = loadPage('main/ScholarshipTracker.html', { language: 'en' });
    const { document } = app;
    const update = (field, value) => {
        field.value = value;
        field.dispatchEvent(app.event('input'));
    };
    assert.equal(document.getElementById('gauge70Value').textContent, '—');
    assert.match(document.getElementById('trackerCoverage').textContent, /0 of 6/);
    const courses = [...document.querySelectorAll('.subject-card')];
    update(courses[0].querySelector('.input-regmid'), '80');
    update(courses[0].querySelector('.input-regend'), '88');
    assert.match(document.getElementById('trackerCoverage').textContent, /1 of 6/);
    assert.equal(document.getElementById('gauge70Value').textContent, '—');

    for (const course of courses.slice(1)) {
        update(course.querySelector('.input-regmid'), '80');
        update(course.querySelector('.input-regend'), '88');
    }
    assert.match(document.getElementById('trackerCoverage').textContent, /6 of 6/);
    assert.equal(document.getElementById('gauge70Value').textContent, '89%');
    assert.equal(document.getElementById('gauge90Value').textContent, '<1%');
    update(courses[5].querySelector('.input-regend'), '');
    assert.match(document.getElementById('trackerCoverage').textContent, /5 of 6/);
    assert.equal(document.getElementById('gauge70Value').textContent, '—');
});

test('tracker compact view keeps entered grades and persists on the device', () => {
    const app = loadPage('main/ScholarshipTracker.html', { language: 'en', saved: { trackerCompact: 'true' } });
    const toggle = app.document.getElementById('trackerCompact');
    const list = app.document.getElementById('subjectsList');
    const field = list.querySelector('.input-regmid');
    field.value = '80';
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.ok(list.classList.contains('is-compact'));
    toggle.click();
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(list.classList.contains('is-compact'), false);
    assert.equal(field.value, '80');
    assert.equal(app.preferences.get('trackerCompact'), 'false');
});

test('GPA: weighted credits, escaped names, dynamic translation and fractional count rejection', () => {
    const app = loadPage('main/CalculatorGPA.html');
    setValues(app, { 'subjects-count': 2 }); app.document.getElementById('generate-subjects').click();
    const rows = app.document.querySelectorAll('.subject-input');
    rows[0].querySelector('.subject-name').value = '<img src=x onerror=alert(1)>';
    rows[0].querySelector('.subject-grade').value = '95'; rows[0].querySelector('.subject-credits').value = '3';
    rows[1].querySelector('.subject-grade').value = '80'; rows[1].querySelector('.subject-credits').value = '6';
    app.document.getElementById('calculate-gpa').click();
    const result = app.document.getElementById('result');
    assert.equal(result.querySelector('.gpa-value').textContent, '3.33');
    assert.equal(result.querySelector('img'), null);
    assert.match(result.textContent, /<img src=x onerror=alert\(1\)>/);
    app.run('switchLanguage("kk")');
    assert.match(result.textContent, /Пән/);
    assert.match(rows[0].querySelector('.subject-name').placeholder, /Пән атауы/);
    assert.equal(rows[0].querySelector('.subject-name').value, '<img src=x onerror=alert(1)>');
    setValues(app, { 'subjects-count': 1.5 }); app.document.getElementById('generate-subjects').click();
    assert.match(result.className, /error/);
    assert.equal(app.document.querySelectorAll('.subject-input').length, 2);
});

test('cumulative GPA is weighted and all result labels change language', () => {
    const app = loadPage('main/CumulativeGPA.html');
    setValues(app, { 'terms-count': 2 }); app.document.getElementById('generate-terms').click();
    const rows = app.document.querySelectorAll('.subject-input');
    rows[0].querySelector('.term-gpa').value = '4'; rows[0].querySelector('.term-credits').value = '10';
    rows[1].querySelector('.term-gpa').value = '2'; rows[1].querySelector('.term-credits').value = '30';
    app.document.getElementById('calculate-cumulative').click();
    const result = app.document.getElementById('result');
    assert.equal(result.querySelector('.gpa-value').textContent, '2.50');
    app.run('switchLanguage("kk")');
    assert.match(app.document.title, /Орташа GPA/);
    assert.match(result.textContent, /Кредиттер/);
    rows[0].querySelector('.term-gpa').value = '4.1';
    app.document.getElementById('calculate-cumulative').click();
    assert.match(result.className, /error/);
});

test('attendance uses 10 weeks and 30%, rejects fractions and values over 20', () => {
    const app = loadPage('main/AttendanceCalculator.html');
    const result = app.document.getElementById('result');
    setValues(app, { lessonsPerWeek: 3 }); app.run('calculateAttendance()');
    assert.match(result.textContent, /9/);
    app.run('switchLanguage("kk")');
    assert.match(result.textContent, /Босатуға болатын сабақ саны: 9/);
    for (const count of [0, 21, 50, 1.5]) {
        setValues(app, { lessonsPerWeek: count }); app.run('calculateAttendance()');
        assert.match(result.className, /danger/);
    }
});

test('template: names and values survive language changes; preset round trips Unicode without grades', () => {
    const app = loadPage('main/templated_calculator.html');
    const name = app.document.querySelector('.component-name');
    name.value = 'Қазақ тілі <бақылау>';
    app.run('switchLanguage("kk"); addComponent("assignmentsList")');
    assert.equal(name.value, 'Қазақ тілі <бақылау>');
    for (const input of app.document.querySelectorAll('.component-grade')) input.value = '80';
    app.document.getElementById('calculate-all-btn').click();
    assert.match(app.document.getElementById('result').textContent, /80\.00/);
    assert.equal(app.document.querySelectorAll('.component-item').length, 6);
    const encoded = app.run('encodePresetData(collectPresetData())');
    const restored = loadPage('main/templated_calculator.html', { language: 'kk', search: `?p=${encoded}` });
    assert.equal(restored.document.querySelector('.component-name').value, 'Қазақ тілі <бақылау>');
    assert.ok(Array.from(restored.document.querySelectorAll('.component-grade')).every(input => input.value === ''));
    assert.match(restored.document.getElementById('presetStatus').textContent, /жүктелді/);
});

test('feedback: formatting escapes HTML and statuses remain visible after repeated submissions', () => {
    const app = loadPage('main/Feedback.html');
    const output = app.run('formatMessage("<admin>", "bug", "<a href=x>test</a>", "a&b")');
    assert.match(output, /&lt;admin&gt;/);
    assert.match(output, /&lt;a href=x&gt;/);
    assert.match(output, /a&amp;b/);
    app.run('showStatus("feedback_success", "success")');
    const status = app.document.getElementById('statusMessage');
    status.style.display = 'none';
    app.run('switchLanguage("kk"); showStatus("feedback_error", "error")');
    assert.notEqual(status.style.display, 'none');
    assert.match(status.textContent, /Хабарламаны жіберу қатесі/);
});

test('feedback keeps sending and completion labels translated when language changes mid-request', async () => {
    const app = loadPage('main/Feedback.html');
    let finish;
    app.context.fetch = () => new Promise(resolve => { finish = resolve; });
    const form = app.document.getElementById('feedbackForm');
    form.reset = () => { app.document.getElementById('message').value = ''; };
    app.document.getElementById('message').value = 'Local test only';
    form.dispatchEvent(app.event('submit'));
    app.run('switchLanguage("kk")');
    const button = app.document.getElementById('submitBtn');
    assert.equal(button.disabled, true);
    assert.match(button.textContent, /Жіберілуде/);
    finish({ ok: true, json: async () => ({ success: true }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(button.disabled, false);
    assert.match(button.textContent, /Хабарлама жіберу/);
    assert.match(app.document.getElementById('statusMessage').textContent, /Пікіріңізге рақмет/);
});

test('feedback uses the current deployment and prevents duplicate submissions', async () => {
    const app = loadPage('main/Feedback.html');
    const requests = [];
    let finish;
    app.context.fetch = (url, options) => {
        requests.push({ url, options });
        return new Promise(resolve => { finish = resolve; });
    };
    const form = app.document.getElementById('feedbackForm');
    let resets = 0;
    form.reset = () => { resets++; };
    setValues(app, { userName: '<admin>', message: 'A < B & "C"', contact: 'a&b' });
    form.dispatchEvent(app.event('submit'));
    form.dispatchEvent(app.event('submit'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/telegram');
    assert.equal(requests[0].options.method, 'POST');
    assert.match(JSON.parse(requests[0].options.body).message, /A &lt; B &amp; &quot;C&quot;/);
    finish({ ok: true, json: async () => ({ success: true }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resets, 1);
    assert.equal(app.document.getElementById('statusMessage').dataset.translate, 'feedback_success');
});

test('feedback rejects blank or oversized fields before contacting the server', () => {
    for (const values of [{ message: '   ' }, { message: 'x'.repeat(3001) },
        { message: 'test', userName: 'x'.repeat(101) }, { message: 'test', contact: 'x'.repeat(201) }]) {
        const app = loadPage('main/Feedback.html');
        setValues(app, values);
        app.document.getElementById('feedbackForm').dispatchEvent(app.event('submit'));
        assert.equal(app.document.getElementById('statusMessage').dataset.translate,
            values.message.trim() ? 'feedback_too_long' : 'feedback_required');
        assert.equal(app.document.getElementById('submitBtn').disabled, false);
    }
});

test('feedback errors retain the draft, restore the button and translate with the page', async () => {
    const cases = [
        [503, { code: 'FEEDBACK_UNAVAILABLE' }, 'feedback_unavailable'],
        [400, { code: 'MESSAGE_TOO_LONG' }, 'feedback_too_long'],
        [400, { code: 'INVALID_MESSAGE' }, 'feedback_invalid'],
        [429, { code: 'RATE_LIMITED' }, 'feedback_rate_limited'],
        [504, { code: 'UPSTREAM_TIMEOUT' }, 'feedback_timeout'],
        [500, { error: 'Legacy server error' }, 'feedback_unavailable'],
        [404, null, 'feedback_unavailable'],
        [405, null, 'feedback_unavailable'],
        [502, null, 'feedback_unavailable'],
        [200, { success: false }, 'feedback_error'],
        [200, { success: 'true' }, 'feedback_error'],
        [200, null, 'feedback_error'],
        [0, null, 'feedback_network_error']
    ];
    for (const [statusCode, data, expectedKey] of cases) {
        const app = loadPage('main/Feedback.html');
        app.context.fetch = async () => {
            if (!statusCode) throw new TypeError('Failed to fetch');
            return { status: statusCode, ok: statusCode === 200, json: async () => {
                if (!data) throw new SyntaxError('HTML instead of JSON');
                return data;
            } };
        };
        const values = { message: 'Keep this draft', userName: 'Name', contact: 'Contact', feedbackType: 'bug' };
        setValues(app, values);
        app.run('showStatus("feedback_success", "success")');
        app.document.getElementById('feedbackForm').dispatchEvent(app.event('submit'));
        assert.equal(app.document.getElementById('statusMessage').style.display, 'none');
        await new Promise(resolve => setImmediate(resolve));
        const status = app.document.getElementById('statusMessage');
        assert.equal(status.dataset.translate, expectedKey, `${statusCode}: ${JSON.stringify(data)}`);
        assert.notEqual(status.style.display, 'none');
        assert.equal(app.document.getElementById('submitBtn').disabled, false);
        for (const [key, value] of Object.entries(values)) assert.equal(app.document.getElementById(key).value, value);
        app.run('switchLanguage("en")');
        assert.equal(status.textContent, app.run(`getTranslation("${expectedKey}")`));
    }
});

test('feedback timeout aborts the request, keeps the draft and permits a later retry', async () => {
    const app = loadPage('main/Feedback.html');
    let expire;
    let signal;
    app.context.setTimeout = callback => { expire = callback; return 42; };
    const cleared = [];
    app.context.clearTimeout = id => cleared.push(id);
    app.context.fetch = (url, options) => new Promise((resolve, reject) => {
        signal = options.signal;
        signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
    });
    setValues(app, { message: 'Keep this draft' });
    const form = app.document.getElementById('feedbackForm');
    form.dispatchEvent(app.event('submit'));
    expire();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, true);
    assert.ok(cleared.includes(42));
    assert.equal(app.document.getElementById('statusMessage').dataset.translate, 'feedback_timeout');
    assert.equal(app.document.getElementById('message').value, 'Keep this draft');
    assert.equal(app.document.getElementById('submitBtn').disabled, false);
    app.context.fetch = async () => ({ ok: true, json: async () => ({ success: true }) });
    form.reset = () => { app.document.getElementById('message').value = ''; };
    form.dispatchEvent(app.event('submit'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.document.getElementById('statusMessage').dataset.translate, 'feedback_success');
    assert.equal(app.document.getElementById('message').value, '');
});

test('every local script and stylesheet referenced by a page exists', () => {
    for (const page of pages) {
        const { document } = parseHTML(fs.readFileSync(path.join(root, page), 'utf8'));
        for (const node of document.querySelectorAll('script[src], link[rel=stylesheet]')) {
            const source = node.getAttribute('src') || node.getAttribute('href');
            if (/^https?:/.test(source)) continue;
            assert.ok(fs.existsSync(path.resolve(root, path.dirname(page), source)), `${page}: ${source}`);
        }
    }
});

test('PWA assets exist and manifest is valid JSON', () => {
    const manifestPath = path.join(root, 'manifest.json');
    const swPath = path.join(root, 'sw.js');
    const icon192 = path.join(root, 'icons/icon-192.svg');
    const icon512 = path.join(root, 'icons/icon-512.svg');

    assert.ok(fs.existsSync(manifestPath), 'manifest.json must exist');
    assert.ok(fs.existsSync(swPath), 'sw.js must exist');
    assert.ok(fs.existsSync(icon192), 'icon-192.svg must exist');
    assert.ok(fs.existsSync(icon512), 'icon-512.svg must exist');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.name, 'GradeMaster');
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
});

test('TotalCalculator stateless share encoding, decoding and keyboard navigation', () => {
    const app = loadPage('main/TotalCalculator.html');
    const testData = { rm: 85, re: 90, f: 95, m: 'both' };
    const encoded = app.run(`encodeShareData(${JSON.stringify(testData)})`);
    assert.ok(typeof encoded === 'string' && encoded.length > 0);

    const decoded = app.run(`decodeShareData("${encoded}")`);
    assert.deepEqual({ ...decoded }, testData);

    // Test restoring from URL
    const restored = loadPage('main/TotalCalculator.html', { search: `?d=${encoded}` });
    assert.equal(restored.document.getElementById('regmid').value, '85');
    assert.equal(restored.document.getElementById('regend').value, '90');
    assert.equal(restored.document.getElementById('final').value, '95');

    // Test keyboard accessibility on mode options
    const modeOption = app.document.querySelector('.mode-option[data-mode="standard"]');
    assert.equal(modeOption.getAttribute('tabindex'), '0');
    assert.equal(modeOption.getAttribute('role'), 'button');
});

test('attendance visual meter renders safe, warning, and danger states correctly', () => {
    const app = loadPage('main/AttendanceCalculator.html');
    const result = app.document.getElementById('result');

    // Safe zone
    setValues(app, { lessonsPerWeek: 3, alreadyMissed: 2 });
    app.run('calculateAttendance()');
    assert.match(result.className, /success/);
    assert.ok(result.querySelector('.att-meter-container'));
    assert.ok(result.querySelector('.att-status-badge.success'));

    // Warning zone
    setValues(app, { lessonsPerWeek: 3, alreadyMissed: 8 });
    app.run('calculateAttendance()');
    assert.match(result.className, /warning/);
    assert.ok(result.querySelector('.att-status-badge.warning'));

    // Danger zone
    setValues(app, { lessonsPerWeek: 3, alreadyMissed: 10 });
    app.run('calculateAttendance()');
    assert.match(result.className, /danger/);
    assert.ok(result.querySelector('.att-status-badge.danger'));
});

test('Telegram bot serverless webhook verifies secret token header', async () => {
    const botPath = path.join(root, 'api/bot/index.js');
    assert.ok(fs.existsSync(botPath));
    const botSource = fs.readFileSync(botPath, 'utf8');

    // Verify secret token check logic is present in the source
    assert.match(botSource, /x-telegram-bot-api-secret-token/);
    assert.match(botSource, /TELEGRAM_SECRET_TOKEN/);
});

test('Telegram bot: percentageToGradeInfo scale covers all grades', () => {
    const bot = require('../api/bot/index.js');
    assert.equal(bot.percentageToGradeInfo(95).letter, 'A');
    assert.equal(bot.percentageToGradeInfo(95).gpa, 4.0);
    assert.equal(bot.percentageToGradeInfo(90).letter, 'A-');
    assert.equal(bot.percentageToGradeInfo(90).gpa, 3.67);
    assert.equal(bot.percentageToGradeInfo(85).letter, 'B+');
    assert.equal(bot.percentageToGradeInfo(80).letter, 'B');
    assert.equal(bot.percentageToGradeInfo(75).letter, 'B-');
    assert.equal(bot.percentageToGradeInfo(70).letter, 'C+');
    assert.equal(bot.percentageToGradeInfo(65).letter, 'C');
    assert.equal(bot.percentageToGradeInfo(60).letter, 'C-');
    assert.equal(bot.percentageToGradeInfo(55).letter, 'D+');
    assert.equal(bot.percentageToGradeInfo(50).letter, 'D');
    assert.equal(bot.percentageToGradeInfo(49).letter, 'F');
    assert.equal(bot.percentageToGradeInfo(49).gpa, 0.0);
});

test('Telegram bot: calculateGradeReport with and without final exam', () => {
    const bot = require('../api/bot/index.js');

    // With final exam = 80
    const reportWithFinal = bot.calculateGradeReport(80, 80, 80);
    assert.match(reportWithFinal, /80\.00/);
    assert.match(reportWithFinal, /Обычная стипендия/);
    assert.match(reportWithFinal, /по этому предмету порог 70 баллов достигнут/);
    assert.match(reportWithFinal, /учитываются оценки по всем предметам/);
    assert.match(bot.calculateGradeReport(90, 90, 90), /по этому предмету порог 90 баллов достигнут/);

    // With failed final exam (<25)
    const reportFailFinal = bot.calculateGradeReport(80, 80, 20);
    assert.match(reportFailFinal, /ниже порога 25 баллов/);

    // With failed term score (<25)
    const reportFailTerm = bot.calculateGradeReport(20, 20, 80);
    assert.match(reportFailTerm, /Допуск к экзамену заблокирован/);

    // Without final exam (forecast)
    const reportForecast = bot.calculateGradeReport(80, 80, null);
    assert.match(reportForecast, /Прогноз/i);
    assert.match(reportForecast, /Для сдачи/);
    assert.match(reportForecast, /Обычная стипендия/);
    assert.match(reportForecast, /прогноз по одному предмету/i);
});

test('Telegram bot: calculateGPAReport processes lines with percentages and letters', () => {
    const bot = require('../api/bot/index.js');
    const input = `Математика 95 3
Физика 80 4
История 70 3`;
    const report = bot.calculateGPAReport(input);
    assert.match(report, /Расчёт GPA за триместр/i);
    assert.match(report, /Итоговый GPA/);
    assert.match(report, /Всего кредитов:.*10/);

    // Letter grade input
    const letterInput = `A 3\nB 4`;
    const letterReport = bot.calculateGPAReport(letterInput);
    assert.match(letterReport, /Итоговый GPA/);
});

test('Telegram bot: calculateCumulativeGPAReport computes credit-weighted cumulative GPA', () => {
    const bot = require('../api/bot/index.js');
    const input = `1 семестр: 4.0 30
2 семестр: 3.0 30`;
    const report = bot.calculateCumulativeGPAReport(input);
    assert.match(report, /Cumulative GPA.*3\.50/);
    assert.match(report, /Сумма кредитов.*60/);
});

test('tracker.js: evaluates admission, scholarship odds and bottleneck accurately', () => {
    const tracker = require('../js/tracker.js');

    // Safe high-performing courses
    const goodCourses = [
        { name: 'Course A', regmid: 85, regend: 85 },
        { name: 'Course B', regmid: 90, regend: 90 },
        { name: 'Course C', regmid: 80, regend: 80 }
    ];
    const goodOdds = tracker.calculateOverallScholarshipOdds(goodCourses);
    assert.ok(goodOdds.prob70Percent >= 80, `Expected high odds, got ${goodOdds.prob70Percent}%`);
    assert.equal(goodOdds.verdictKey, 'tracker_verdict_high');

    // Blocked course (< 25)
    const blockedCourses = [
        { name: 'Math', regmid: 80, regend: 80 },
        { name: 'Physics', regmid: 20, regend: 80 }
    ];
    const blockedOdds = tracker.calculateOverallScholarshipOdds(blockedCourses);
    assert.equal(blockedOdds.prob70Percent, 0);
    assert.equal(blockedOdds.verdictKey, 'tracker_verdict_lost');
    assert.equal(blockedOdds.bottleneck.name, 'Physics');
    assert.equal(blockedOdds.bottleneck.isAdmitted, false);

    // Impossible target (> 100 on final)
    const impossibleCourses = [
        { name: 'Course A', regmid: 80, regend: 80 },
        { name: 'Hard Course', regmid: 40, regend: 40 } // RegScore = 24. For 70: need (70 - 24)/0.4 = 115
    ];
    const impossibleOdds = tracker.calculateOverallScholarshipOdds(impossibleCourses);
    assert.equal(impossibleOdds.prob70Percent, 0);
    assert.equal(impossibleOdds.bottleneck.name, 'Hard Course');
    assert.ok(impossibleOdds.bottleneck.need70 > 100);

    // Courses with actual final grades
    const completedCourses = [
        { name: 'Course A', regmid: 80, regend: 80, final: 85 }, // Total = 48 + 34 = 82 >= 70
        { name: 'Course B', regmid: 75, regend: 75, final: 70 }  // Total = 45 + 28 = 73 >= 70
    ];
    const completedOdds = tracker.calculateOverallScholarshipOdds(completedCourses);
    assert.equal(completedOdds.prob70Percent, 100);
});

test('Telegram bot: calculateTrackerReport processes multi-course inputs and reports chances', () => {
    const bot = require('../api/bot/index.js');
    const input = `Матанализ 80 85\nАлгоритмы 75 80\nФизика 70 65`;
    const report = bot.calculateTrackerReport(input);
    assert.match(report, /Мультипредметный трекер стипендии/i);
    assert.match(report, /Шанс на обычную стипендию/);
    assert.match(report, /Критический экзамен/);
    assert.match(report, /Матанализ/);
    assert.match(report, /Предметов в расчёте: <b>3<\/b>/);
    const unlikely = bot.calculateTrackerReport('Курс А: 50 50\nКурс Б: 50 50');
    assert.match(unlikely, /Шанс на обычную стипендию.*&lt;1%/);
    assert.doesNotMatch(unlikely, /недостижим/);
    const unlikelyHigh = bot.calculateTrackerReport('Курс А: 85 85\nКурс Б: 85 85\nКурс В: 85 85');
    assert.match(unlikelyHigh, /Шанс на повышенную.*&lt;1%/);

    // Failed threshold course
    const failInput = `Матанализ 80 85\nФизика 20 70`;
    const failReport = bot.calculateTrackerReport(failInput);
    assert.match(failReport, /Шанс на обычную стипендию.*0%/);
    assert.match(failReport, /Недопуск/);
    assert.match(failReport, /Порог 70 баллов недостижим/);

    // LMS screenshot format (Probability Theory, Register Midterm, Register Endterm)
    const lmsSample = `Probability Theory
Teacher: Karatay Assiya

Register Midterm -> 75.00
Register Endterm -> 80.00
Register Term -> 77.50
Register Final -> 0.00`;
    const lmsReport = bot.calculateTrackerReport(lmsSample);
    assert.match(lmsReport, /Probability Theory/);
    assert.match(lmsReport, /Karatay Assiya/);
    assert.match(lmsReport, /Шанс на обычную стипендию/);
});

test('tracker.js: parseLmsGradeText parses course, teacher and scores from LMS screenshot text', () => {
    const tracker = require('../js/tracker.js');
    const sample = `/start 8:27 PM

Probability Theory
Teacher: Karatay Assiya

Register Midterm -> 85.00
Register Endterm -> 90.00
Register Term -> 87.50
Register Final -> 0.00

Attendance activity Attendance -> 100.00
Assignment activity Midterm -> 0.00
Assignment activity Endterm -> 0.00`;

    const parsed = tracker.parseLmsGradeText(sample);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].name, 'Probability Theory');
    assert.equal(parsed[0].teacher, 'Karatay Assiya');
    assert.equal(parsed[0].regmid, 85);
    assert.equal(parsed[0].regend, 90);
    assert.equal(parsed[0].final, '');
});

test('Telegram bot: calculateAttendanceReport calculates 10-week limit and visual meter', () => {
    const bot = require('../api/bot/index.js');
    const reportSafe = bot.calculateAttendanceReport(3, 2);
    assert.match(reportSafe, /Всего занятий за семестр: <b>30<\/b>/);
    assert.match(reportSafe, /Порог недопуска \(30%\): <b>9 пар максимум<\/b>/);
    assert.match(reportSafe, /Безопасная зона посещаемости/);

    const reportDanger = bot.calculateAttendanceReport(3, 10);
    assert.match(reportDanger, /Критический лимит превышен/i);
});

test('Telegram bot: convertGradeReport outputs complete conversion table', () => {
    const bot = require('../api/bot/index.js');
    const report = bot.convertGradeReport(92);
    assert.match(report, /Буквенная оценка:.*A-/);
    assert.match(report, /GPA:.*3\.67/);
    assert.match(report, /ECTS: <b>B<\/b>/);
});

test('Telegram bot: admin security and main keyboard isolation', () => {
    const bot = require('../api/bot/index.js');
    // Normal student keyboard
    const studentKeyboard = bot.getMainKeyboard('123456789_student');
    const hasAdminButton = studentKeyboard.keyboard.some(row => row.some(btn => btn.text.includes('Панель Администратора')));
    assert.equal(hasAdminButton, false, 'Admin button must NEVER be visible to normal students');

    assert.doesNotMatch(JSON.stringify(studentKeyboard), /Квизы AITU|Дедлайны LMS/);

    // Help text check
    const help = bot.getFoolproofHelpText();
    assert.match(help, /Инструкция по использованию бота/i);
    assert.match(help, /Калькулятор итоговой оценки/);
    assert.match(help, /Калькулятор GPA/);
});

test('Telegram bot: admin panel and setup handler execute without ReferenceError', async () => {
    const bot = require('../api/bot/index.js');
    const originalFetch = global.fetch;
    const originalToken = process.env.TELEGRAM_BOT_TOKEN;
    const originalAdmin = process.env.ADMIN_CHAT_ID;

    const sentMessages = [];
    try {
        global.fetch = async (url, opts) => {
            if (url && url.includes('/sendMessage')) {
                sentMessages.push(JSON.parse(opts.body));
                return { ok: true, json: async () => ({ ok: true, result: { message_id: 123 } }) };
            }
            if (url && url.includes('/setWebhook')) {
                return { ok: true, json: async () => ({ ok: true, result: true }) };
            }
            if (url && url.includes('/getMe')) {
                return { ok: true, json: async () => ({ ok: true, result: { username: 'test_bot' } }) };
            }
            return { ok: true, json: async () => ({ ok: true }) };
        };

        process.env.TELEGRAM_BOT_TOKEN = 'test_token_admin_999';
        process.env.ADMIN_CHAT_ID = '777888';

        // 1. Calling /admin as admin must NOT throw ReferenceError: BOT_TOKEN is not defined
        const adminReq = {
            method: 'POST',
            headers: {},
            body: {
                message: {
                    message_id: 1,
                    chat: { id: '777888' },
                    from: { id: '777888', username: 'admin_user' },
                    text: '/admin'
                }
            }
        };

        let responsePayload = null;
        let responseCode = null;
        const mockRes = {
            setHeader: () => {},
            status: (code) => { responseCode = code; return mockRes; },
            json: (data) => { responsePayload = data; }
        };

        await authorizedWebhook(bot, adminReq, mockRes);
        assert.equal(responseCode, 200);
        assert.equal(responsePayload?.ok, true);

        const lastMsg = sentMessages[sentMessages.length - 1];
        assert.ok(lastMsg);
        assert.match(lastMsg.text, /Панель администратора GradeMaster/i);
        assert.match(lastMsg.text, /TELEGRAM_BOT_TOKEN.*Настроен/);
        assert.doesNotMatch(JSON.stringify(lastMsg), /Learn|Дедлайны|adm_quizzes|adm_lms|adm_test_1h|adm_cron/);

        // 2. Calling GET /api/bot?setup=1
        let setupPayload = null;
        const mockSetupRes = {
            setHeader: () => {},
            status: (code) => { responseCode = code; return mockSetupRes; },
            json: (data) => { setupPayload = data; }
        };
        await authorizedWebhook(bot, { method: 'GET', query: { setup: '1' } }, mockSetupRes);
        assert.equal(responseCode, 200);
        assert.equal(setupPayload?.ok, true);
        assert.match(setupPayload?.message, /Webhook успешно привязан/);

        // 3. Calling GET /api/bot?setup=1 without BOT_TOKEN
        delete process.env.TELEGRAM_BOT_TOKEN;
        let noTokenPayload = null;
        const mockNoTokenRes = {
            setHeader: () => {},
            status: (code) => { responseCode = code; return mockNoTokenRes; },
            json: (data) => { noTokenPayload = data; }
        };
        await authorizedWebhook(bot, { method: 'GET', query: { setup: '1' } }, mockNoTokenRes);
        assert.equal(responseCode, 500);
        assert.match(noTokenPayload?.error, /TELEGRAM_BOT_TOKEN не задан/);

    } finally {
        global.fetch = originalFetch;
        if (originalToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
        else process.env.TELEGRAM_BOT_TOKEN = originalToken;
        if (originalAdmin === undefined) delete process.env.ADMIN_CHAT_ID;
        else process.env.ADMIN_CHAT_ID = originalAdmin;
    }
});

test('Telegram bot: personalized chat ID matches strings and numbers', () => {
    const util = require('../api/_lib/util.js');
    assert.equal(util.GAUHAR_CHAT_ID, '1365231049');
    assert.equal(util.isGauhar('1365231049'), true);
    assert.equal(util.isGauhar(1365231049), true);
    assert.equal(util.isGauhar(' 1365231049 '), true);
    assert.equal(util.isGauhar('999999'), false);
});

test('Telegram Bot: Trolling pack 2.0 for Gaukhar (attendance, grade, GPA, help, memory, support)', async () => {
    const bot = require('../api/bot/index.js');
    const { GAUHAR_CHAT_ID: GAUHAR_ID } = require('../api/_lib/util.js');

    // 1. Attendance calculation trolling
    const standardAtt = bot.calculateAttendanceReport(3, 1, false);
    assert.doesNotMatch(standardAtt, /Гаухар/);

    const gauharAtt = bot.calculateAttendanceReport(3, 1, true);
    assert.match(gauharAtt, /Гаухар, зная твою забывчивость/);
    assert.match(gauharAtt, /вторник/);

    // 2. Grade forecast trolling (scholarship vs pass)
    const gauharScholarship = bot.calculateGradeReport(85, 85, null, true);
    assert.match(gauharScholarship, /Гаухар, цель по этому предмету в пределах досягаемости/);
    assert.match(gauharScholarship, /учитываются оценки по всем предметам/);

    const gauharPass = bot.calculateGradeReport(55, 55, null, true);
    assert.match(gauharPass, /главное на экзамен не забудь прийти! Паспорт, ручку и голову/);

    // 3. GPA & CGPA screenshot trolling
    const gauharGPA = bot.calculateGPAReport('90 3, 85 4', true);
    assert.match(gauharGPA, /Гаухар, сделай скриншот и запиши куда-нибудь/);

    const gauharCGPA = bot.calculateCumulativeGPAReport('3.5 15, 3.8 20', true);
    assert.match(gauharCGPA, /Гаухар, сделай скриншот и запиши куда-нибудь/);

    // 4. Foolproof Help special edition for Gaukhar
    const standardHelp = bot.getFoolproofHelpText(false);
    assert.doesNotMatch(standardHelp, /Специальная версия инструкции для Гаухар/);

    const gauharHelp = bot.getFoolproofHelpText(true);
    assert.match(gauharHelp, /Специальная версия инструкции для Гаухар/);
    assert.match(gauharHelp, /перед сном перечитывать три раза/);

    // 5. Secret /memory express test
    const originalFetch = global.fetch;
    const sentMessages = [];
    try {
        global.fetch = async (url, opts) => {
            if (url && url.includes('/sendMessage')) {
                sentMessages.push(JSON.parse(opts.body));
                return { ok: true, json: async () => ({ ok: true, result: {} }) };
            }
            return { ok: true, json: async () => ({}) };
        };

        process.env.TELEGRAM_BOT_TOKEN = 'test_token';

        const createReq = (text, chatId = GAUHAR_ID) => ({
            method: 'POST',
            headers: {},
            body: {
                message: {
                    message_id: 2,
                    chat: { id: chatId },
                    from: { id: chatId, username: 'goshoch' },
                    text
                }
            }
        });
        const mockRes = {
            setHeader: () => {},
            status: () => mockRes,
            json: () => {}
        };

        await authorizedWebhook(bot, createReq('/start'), mockRes);
        assert.match(sentMessages.at(-1).text, /О, Гаухар \(@goshoch\), привет!/);
        assert.doesNotMatch(sentMessages.at(-1).text, /Learn|дедлайн|cookie/i);

        // Gaukhar sends /memory
        await authorizedWebhook(bot, createReq('/memory'), mockRes);
        assert.ok(sentMessages.length > 0);
        const memMsg = sentMessages[sentMessages.length - 1];
        assert.match(memMsg.text, /Экспресс-тест памяти для Гаухар/);
        assert.match(memMsg.text, /выключила утюг/);
        assert.match(memMsg.text, /закрыла входную дверь/);

        // Gaukhar clicks "Отзыв / Поддержка"
        await authorizedWebhook(bot, createReq('Отзыв / Поддержка'), mockRes);
        const feedMsg = sentMessages[sentMessages.length - 1];
        assert.match(feedMsg.text, /Гаухар, ты точно хотела написать разработчику или случайно забыла/);

        // Another user clicking "Отзыв / Поддержка" gets standard message
        await authorizedWebhook(bot, createReq('Отзыв / Поддержка', '999999'), mockRes);
        const regularFeedMsg = sentMessages[sentMessages.length - 1];
        assert.doesNotMatch(regularFeedMsg.text, /Гаухар/);

    } finally {
        global.fetch = originalFetch;
    }
});

test('Top-6: Natural language academic query parser and AITU rules verification', () => {
    const bot = require('../api/bot/index.js');

    // 1. Standard question for final score needed
    const q1 = bot.parseNaturalLanguageAcademicQuery('сколько надо на файнале если регмид 80 регенд 70');
    assert.ok(q1);
    assert.match(q1, /Прогноз на экзамен/i);
    assert.match(q1, /75\.00/);

    // 2. Question for specific target grade B+ (85)
    const q2 = bot.parseNaturalLanguageAcademicQuery('сколько надо на файнале на B+ если рм 85 рэ 80');
    assert.ok(q2);
    assert.match(q2, /Сколько нужно на экзамене для B\+:/);
    assert.match(q2, /89 баллов/);

    // 3. Question verifying given final score: "хватит ли 75 на экзамене на B+ если рм 85 рэ 80"
    const q3 = bot.parseNaturalLanguageAcademicQuery('хватит ли 75 на экзамене на B+ если рм 85 рэ 80');
    assert.ok(q3);
    assert.match(q3, /Нет, не хватит/i);
    assert.match(q3, /79.50/);

    // 4. Question verifying given final score: "хватит ли 90 на экзамене на стипендию если рм 80 рэ 80"
    const q4 = bot.parseNaturalLanguageAcademicQuery('хватит ли 90 на экзамене на стипендию если рм 80 рэ 80');
    assert.ok(q4);
    assert.match(q4, /Да, хватит с запасом/i);
    assert.match(q4, /84.00/);

    // 5. AITU final exam passing threshold: score < 50 on final is rejected regardless of high midterm
    const q5 = bot.parseNaturalLanguageAcademicQuery('хватит ли 45 на файнале если регмид 95 регенд 95');
    assert.ok(q5);
    assert.match(q5, /Нет, не хватит/i);
    assert.match(q5, /минимум 50 баллов/);

    // 6. AITU admission threshold: midterm < 25 rejects admission
    const q6 = bot.parseNaturalLanguageAcademicQuery('сколько нужно на экзамене если регмид 20 регенд 80');
    assert.ok(q6);
    assert.match(q6, /Недопуск к экзамену/);
    assert.match(q6, /не менее <b>25<\/b>/);

    // 7. Non-academic text returns null
    assert.strictEqual(bot.parseNaturalLanguageAcademicQuery('привет как дела'), null);
});

function setBotTestEnv(t) {
    const previous = process.env;
    process.env = { ...previous, ADMIN_CHAT_ID: '7199876', TELEGRAM_BOT_TOKEN: '123456:fixture' };
    t.after(() => { process.env = previous; });
    return process.env.ADMIN_CHAT_ID;
}

test('Rate Limiter: 5-minute timeout on NLP queries and feedback, admins exempt, wizards unblocked', t => {
    const bot = require('../api/bot/index.js');
    const studentChatId = 'student_rl_test_456';
    const adminChatId = setBotTestEnv(t);

    bot._userRateLimits.clear();

    // 1. Initial check: allowed
    const rl1 = bot.checkRateLimit(studentChatId);
    assert.strictEqual(rl1.allowed, true);

    // Record rate limit (user sent an NLP query or feedback)
    bot.recordRateLimit(studentChatId);

    // 2. Immediate second check: rejected with remaining time
    const rl2 = bot.checkRateLimit(studentChatId);
    assert.strictEqual(rl2.allowed, false);
    assert.ok(rl2.remainingMin > 0);
    assert.match(rl2.message, /1 раз в 5 минут/);

    // 3. Admin is exempt even right after recording
    bot.recordRateLimit(adminChatId);
    const rlAdmin = bot.checkRateLimit(adminChatId);
    assert.strictEqual(rlAdmin.allowed, true, 'Admins must never be rate limited');

    // Cleanup
    bot._userRateLimits.clear();
});

test('Message Routing: Cancel buttons, greetings, unknown commands, and feedback routing', async t => {
    const bot = require('../api/bot/index.js');
    const studentChatId = 'student_msg_routing_789';
    const adminChatId = setBotTestEnv(t);

    const originalFetch = global.fetch;
    const sentApiMessages = [];

    global.fetch = async (url, options = {}) => {
        if (url && url.includes('telegram.org')) {
            const body = options.body ? JSON.parse(options.body) : {};
            sentApiMessages.push({ url, body });
            return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true, result: { message_id: 12345 } })
            };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const mockRes = {
        status: () => mockRes,
        json: () => mockRes,
        setHeader: () => mockRes
    };

    try {
        bot._userRateLimits.clear();

        // 1. Student taps "Отмена / Главное меню" (with or without ❌)
        sentApiMessages.length = 0;
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: 'Отмена / Главное меню', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);

        assert.strictEqual(sentApiMessages.length, 1);
        assert.match(sentApiMessages[0].body.text, /Действие отменено/);
        assert.strictEqual(sentApiMessages.some(m => String(m.body.chat_id) === String(adminChatId)), false, 'Cancel button must never forward to admin');
        assert.strictEqual(bot.checkRateLimit(studentChatId).allowed, true, 'Cancel must not rate limit');

        // 2. Student taps "❌ Отмена / Главное меню"
        sentApiMessages.length = 0;
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: '❌ Отмена / Главное меню', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);
        assert.match(sentApiMessages[0].body.text, /Действие отменено/);
        assert.strictEqual(sentApiMessages.some(m => String(m.body.chat_id) === String(adminChatId)), false);

        // 3. Greeting "Привет"
        sentApiMessages.length = 0;
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: 'Привет', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);
        assert.strictEqual(sentApiMessages.length, 1);
        assert.match(sentApiMessages[0].body.text, /Привет!/);
        assert.strictEqual(sentApiMessages.some(m => String(m.body.chat_id) === String(adminChatId)), false);
        assert.strictEqual(bot.checkRateLimit(studentChatId).allowed, true, 'Greetings must not rate limit');

        // 4. Typo slash command "/calck"
        sentApiMessages.length = 0;
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: '/calck', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);
        assert.strictEqual(sentApiMessages.length, 1);
        assert.match(sentApiMessages[0].body.text, /Неизвестная команда/);
        assert.strictEqual(sentApiMessages.some(m => String(m.body.chat_id) === String(adminChatId)), false);

        // 5. Short noise "???"
        sentApiMessages.length = 0;
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: '???', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);
        assert.strictEqual(sentApiMessages.length, 1);
        assert.match(sentApiMessages[0].body.text, /Не удалось распознать/);
        assert.strictEqual(sentApiMessages.some(m => String(m.body.chat_id) === String(adminChatId)), false);

        // 6. Gratitude "Спасибо"
        sentApiMessages.length = 0;
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: 'спасибо большое', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);
        assert.strictEqual(sentApiMessages.length, 1);
        assert.match(sentApiMessages[0].body.text, /Пожалуйста/);
        assert.strictEqual(sentApiMessages.some(m => String(m.body.chat_id) === String(adminChatId)), false);

        // 7. Legitimate feedback in feed_input step is delivered to admin
        bot._userRateLimits.clear();
        sentApiMessages.length = 0;
        // Enter feedback mode
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: 'Отзыв / Поддержка', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);

        sentApiMessages.length = 0;
        // Send real message
        await authorizedWebhook(bot, {
            method: 'POST',
            body: { message: { chat: { id: studentChatId }, text: 'Хотелось бы добавить темную тему в бот', from: { id: studentChatId, username: 'testuser' } } }
        }, mockRes);

        const adminMsg = sentApiMessages.find(m => String(m.body.chat_id) === String(adminChatId));
        assert.ok(adminMsg, 'Feedback must be forwarded to admin');
        assert.match(adminMsg.body.text, /Хотелось бы добавить темную тему/);

        // Cleanup
        bot._userRateLimits.clear();
    } finally {
        global.fetch = originalFetch;
    }
});

test('Telegram Bot: Persistent user registration in KV and /broadcast delivery with rate-limiting and auto-cleanup', async () => {
    const bot = require('../api/bot/index.js');
    const originalFetch = global.fetch;
    const kvCalls = [];
    const sentTelegramMessages = [];

    const mockKvUrl = 'https://mock-kv.upstash.io';
    const mockKvToken = 'mock_token_123';
    process.env.KV_REST_API_URL = mockKvUrl;
    process.env.KV_REST_API_TOKEN = mockKvToken;
    process.env.TELEGRAM_BOT_TOKEN = 'test_broadcast_bot_token';
    process.env.ADMIN_CHAT_ID = '999999999';

    try {
        global.fetch = async (url, opts = {}) => {
            if (url && url.includes('upstash.io')) {
                const body = JSON.parse(opts.body);
                kvCalls.push(body);
                const cmd = body[0];
                if (cmd === 'SMEMBERS') {
                    return {
                        ok: true,
                        json: async () => ({ result: ['11111', '22222', '33333'] })
                    };
                }
                return {
                    ok: true,
                    json: async () => ({ result: 1 })
                };
            }
            if (url && url.includes('/sendMessage')) {
                const payload = JSON.parse(opts.body);
                sentTelegramMessages.push(payload);
                // Simulate user 22222 blocked the bot
                if (String(payload.chat_id) === '22222') {
                    return {
                        ok: false,
                        json: async () => ({ ok: false, description: 'Forbidden: bot was blocked by the user' })
                    };
                }
                return {
                    ok: true,
                    json: async () => ({ ok: true, result: { message_id: 100 } })
                };
            }
            return { ok: true, json: async () => ({}) };
        };

        // 1. Test recordBotUser
        await bot.recordBotUser('44444');
        assert.ok(bot.activeUsers.has('44444'));
        const saddCall = kvCalls.find(c => c[0] === 'SADD' && c[1] === 'gm:all_users' && c[2] === '44444');
        assert.ok(saddCall, 'recordBotUser must persist new user to gm:all_users in Redis');

        // Verify in-memory deduplication: second call should not invoke Redis SADD again
        const countBefore = kvCalls.length;
        await bot.recordBotUser('44444');
        assert.strictEqual(kvCalls.length, countBefore, 'In-memory cache must prevent redundant Redis SADD calls');

        // 2. Test removeBotUser
        await bot.removeBotUser('44444');
        assert.strictEqual(bot.activeUsers.has('44444'), false);
        const sremCall = kvCalls.find(c => c[0] === 'SREM' && c[1] === 'gm:all_users' && c[2] === '44444');
        assert.ok(sremCall, 'removeBotUser must remove user from gm:all_users in Redis');

        // 3. Test getAllBotUsers combining Redis, memory and admin
        const allUsers = await bot.getAllBotUsers();
        assert.ok(allUsers.includes('11111'));
        assert.ok(allUsers.includes('22222'));
        assert.ok(allUsers.includes('33333'));
        assert.ok(allUsers.includes('999999999')); // admin

        // 4. Test /broadcast security: unauthorized user
        const nonAdminReq = {
            method: 'POST',
            body: {
                message: {
                    chat: { id: 123456 },
                    from: { id: 123456, first_name: 'Student' },
                    text: '/broadcast Важное объявление!'
                }
            }
        };
        let resJson = null;
        let resStatus = 200;
        const fakeRes = {
            setHeader: () => {},
            status: (s) => { resStatus = s; return fakeRes; },
            json: (j) => { resJson = j; return fakeRes; },
            end: () => {}
        };
        sentTelegramMessages.length = 0;
        await authorizedWebhook(bot, nonAdminReq, fakeRes);
        assert.strictEqual(sentTelegramMessages.length, 1);
        assert.strictEqual(sentTelegramMessages[0].chat_id, 123456);
        assert.match(sentTelegramMessages[0].text, /Доступ запрещен/);

        // 5. Test /broadcast empty prompt
        const adminEmptyReq = {
            method: 'POST',
            body: {
                message: {
                    chat: { id: 999999999 },
                    from: { id: 999999999, first_name: 'Admin' },
                    text: '/broadcast'
                }
            }
        };
        sentTelegramMessages.length = 0;
        await authorizedWebhook(bot, adminEmptyReq, fakeRes);
        assert.strictEqual(sentTelegramMessages.length, 1);
        assert.match(sentTelegramMessages[0].text, /Введите текст для рассылки/);

        // 6. Test /broadcast execution to all users + auto-cleanup of blocked user
        const adminBroadcastReq = {
            method: 'POST',
            body: {
                message: {
                    chat: { id: 999999999 },
                    from: { id: 999999999, first_name: 'Admin' },
                    text: '/broadcast Обновление расписания на пятницу!'
                }
            }
        };
        sentTelegramMessages.length = 0;
        await authorizedWebhook(bot, adminBroadcastReq, fakeRes);

        // Check delivered messages
        const broadcastRecipients = sentTelegramMessages.map(m => String(m.chat_id));
        assert.ok(broadcastRecipients.includes('11111'));
        assert.ok(broadcastRecipients.includes('22222'));
        assert.ok(broadcastRecipients.includes('33333'));

        // Check content format
        const studentMsg = sentTelegramMessages.find(m => String(m.chat_id) === '11111');
        assert.match(studentMsg.text, /Объявление от GradeMaster:/);
        assert.match(studentMsg.text, /Обновление расписания на пятницу!/);

        // Check admin report (sent as the final confirmation message to admin)
        const adminMessages = sentTelegramMessages.filter(m => String(m.chat_id) === '999999999');
        const adminReportMsg = adminMessages[adminMessages.length - 1];
        assert.match(adminReportMsg.text, /Рассылка завершена!/);
        assert.match(adminReportMsg.text, /Всего адресатов:/);
        assert.match(adminReportMsg.text, /Успешно отправлено:/);
        assert.match(adminReportMsg.text, /Заблокировали бота \(удалены из базы\):/);

        // Verify blocked user was removed via SREM
        const blockedSrem = kvCalls.find(c => c[0] === 'SREM' && c[1] === 'gm:all_users' && c[2] === '22222');
        assert.ok(blockedSrem, 'Blocked user 22222 must be automatically removed from gm:all_users in Redis');
    } finally {
        global.fetch = originalFetch;
        delete process.env.KV_REST_API_URL;
        delete process.env.KV_REST_API_TOKEN;
    }
});

test('Telegram Bot: formatBroadcastContent preserves safe tags and converts markdown backticks to code', () => {
    const bot = require('../api/bot/index.js');
    const formatted1 = bot.formatBroadcastContent('Вызовите команду `/help` для инструкции');
    assert.strictEqual(formatted1, 'Вызовите команду <code>/help</code> для инструкции');

    const formatted2 = bot.formatBroadcastContent('Вызовите команду <code>/help</code> и <b>жирный текст</b> & <неизвестный тег>');
    assert.strictEqual(formatted2, 'Вызовите команду <code>/help</code> и <b>жирный текст</b> &amp; &lt;неизвестный тег&gt;');
});

test('Telegram Bot: clicking stale schedule button resets keyboard cleanly', async () => {
    const bot = require('../api/bot/index.js');
    const originalFetch = global.fetch;
    process.env.TELEGRAM_BOT_TOKEN = 'mock_bot_token';
    const sentMessages = [];
    global.fetch = async (url, options) => {
        if (url.includes('/sendMessage')) {
            const body = JSON.parse(options.body);
            sentMessages.push(body);
            return {
                ok: true,
                json: async () => ({ ok: true, result: { message_id: 123 } })
            };
        }
        return { ok: true, json: async () => ({ ok: true }) };
    };

    try {
        const req = {
            method: 'POST',
            body: {
                message: {
                    chat: { id: 777123 },
                    from: { id: 777123, first_name: 'Student' },
                    text: '📅 Расписание'
                }
            }
        };
        const res = {
            setHeader: () => {},
            status: () => res,
            json: () => res,
            end: () => {}
        };
        await authorizedWebhook(bot, req, res);

        assert.strictEqual(sentMessages.length, 1);
        assert.match(sentMessages[0].text, /Кнопка расписания удалена/);
        assert.ok(sentMessages[0].reply_markup && sentMessages[0].reply_markup.keyboard);
        const keyboardButtons = sentMessages[0].reply_markup.keyboard.flat().map(b => b.text);
        assert.strictEqual(keyboardButtons.includes('📅 Расписание'), false);
    } finally {
        global.fetch = originalFetch;
        delete process.env.TELEGRAM_BOT_TOKEN;
    }
});

test('Telegram Bot: Group chat interaction via tag/mention, reply-to-bot, and slash commands', async () => {
    const bot = require('../api/bot/index.js');
    const originalFetch = global.fetch;
    const sentMessages = [];

    process.env.TELEGRAM_BOT_TOKEN = '123456789:mock_group_test_token';
    process.env.TELEGRAM_BOT_USERNAME = 'aitugrademaster_bot';

    bot._setBotInfoForTesting({ username: 'aitugrademaster_bot', id: '123456789' });

    global.fetch = async (url, opts) => {
        if (url && url.includes('/sendMessage')) {
            const body = JSON.parse(opts.body);
            sentMessages.push(body);
            return {
                ok: true,
                json: async () => ({ ok: true, result: { message_id: 9999 } })
            };
        }
        if (url && url.includes('/getMe')) {
            return {
                ok: true,
                json: async () => ({ ok: true, result: { id: 123456789, username: 'aitugrademaster_bot' } })
            };
        }
        return { ok: true, json: async () => ({ ok: true, result: true }) };
    };

    try {
        const groupChat = { id: -1001234567890, type: 'supergroup', title: 'AITU CS-2401' };

        // 1. Casual message between group members without mentioning bot -> MUST IGNORE
        sentMessages.length = 0;
        await bot.handleMessage({
            message_id: 101,
            chat: groupChat,
            from: { id: 555001, first_name: 'Alikhan' },
            text: 'Ребята, кто сделал 2 лабу?'
        });
        assert.strictEqual(sentMessages.length, 0, 'Must ignore messages not addressed to bot in groups');

        // 2. Message targeting ANOTHER bot -> MUST IGNORE
        sentMessages.length = 0;
        await bot.handleMessage({
            message_id: 102,
            chat: groupChat,
            from: { id: 555001, first_name: 'Alikhan' },
            text: '/play@music_bot track_name'
        });
        assert.strictEqual(sentMessages.length, 0, 'Must ignore commands addressed to other bots');

        // 3. User tags bot without text -> MUST send helpful group guidance
        sentMessages.length = 0;
        await bot.handleMessage({
            message_id: 103,
            chat: groupChat,
            from: { id: 555001, first_name: 'Alikhan' },
            text: '@aitugrademaster_bot'
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.strictEqual(sentMessages[0].chat_id, -1001234567890);
        assert.strictEqual(sentMessages[0].reply_to_message_id, 103, 'Must reply to user message in group');
        assert.match(sentMessages[0].text, /На связи GradeMaster/);
        assert.strictEqual(sentMessages[0].reply_markup, undefined, 'Must not send persistent reply keyboard in group');

        // 4. User tags bot with calculation query -> MUST calculate and reply with report
        sentMessages.length = 0;
        await bot.handleMessage({
            message_id: 104,
            chat: groupChat,
            from: { id: 555002, first_name: 'Dana' },
            text: '@aitugrademaster_bot 75 80'
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.strictEqual(sentMessages[0].chat_id, -1001234567890);
        assert.strictEqual(sentMessages[0].reply_to_message_id, 104);
        assert.match(sentMessages[0].text, /РегМид = 75, РегЭнд = 80/);
        assert.match(sentMessages[0].text, /ПРОГНОЗ НА ЭКЗАМЕН/i);

        // 5. User replies to bot's message in group -> MUST process reply and answer
        sentMessages.length = 0;
        await bot.handleMessage({
            message_id: 105,
            chat: groupChat,
            from: { id: 555002, first_name: 'Dana' },
            reply_to_message: {
                message_id: 9999,
                from: { id: 123456789, is_bot: true, username: 'aitugrademaster_bot' },
                text: 'Прогноз нужного балла на Файнале'
            },
            text: '28 28 85'
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.strictEqual(sentMessages[0].reply_to_message_id, 105);
        assert.match(sentMessages[0].text, /Файнал = 85/);

        // 6. User sends slash command with bot suffix in group -> MUST process
        sentMessages.length = 0;
        await bot.handleMessage({
            message_id: 106,
            chat: groupChat,
            from: { id: 555003, first_name: 'Arman' },
            text: '/help@aitugrademaster_bot'
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.strictEqual(sentMessages[0].reply_to_message_id, 106);
        assert.match(sentMessages[0].text, /Калькулятор итоговой оценки/);
        // Inline keyboard is allowed and preserved, but persistent reply keyboard is stripped
        assert.ok(sentMessages[0].reply_markup?.inline_keyboard);
        assert.strictEqual(sentMessages[0].reply_markup?.keyboard, undefined);

        // 7. General slash command in group -> MUST process
        sentMessages.length = 0;
        await bot.handleMessage({
            message_id: 107,
            chat: groupChat,
            from: { id: 555003, first_name: 'Arman' },
            text: '/calc 80 85'
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.strictEqual(sentMessages[0].reply_to_message_id, 107);
        assert.match(sentMessages[0].text, /РМ: 80 \| РЭ: 85/);
    } finally {
        global.fetch = originalFetch;
        delete process.env.TELEGRAM_BOT_TOKEN;
        delete process.env.TELEGRAM_BOT_USERNAME;
    }
});

test('PWA cache configuration: analytics is cached and the service worker owns cache rotation', async () => {
    const swContent = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
    const handlers = new Map();
    const deleted = [];
    const retired = 'grademaster-v1';
    let active;
    let assets;
    let claimed = false;
    vm.runInNewContext(swContent, {
        self: {
            addEventListener: (event, handler) => handlers.set(event, handler),
            skipWaiting() {},
            clients: { claim() { claimed = true; } }
        },
        caches: {
            async open(name) {
                active = name;
                return { addAll(list) { assets = list; } };
            },
            async keys() { return [active, retired, 'unrelated-cache']; },
            async delete(name) { deleted.push(name); }
        }
    });
    const runEvent = type => new Promise(resolve => handlers.get(type)({ waitUntil: resolve }));
    await runEvent('install');
    assert.ok(assets.includes('./js/analytics.js'));
    assert.ok(assets.includes('./main/ScholarshipTracker.html'));
    await runEvent('activate');
    assert.deepEqual(deleted, [retired]);
    assert.equal(claimed, true);

    const locContent = fs.readFileSync(path.join(root, 'js/localization.js'), 'utf8');
    assert.doesNotMatch(locContent, /caches\.delete\(/);
});

test('TotalCalculator: corrupt share links show danger error and robust pick handles non-arrays', () => {
    const app = loadPage('main/TotalCalculator.html', { search: '?d=corrupted_invalid_data!!!' });
    const resultDiv = app.document.getElementById('result');
    assert.match(resultDiv.className, /danger/);
    assert.match(resultDiv.innerHTML, /недействительн|invalid|жарамсыз/i);

    // Verify pick handles strings and arrays safely
    const single = app.run('pick("single-string")');
    assert.strictEqual(single, 'single-string');
    const fromArray = app.run('pick(["only-element"])');
    assert.strictEqual(fromArray, 'only-element');
});

test('templated_calculator: tracks target calculation telemetry in calculateAll', () => {
    const app = loadPage('main/templated_calculator.html');
    let trackedType = null;
    app.context.window.trackCalculation = (type) => { trackedType = type; };
    app.run('calculateAll()');
    assert.strictEqual(trackedType, 'target');
});

test('GPA calculator: Enter key in subjects-count triggers generate-subjects', () => {
    const app = loadPage('main/CalculatorGPA.html');
    let generatedClicked = false;
    let calculateClicked = false;
    app.document.getElementById('generate-subjects').click = () => { generatedClicked = true; };
    app.document.getElementById('calculate-gpa').click = () => { calculateClicked = true; };

    const countInput = app.document.getElementById('subjects-count');
    const keyEvent = app.event('keypress');
    keyEvent.key = 'Enter';
    let currentTarget = countInput;
    Object.defineProperty(keyEvent, 'target', {
        get: () => currentTarget,
        set: () => {},
        configurable: true
    });
    app.document.dispatchEvent(keyEvent);

    assert.strictEqual(generatedClicked, true);
    assert.strictEqual(calculateClicked, false);

    // Enter in regular field triggers calculate-gpa
    generatedClicked = false;
    calculateClicked = false;
    currentTarget = app.document.createElement('input');
    app.document.dispatchEvent(keyEvent);
    assert.strictEqual(calculateClicked, true);
    assert.strictEqual(generatedClicked, false);
});

test('Telegram bot: calculateGradeReport FX on final exam does not show scholarship note to Gauhar', () => {
    const bot = require('../api/bot/index.js');
    // RM: 90, RE: 90 -> regterm: 90. Final: 40 (< 50 => FX). Total: 54 + 16 = 70.
    const reportGauhar = bot.calculateGradeReport(90, 90, 40, true);
    assert.match(reportGauhar, /Пересдача \(FX \/ Retake\)/);
    assert.doesNotMatch(reportGauhar, /этот предмет закрыт|порог 70 баллов достигнут/i);
    assert.match(reportGauhar, /подготовиться к пересдаче/i);

    // When final >= 50 and total >= 70, scholarship note is present
    const passReport = bot.calculateGradeReport(90, 90, 75, true);
    assert.match(passReport, /Гаухар, этот предмет закрыт/);
    assert.match(passReport, /по этому предмету порог 70 баллов достигнут/);
});

test('Telegram bot: rawSendMessage splits oversized messages and handles HTML entity parse fallback', async () => {
    const bot = require('../api/bot/index.js');
    const originalFetch = global.fetch;
    const sentRequests = [];
    let shouldFailHtml = true;

    global.fetch = async (url, opts) => {
        if (url && url.includes('/sendMessage')) {
            const body = JSON.parse(opts.body);
            sentRequests.push(body);
            if (shouldFailHtml && body.parse_mode === 'HTML' && body.text.includes('<unclosed')) {
                return {
                    ok: false,
                    json: async () => ({ ok: false, description: "Bad Request: can't parse entities: unclosed tag" })
                };
            }
            return { ok: true, json: async () => ({ ok: true, result: { message_id: 999 } }) };
        }
        return { ok: true, json: async () => ({}) };
    };

    process.env.TELEGRAM_BOT_TOKEN = 'test_token_clamp';

    try {
        // A message over the 4096-char limit is split on line breaks, nothing is dropped
        const longMessage = 'Line of test text\n'.repeat(300);
        assert.ok(longMessage.length > 4096);
        await bot.sendMessage(12345, longMessage);

        assert.strictEqual(sentRequests.length, 2);
        for (const req of sentRequests) {
            assert.ok(req.text.length <= 4096);
            assert.doesNotMatch(req.text, /сокращено/);
        }
        assert.strictEqual(sentRequests.map(r => r.text).join('\n').trimEnd(), longMessage.trimEnd());

        // Test fallback when HTML entity parse error occurs
        sentRequests.length = 0;
        await bot.sendMessage(12345, '<b>Hello <unclosed');
        assert.strictEqual(sentRequests.length, 2); // First failed, second sent as fallback
        assert.strictEqual(sentRequests[1].parse_mode, undefined);
        assert.strictEqual(sentRequests[1].text, 'Hello <unclosed');
    } finally {
        global.fetch = originalFetch;
        delete process.env.TELEGRAM_BOT_TOKEN;
    }
});

test('LMS Grades: parses overview courses and course gradebook tables accurately', async () => {
    const lmsGrades = require('../api/bot/lms_grades.js');

    const sampleOverviewHtml = `
        <div class="userbutton"><span class="usertext">Nursultan Nazarbayev</span></div>
        <table class="generaltable">
            <tr>
                <td><a href="https://lms.astanait.edu.kz/grade/report/user/index.php?id=1234">Probability Theory</a></td>
            </tr>
            <tr>
                <td><a href="https://lms.astanait.edu.kz/grade/report/user/index.php?id=5678">Software Engineering</a></td>
            </tr>
        </table>
    `;

    const courses = lmsGrades.parseOverviewCourses(sampleOverviewHtml);
    assert.strictEqual(courses.length, 2);
    assert.strictEqual(courses[0].id, '1234');
    assert.strictEqual(courses[0].name, 'Probability Theory');
    assert.strictEqual(courses[1].id, '5678');
    assert.strictEqual(courses[1].name, 'Software Engineering');

    const sampleCourseHtml = `
        <h1>Probability Theory</h1>
        <div class="teacher-info">Teacher: Karatay Assiya</div>
        <table class="user-grade">
            <tr>
                <td class="column-itemname">Register Midterm</td>
                <td class="column-grade">85.50</td>
            </tr>
            <tr>
                <td class="column-itemname">Register Endterm</td>
                <td class="column-grade">90.00</td>
            </tr>
            <tr>
                <td class="column-itemname">Register Final</td>
                <td class="column-grade">0.00</td>
            </tr>
        </table>
    `;

    const gradeInfo = lmsGrades.parseCourseUserGrades(sampleCourseHtml, 'Probability Theory');
    assert.strictEqual(gradeInfo.name, 'Probability Theory');
    assert.strictEqual(gradeInfo.teacher, 'Karatay Assiya');
    assert.strictEqual(gradeInfo.regmid, 85.5);
    assert.strictEqual(gradeInfo.regend, 90.0);
    assert.strictEqual(gradeInfo.regterm, 87.75);
    assert.strictEqual(gradeInfo.regfinal, null);
    assert.strictEqual(gradeInfo.foundRegisters, true);
});

test('server.js: standalone server handles health check and options preflight', async () => {
    const server = require('../server.js');
    await new Promise((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
    });

    const addr = server.address();
    const port = addr.port;

    try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        assert.strictEqual(res.status, 200);
        const data = await res.json();
        assert.strictEqual(data.ok, true);
        assert.strictEqual(data.status, 'healthy');

        const optRes = await fetch(`http://127.0.0.1:${port}/health`, { method: 'OPTIONS' });
        assert.strictEqual(optRes.status, 200);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});






