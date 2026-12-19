const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { deflateSync } = require('node:zlib');
const { parseHTML } = require('linkedom');
const { authorizedWebhook } = require('./helpers/http-fixtures.cjs');
const bot = require('../api/bot/index.js');
const { getMainKeyboard, handleMessage } = bot;

const parserPath = path.join(__dirname, '../extension/mydu-schedule/read-schedule.js');
const parser = fs.readFileSync(parserPath, 'utf8');
const date = '2026-12-07';

function card(start, end) {
    return `<div><div><div><p>${start}</p></div><p>${end}</p></div><button>
      <div><p>CS-P01</p><p>Программирование</p></div>
      <div><svg class="lucide-map-pin"></svg>C1.2.100</div>
      <div><svg class="lucide-book-open-text"></svg><p>Практика</p></div>
      <div><svg class="lucide-graduation-cap"></svg><p>Преподаватель А.</p></div>
    </button></div>`;
}

const monday = `<div><header><p>Понедельник</p></header>
    ${card('14:00', '14:50')}<div>Окно 1 ч 10 мин</div>${card('16:00', '16:50')}</div>`;
const tuesday = `<div><header><p>Вторник</p></header>${card('10:00', '10:50')}</div>`;

function readSchedule(markup = `<main>${monday}${tuesday}</main>`, origin = 'https://my-du.astanait.edu.kz') {
    const { document } = parseHTML(markup);
    const result = vm.runInNewContext(`${parser}\nreadMyDuSchedule();`, { document, location: { origin } });
    return JSON.parse(JSON.stringify(result));
}

test('reads each day container in the timetable and preserves repeated course codes', () => {
    const days = readSchedule();
    assert.deepEqual(days.map(day => [day.weekday, day.lessons.length]), [[0, 2], [1, 1]]);
    const [{ lessons }] = days;
    assert.deepEqual(lessons.map(({ start, end, code }) => [start, end, code]), [
        ['14:00', '14:50', 'CS-P01'], ['16:00', '16:50', 'CS-P01']
    ]);
    assert.deepEqual(lessons[0], {
        start: '14:00', end: '14:50', code: 'CS-P01', subject: 'Программирование',
        room: 'C1.2.100', type: 'Практика', teacher: 'Преподаватель А.'
    });
    assert.deepEqual(readSchedule(`<main>${card('10:00', '10:50')}</main>`), []);
    assert.deepEqual(readSchedule(monday, 'https://example.com'), []);
});

test('opens the days in the My DU week navigation and restores the day already on screen', async () => {
    const wednesday = `<div><header><p>Среда</p></header>${card('8:00', '8:50')}</div>`;
    const { document } = parseHTML(`<main><div>
        <button><p>Пн</p><p>14:00</p></button>
        <button aria-selected="true"><p>Вт</p><p>10:00</p></button>
        <button><p>Ср</p><p>8:00</p></button>
        <button><p>Чт</p><p>—</p></button>
        <button><svg class="lucide-sliders-vertical"></svg><p>1 нед.</p></button>
        </div><section>${tuesday}</section></main>`);
    const clicks = [];
    const [mondayButton, tuesdayButton, wednesdayButton] = document.querySelectorAll('main button');
    for (const [button, name, markup] of [
        [mondayButton, 'monday', monday],
        [tuesdayButton, 'tuesday', tuesday],
        [wednesdayButton, 'wednesday', wednesday]
    ]) {
        button.addEventListener('click', () => {
            clicks.push(name);
            setTimeout(() => { document.querySelector('section').innerHTML = markup; }, 20);
        });
    }

    const result = await vm.runInNewContext(`${parser}\nreadMyDuSchedule(true);`, {
        document, location: { origin: 'https://my-du.astanait.edu.kz' }, setTimeout
    });
    assert.equal(result.complete, true);
    const days = JSON.parse(JSON.stringify(result.days));
    assert.deepEqual(days.map(day => [day.weekday, day.lessons[0].start]), [[1, '10:00'], [0, '14:00'], [2, '08:00']]);
    assert.deepEqual(clicks, ['monday', 'wednesday', 'tuesday']);
});

