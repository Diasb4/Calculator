// Chrome serializes this function and runs it in the active tab's isolated world.
function readMyDuSchedule(expandWeek = false) {
    if (location.origin !== 'https://my-du.astanait.edu.kz') return expandWeek ? { days: [], complete: false } : [];
    const weekdays = [
        ['понедельник', 'дүйсенбі', 'monday'],
        ['вторник', 'сейсенбі', 'tuesday'],
        ['среда', 'сәрсенбі', 'wednesday'],
        ['четверг', 'бейсенбі', 'thursday'],
        ['пятница', 'жұма', 'friday'],
        ['суббота', 'сенбі', 'saturday'],
        ['воскресенье', 'жексенбі', 'sunday']
    ];
    const clean = node => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const timePattern = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;
    const normalizeTime = value => timePattern.test(value) ? value.padStart(5, '0') : '';

    function readVisibleDays() {
        const days = new Map();
        for (const heading of document.querySelectorAll('p:first-child')) {
            const weekday = weekdays.findIndex(names => names.includes(clean(heading).toLowerCase()));
            if (weekday === -1) continue;
            const header = heading.parentElement;
            const day = header.parentElement;
            if (day?.firstElementChild !== header || day.closest('[hidden], [aria-hidden="true"]')) continue;

            const lessons = [];
            for (const card of day.querySelectorAll(':scope > div > button')) {
                if (!card.querySelector('.lucide-book-open-text') || card.closest('[hidden], [aria-hidden="true"]')) continue;
                const times = Array.from(card.previousElementSibling?.querySelectorAll('p') ?? [], clean);
                const [start, end] = times.map(normalizeTime);
                const [code, subject] = Array.from(card.querySelectorAll('p'), clean);
                if (times.length !== 2 || !start || !end || end <= start || !subject) {
                    throw new Error('В карточке занятия не удалось прочитать время или название.');
                }

                const detail = icon => clean(card.querySelector(icon)?.parentElement);
                lessons.push({
                    start, end, code, subject,
                    room: detail('.lucide-map-pin'),
                    type: detail('.lucide-book-open-text'),
                    teacher: detail('.lucide-graduation-cap')
                });
            }
            if (!lessons.length) continue;
            if (days.has(weekday)) throw new Error('Откройте в My DU одну неделю расписания.');
            days.set(weekday, { weekday, lessons });
        }
        return Array.from(days.values());
    }

    function readWeekNavigation() {
        const toggle = document.querySelector('main button > .lucide-sliders-vertical')?.parentElement;
        if (!toggle || toggle.closest('[hidden], [aria-hidden="true"]')) return null;
        const shortWeekdays = [
            ['пн', 'mon', 'дс'], ['вт', 'tue', 'сс'], ['ср', 'wed', 'сәр'], ['чт', 'thu', 'бс'],
            ['пт', 'fri', 'жм'], ['сб', 'sat'], ['вс', 'sun', 'жс']
        ];
        const dayButtons = new Map();
        for (const button of toggle.parentElement.querySelectorAll(':scope > button')) {
            if (button === toggle) continue;
            const [label, time] = Array.from(button.querySelectorAll(':scope > p'), clean);
            const weekday = shortWeekdays.findIndex(names => names.includes(label?.toLowerCase()));
            if (weekday === -1 || dayButtons.has(weekday)) return null;
            dayButtons.set(weekday, { button, start: normalizeTime(time) });
        }
        return dayButtons.size > 1 ? { label: clean(toggle), dayButtons } : null;
    }

    async function readWeek() {
        const visible = readVisibleDays();
        const nav = readWeekNavigation();
        if (!nav) return { days: visible, complete: false };

        const selected = Array.from(nav.dayButtons).find(([, { button }]) =>
            button.getAttribute('aria-selected') === 'true' ||
            button.classList.contains('bg-[var(--schedule-accent)]'));
        const originalDay = selected?.[0] ?? (visible.length === 1 ? visible[0].weekday : null);
        const loaded = new Map(visible.map(day => [day.weekday, day]));
        function currentButtons() {
            const current = readWeekNavigation();
            if (current?.label !== nav.label) return null;
            return current.dayButtons;
        }

        try {
            for (const [weekday, { start }] of nav.dayButtons) {
                if (!start || loaded.has(weekday)) continue;
                const target = currentButtons()?.get(weekday);
                if (!target || target.start !== start || target.button.disabled) {
                    throw new Error('Переключатель дней изменился. Откройте неделю и повторите сбор.');
                }
                target.button.click();

                const deadline = Date.now() + 4000;
                while (Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 80));
                    if (!currentButtons()) throw new Error('Неделя изменилась во время сбора.');
                    const day = readVisibleDays().find(day => day.weekday === weekday);
                    if (day?.lessons[0]?.start === start) {
                        loaded.set(weekday, day);
                        break;
                    }
                }
                if (!loaded.has(weekday)) throw new Error('My DU не показал пары одного из дней. Повторите сбор недели.');
            }
        } finally {
            if (originalDay !== null) currentButtons()?.get(originalDay)?.button.click();
        }
        return { days: Array.from(loaded.values()), complete: true };
    }

    return expandWeek
        ? readWeek().catch(error => ({ days: [], complete: false, error: error.message }))
        : readVisibleDays();
}
