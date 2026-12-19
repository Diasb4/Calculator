const { inflateSync } = require('node:zlib');
const { BoundedMap, esc } = require('../_lib/util.js');

const MYDU_SCHEDULE_BUTTON = '📅 Расписание';

const schedules = new BoundedMap(200);
const almatyDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Almaty' });
const almatyTimestamp = new Intl.DateTimeFormat('ru-KZ', {
    timeZone: 'Asia/Almaty', dateStyle: 'short', timeStyle: 'short'
});
const fullDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });
const shortDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const weekdayLabels = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const pluralRules = new Intl.PluralRules('ru');
const maxDays = 14;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const fields = { subject: 150, code: 60, room: 120, type: 70, teacher: 100 };

function isCalendarDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function mondayOf(date) {
    const monday = new Date(`${date}T00:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    return monday.toISOString().slice(0, 10);
}

function weekLabel(monday) {
    const first = new Date(`${monday}T00:00:00Z`);
    const last = new Date(first);
    last.setUTCDate(last.getUTCDate() + 6);
    const firstYear = first.getUTCFullYear();
    const lastYear = last.getUTCFullYear();
    const year = firstYear === lastYear ? lastYear : `(${firstYear}–${lastYear})`;
    return `${shortDate.format(first)} – ${shortDate.format(last)} ${year}`;
}

function dayLabel(date) {
    const formatted = fullDate.format(new Date(`${date}T00:00:00Z`));
    return formatted[0].toUpperCase() + formatted.slice(1);
}

function countLabel(count, forms) {
    return `${count} ${forms[pluralRules.select(count)] ?? forms.many}`;
}

function lessonCount(count) {
    return countLabel(count, { one: 'пара', few: 'пары', many: 'пар' });
}

function button(text, value) {
    return { text, callback_data: `mydu:${value}` };
}

function view(text, rows = [], plain = false) {
    return {
        text,
        options: { parse_mode: plain ? undefined : 'HTML', reply_markup: { inline_keyboard: rows } }
    };
}

function importHelp(monday) {
    const rows = [[{ text: 'Открыть My DU', url: 'https://my-du.astanait.edu.kz/' }]];
    if (monday) rows.push([button('‹ К расписанию', `w:${monday}`)]);
    return view('📅 <b>Расписание My DU</b>\n\n' +
        'Открой нужную неделю в My DU и нажми <b>«Собрать неделю»</b> в расширении GradeMaster. ' +
        'Проверь пары, скопируй команду и отправь её сюда.', rows);
}

function parseDay(payload, importedAt) {
    if (!isCalendarDate(payload?.date) || !Array.isArray(payload.lessons) ||
        payload.lessons.length < 1 || payload.lessons.length > 16) return null;

    const lessons = [];
    for (const input of payload.lessons) {
        if (typeof input?.start !== 'string' || typeof input.end !== 'string' ||
            !timePattern.test(input.start) || !timePattern.test(input.end) || input.end <= input.start) return null;

        const lesson = { start: input.start, end: input.end };
        for (const [field, limit] of Object.entries(fields)) {
            const value = input[field] ?? '';
            if (typeof value !== 'string' || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) return null;
            lesson[field] = value.trim();
        }
        if (!lesson.subject) return null;
        lessons.push(lesson);
    }
    lessons.sort((first, second) => first.start.localeCompare(second.start));
    return { date: payload.date, lessons, importedAt };
}

function parseImport(argument) {
    const week = argument?.startsWith('z.');
    let source = argument;
    if (week && !/^z\.[A-Za-z0-9_-]{1,4080}$/.test(argument)) return null;

    let payload;
    try {
        if (week) source = inflateSync(Buffer.from(argument.slice(2), 'base64url'), { maxOutputLength: 256 * 1024 });
        payload = JSON.parse(source);
    } catch {
        return null;
    }

    const entries = week ? payload?.days : [payload];
    if (!Array.isArray(entries) || !entries.length || entries.length > 7) return null;
    const importedAt = new Date();
    const days = entries.map(entry => parseDay(entry, importedAt));
    if (days.some(day => !day) || new Set(days.map(day => day.date)).size !== days.length) return null;
    const monday = mondayOf(days[0].date);
    if (days.some(day => mondayOf(day.date) !== monday)) return null;
    return { days, monday, week };
}

function dayView(stored, date, page = 0) {
    const schedule = stored?.get(date);
    const monday = mondayOf(date);
    const back = button('‹ К неделе', `w:${monday}`);
    if (!schedule) {
        return view(`📅 <b>${dayLabel(date)}</b>\n\nНа этот день пары ещё не импортированы.`,
            [[back, button('Как импортировать', `help:${monday}`)]]);
    }

    const pages = [''];
    for (const { start, end, subject, code, room, type, teacher } of schedule.lessons) {
        const details = [type, teacher, code].filter(Boolean).map(esc).join(' · ');
        const card = [`<code>${start}–${end}</code>  <b>${esc(subject)}</b>`, details,
            room ? `📍 ${esc(room)}` : ''].filter(Boolean).join('\n');
        const last = pages.length - 1;
        if (pages[last].length + card.length + 2 > 3300) pages.push(card);
        else pages[last] = pages[last] ? `${pages[last]}\n\n${card}` : card;
    }

    const index = Math.min(page, pages.length - 1);
    const keyboard = [];
    if (pages.length > 1) {
        const arrows = [];
        if (index > 0) arrows.push(button('‹ Предыдущие пары', `d:${date}:${index - 1}`));
        if (index + 1 < pages.length) arrows.push(button('Следующие пары ›', `d:${date}:${index + 1}`));
        keyboard.push(arrows);
    }
    keyboard.push([back]);
    const heading = `📅 <b>${dayLabel(date)}</b>\nMy DU · ${lessonCount(schedule.lessons.length)}`;
    const pageLabel = pages.length > 1 ? ` · ${index + 1}/${pages.length}` : '';
    const updated = almatyTimestamp.format(schedule.importedAt);
    return view(`${heading}${pageLabel}\n\n${pages[index]}\n\n<i>Импортировано ${updated} (Астана)</i>`, keyboard);
}

function daysInWeek(stored, monday) {
    return Array.from(stored?.values() ?? [])
        .filter(day => mondayOf(day.date) === monday)
        .sort((first, second) => first.date.localeCompare(second.date));
}

function weekView(stored, monday, today) {
    const days = daysInWeek(stored, monday);
    if (!days.length && !stored?.size) return importHelp();

    const rows = [];
    const dayButtons = [];
    const lines = days.map(day => {
        const { lessons } = day;
        const end = lessons.map(lesson => lesson.end).sort().at(-1);
        const date = new Date(`${day.date}T00:00:00Z`);
        const label = `${weekdayLabels[date.getUTCDay()]} ${date.getUTCDate()}`;
        dayButtons.push(button(label, `d:${day.date}`));
        const todayLabel = day.date === today ? ' · сегодня' : '';
        return `<b>${dayLabel(day.date)}</b>${todayLabel}\n${lessons[0].start}–${end} · ${lessonCount(lessons.length)}`;
    });
    for (let i = 0; i < dayButtons.length; i += 3) rows.push(dayButtons.slice(i, i + 3));
    rows.push(days.length
        ? [button('Сегодня', 'today'), button('Все пары', `a:${monday}`)]
        : [button('Сегодня', 'today'), button('Как импортировать', `help:${monday}`)]);

    const weeks = Array.from(new Set(Array.from(stored?.keys() ?? [], mondayOf))).sort();
    const previous = weeks.findLast(week => week < monday);
    const next = weeks.find(week => week > monday);
    const navigation = [];
    if (previous) navigation.push(button('‹ Предыдущая', `w:${previous}`));
    if (next) navigation.push(button('Следующая ›', `w:${next}`));
    if (navigation.length) rows.push(navigation);

    const total = days.reduce((sum, day) => sum + day.lessons.length, 0);
    const counts = days.length
        ? `${countLabel(days.length, { one: 'день', few: 'дня', many: 'дней' })} · ${lessonCount(total)}`
        : 'На эту неделю пары ещё не импортированы.';
    return view([`📅 <b>Расписание My DU</b>\n${weekLabel(monday)}\n${counts}`, ...lines].join('\n\n'), rows);
}

function fullWeekView(stored, monday, today) {
    const week = daysInWeek(stored, monday);
    if (!week.length) return weekView(stored, monday, today);

    const blocks = week.map(day => {
        const lessons = day.lessons.map(({ start, end, subject, room, type, teacher }) => {
            const lesson = `${start}–${end}  ${subject}${room ? ` · ${room}` : ''}`;
            const details = [type, teacher].filter(Boolean).join(' · ');
            return details ? `${lesson}\n${details}` : lesson;
        });
        return [dayLabel(day.date), ...lessons].join('\n');
    });
    const title = `📋 Все пары My DU\n${weekLabel(monday)} · ${countLabel(week.length, { one: 'день', few: 'дня', many: 'дней' })}`;
    return view([title, ...blocks].join('\n\n'), [[button('‹ К обзору недели', `w:${monday}`)]], true);
}

function preferredWeek(stored, today) {
    const current = mondayOf(today);
    const dates = Array.from(stored?.keys() ?? []);
    return dates.some(date => mondayOf(date) === current) ? current : mondayOf(dates.at(-1) ?? today);
}

function handleMyDuScheduleCallback(data, chatId) {
    const stored = schedules.get(String(chatId));
    const today = almatyDate.format(new Date());
    if (data === 'mydu:today') return dayView(stored, today);

    const match = /^mydu:(w|d|a|help):(\d{4}-\d{2}-\d{2})(?::(\d{1,2}))?$/.exec(data);
    if (!match || !isCalendarDate(match[2])) return null;
    const [, action, date, page] = match;
    if (action === 'd') return dayView(stored, date, Number(page ?? 0));
    const monday = mondayOf(date);
    if (action === 'help') return importHelp(monday);
    if (action === 'a') return { ...fullWeekView(stored, monday, today), send: true };
    return weekView(stored, monday, today);
}

// null leaves unrelated commands to the bot. An empty reply ignores group commands.
function handleMyDuScheduleCommand(text, chatId) {
    const menu = text === MYDU_SCHEDULE_BUTTON || text === 'Расписание';
    const match = menu ? [text, 'menu'] : /^\/(mydu_import|schedule|week_schedule|del_schedule)(?:\s+([\s\S]+))?$/.exec(text);
    if (!match) return null;
    if (!chatId) return '';

    const [, command, argument] = match;
    const key = String(chatId);
    if (command === 'del_schedule') {
        if (argument) return view('Чтобы удалить все импортированные дни, отправьте /del_schedule без даты.');
        schedules.delete(key);
        return view('Импортированное расписание удалено.');
    }

    if (command === 'mydu_import') {
        const imported = parseImport(argument);
        if (!imported) return view('Не удалось прочитать расписание. Скопируйте команду заново в расширении GradeMaster.');
        const days = schedules.get(key) ?? new BoundedMap(maxDays);
        for (const day of imported.days) days.set(day.date, day);
        schedules.set(key, days);
        const [day] = imported.days;
        if (!imported.week) {
            return view(`✅ <b>Расписание сохранено</b>\n${dayLabel(day.date)} · ${lessonCount(day.lessons.length)}`,
                [[button('Открыть день', `d:${day.date}`)]]);
        }

        const total = imported.days.reduce((sum, day) => sum + day.lessons.length, 0);
        const count = countLabel(imported.days.length, { one: 'день', few: 'дня', many: 'дней' });
        return view(`✅ <b>Расписание сохранено</b>\n${weekLabel(imported.monday)} · ${count} · ${lessonCount(total)}`,
            [[button('Открыть неделю', `w:${imported.monday}`), button('Сегодня', 'today')]]);
    }

    if (argument && !isCalendarDate(argument)) return view(`Укажите дату в формате /${command} ГГГГ-ММ-ДД.`);
    const stored = schedules.get(key);
    const today = almatyDate.format(new Date());
    const defaultWeek = preferredWeek(stored, today);
    if (command === 'menu') return weekView(stored, defaultWeek, today);
    if (command === 'week_schedule') {
        return fullWeekView(stored, argument ? mondayOf(argument) : defaultWeek, today);
    }
    if (argument) return dayView(stored, argument);
    const date = stored?.has(today) ? today : Array.from(stored?.keys() ?? []).at(-1);
    return date ? dayView(stored, date) : importHelp();
}

module.exports = { MYDU_SCHEDULE_BUTTON, handleMyDuScheduleCommand, handleMyDuScheduleCallback };