test('test bot imports, replaces, shows and clears the selected day in the sender’s private chat', async t => {
    const environment = {
        MYDU_SCHEDULE_TEST_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'mock-token', BOT_POLLING: 'false'
    };
    const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
    t.after(() => {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    Object.assign(process.env, environment);

    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, { body }) => {
        assert.match(url, /\/(sendMessage|editMessageText|answerCallbackQuery)$/);
        sent.push({ ...JSON.parse(body), method: url.split('/').at(-1) });
        return { json: async () => ({ ok: true, result: {} }) };
    });

    const send = (text, id = 101, type = 'private') => handleMessage({ text, chat: { id, type } });
    const importDate = (date, lessons, id, type) => send(`/mydu_import ${JSON.stringify({ date, lessons })}`, id, type);
    async function tap(data, id = 101, type = 'private', from = id) {
        const req = {
            method: 'POST',
            body: { callback_query: { id: 'schedule-button', data, from: { id: from }, message: { message_id: 50, chat: { id, type } } } }
        };
        const res = { status(code) { assert.equal(code, 200); return this; }, json(result) { assert.equal(result.ok, true); } };
        await authorizedWebhook(bot, req, res);
    }
    const [{ lessons }] = readSchedule();
    await importDate(date, lessons, -100, 'supergroup');
    assert.equal(sent.length, 0);
    assert.ok(getMainKeyboard(101).keyboard.flat().some(item => item.text === '📅 Расписание'));

    await importDate(date, lessons);
    assert.match(sent.at(-1).text, /Расписание сохранено[\s\S]*2 пары/);
    await send(`/schedule ${date}`);
    assert.match(sent.at(-1).text, /14:00–14:50.*Программирование[\s\S]*16:00–16:50/);
    assert.equal(sent.at(-1).parse_mode, 'HTML');
    await send(`/week_schedule ${date}`);
    assert.match(sent.at(-1).text, /1 день/);
    await send(`/schedule ${date}`, 202);
    assert.match(sent.at(-1).text, /ещё не импортированы/);

    await importDate('2026-02-30', lessons);
    assert.match(sent.at(-1).text, /Не удалось прочитать/);
    await importDate(date, [lessons[1]]);
    await send('/schedule');
    assert.match(sent.at(-1).text, /16:00–16:50/);
    assert.doesNotMatch(sent.at(-1).text, /14:00/);
    await send('/del_schedule');
    await send('/schedule');
    assert.match(sent.at(-1).text, /Собрать неделю/);

    const encodeWeek = days => '/mydu_import z.' + deflateSync(JSON.stringify({ days })).toString('base64url');
    const week = ['07', '08', '09', '10', '11', '12'].map(day => ({ date: `2026-12-${day}`, lessons }));
    await send(encodeWeek(week));
    assert.match(sent.at(-1).text, /6 дней · 12 пар/);
    const open = sent.at(-1).reply_markup.inline_keyboard.flat().find(button => button.text === 'Открыть неделю');
    assert.ok(open);
    await tap(open.callback_data);
    assert.equal(sent.at(-1).method, 'editMessageText');
    assert.match(sent.at(-1).text, /Расписание My DU[\s\S]*Суббота, 12 декабря/);
    const saturday = sent.at(-1).reply_markup.inline_keyboard.flat().find(button => button.text === 'Сб 12');
    await tap(saturday.callback_data);
    assert.match(sent.at(-1).text, /Суббота, 12 декабря[\s\S]*Практика · Преподаватель А\./);
    assert.equal(sent.at(-1).message_id, 50);
    await tap(saturday.callback_data, 101, 'private', 202);
    assert.equal(sent.at(-1).method, 'answerCallbackQuery');
    await tap(saturday.callback_data, -100, 'supergroup');
    assert.equal(sent.at(-1).method, 'answerCallbackQuery');

    await send('/week_schedule 2026-12-09');
    assert.match(sent.at(-1).text, /Все пары My DU[\s\S]*6 дней/);
    assert.match(sent.at(-1).text, /Суббота, 12 декабря\n14:00–14:50/);
    assert.match(sent.at(-1).text, /C1\.2\.100\nПрактика · Преподаватель А\./);

    await send(encodeWeek([{ date, lessons: [lessons[0]] }, { date: '2026-12-14', lessons }]));
    assert.match(sent.at(-1).text, /Не удалось прочитать/);
    await send(`/schedule ${date}`);
    assert.match(sent.at(-1).text, /16:00–16:50/);
});
