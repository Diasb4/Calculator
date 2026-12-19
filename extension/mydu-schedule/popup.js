const form = document.getElementById('read-form');
const dateInput = document.getElementById('lesson-date');
const readButton = document.getElementById('read');
const copyButton = document.getElementById('copy');
const resetButton = document.getElementById('reset');
const weekRange = document.getElementById('week-range');
const statusMessage = document.getElementById('status');
const preview = document.getElementById('preview');
const storageKey = 'myDuScheduleDraft';
const astanaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Almaty' });
let draft;
let command = '';

function clearPreview() {
    command = '';
    copyButton.hidden = true;
    resetButton.hidden = !draft;
    preview.replaceChildren();
    statusMessage.textContent = '';
}

function mondayOf(date) {
    const monday = new Date(`${date}T00:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    return monday.toISOString().slice(0, 10);
}

function weekDate(monday, offset) {
    const day = new Date(`${monday}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + offset);
    return day.toISOString().slice(0, 10);
}

function showWeekRange() {
    const monday = selectedMonday();
    weekRange.textContent = `Неделя для импорта · ${monday} – ${weekDate(monday, 6)}`;
}

function selectedMonday() {
    return mondayOf(dateInput.value || astanaDate.format(new Date()));
}

async function renderDraft() {
    clearPreview();
    if (!draft || draft.monday !== selectedMonday()) return;
    const { days } = draft;
    const monday = draft.monday;
    const count = days.reduce((total, day) => total + day.lessons.length, 0);
    for (const { date, lessons } of days) {
        const day = document.createElement('li');
        const heading = document.createElement('strong');
        heading.textContent = date;
        const rows = document.createElement('ul');
        for (const { start, end, subject, room, type, teacher } of lessons) {
            const row = document.createElement('li');
            row.textContent = [`${start}–${end} ${subject}`, room].filter(Boolean).join(' · ');
            const details = [type, teacher].filter(Boolean).join(' · ');
            if (details) {
                const meta = document.createElement('small');
                meta.textContent = details;
                row.append(meta);
            }
            rows.append(row);
        }
        day.append(heading, rows);
        preview.append(day);
    }

    const stream = new Blob([JSON.stringify({ days })]).stream().pipeThrough(new CompressionStream('deflate'));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (draft?.days !== days || monday !== selectedMonday()) return;
    const prefix = '/mydu_import z.';
    if (Math.ceil(bytes.length * 4 / 3) + prefix.length > 4096 || days.some(day => day.lessons.length > 16)) {
        statusMessage.textContent = 'Расписание превышает лимит одного сообщения Telegram.';
        return;
    }
    const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    command = `${prefix}${encoded}`;
    copyButton.textContent = `Скопировать команду · дней: ${days.length}`;
    copyButton.hidden = false;
    const collected = draft.complete ? 'Неделя собрана' : 'Собраны видимые дни';
    statusMessage.textContent = `${collected} · дней с парами: ${days.length} · пар: ${count}`;
}

dateInput.addEventListener('input', () => {
    clearPreview();
    showWeekRange();
});

form.addEventListener('submit', async event => {
    event.preventDefault();
    clearPreview();
    statusMessage.textContent = 'Читаем открытые дни расписания My DU…';
    readButton.disabled = true;
    dateInput.disabled = true;
    resetButton.disabled = true;

    try {
        const monday = selectedMonday();
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id || !tab.url?.startsWith('https://my-du.astanait.edu.kz/')) {
            statusMessage.textContent = 'Перейдите на вкладку My DU с расписанием.';
            return;
        }
        const [{ result, error } = {}] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: readMyDuSchedule,
            args: [true]
        });
        if (error) throw new Error('Could not read the timetable');
        if (result?.error) {
            statusMessage.textContent = result.error;
            return;
        }
        if (!result?.days.length) {
            await renderDraft();
            statusMessage.textContent = 'На странице не найдено пар. Откройте день или неделю расписания My DU.';
            return;
        }

        const previous = !result.complete && draft?.monday === monday ? draft.days : [];
        const days = new Map(previous.map(day => [day.date, day]));
        for (const { weekday, lessons } of result.days) {
            const date = weekDate(monday, weekday);
            days.set(date, { date, lessons });
        }
        draft = { monday, complete: result.complete, days: Array.from(days.values()).sort((a, b) => a.date.localeCompare(b.date)) };
        await chrome.storage.session.set({ [storageKey]: draft });
        await renderDraft();
    } catch {
        statusMessage.textContent = 'Не удалось прочитать карточки расписания. Откройте нужный день в My DU и повторите.';
    } finally {
        readButton.disabled = false;
        dateInput.disabled = false;
        resetButton.disabled = false;
    }
});

resetButton.addEventListener('click', async () => {
    try {
        await chrome.storage.session.remove(storageKey);
        draft = undefined;
        clearPreview();
    } catch {
        statusMessage.textContent = 'Не удалось очистить черновик.';
    }
});

async function restoreDraft() {
    readButton.disabled = true;
    dateInput.disabled = true;
    dateInput.value = astanaDate.format(new Date());
    try {
        draft = (await chrome.storage.session.get(storageKey))[storageKey];
        if (draft) {
            dateInput.value = draft.monday;
            await renderDraft();
        }
    } catch {
        statusMessage.textContent = 'Не удалось прочитать сохранённый черновик.';
    } finally {
        showWeekRange();
        readButton.disabled = false;
        dateInput.disabled = false;
    }
}

restoreDraft();

copyButton.addEventListener('click', async () => {
    if (!command) return;
    try {
        await navigator.clipboard.writeText(command);
        statusMessage.textContent = 'Вставьте команду в личный чат с тестовым ботом GradeMaster и отправьте.';
    } catch {
        statusMessage.textContent = 'Браузер не дал записать команду в буфер. Попробуйте снова.';
    }
});
