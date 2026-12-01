// api/bot/aitu.js
const { safeErrorLabel } = require('../_lib/util.js');
// Модуль интеграции с платформой learn.astanait.edu.kz (Open edX)

const statsEngine = require('../stats/engine.js');
const { getEndOfWeek } = require('./lms.js');
const {
    getAdminChatIds,
    GAUHAR_CHAT_ID,
    isGauhar,
    esc,
    BoundedMap,
    sealSecret,
    openSecret,
    isSealed,
    hasEncryptionKey,
    hashCacheKey
} = require('../_lib/util.js');

const DEFAULT_COURSES = [
    { id: 'course-v1:AITU+PHIL01+26-27_C1_Y3', name: 'Philosophy' },
    { id: 'course-v1:AITU+Cloud101+26-27_C1_Y3', name: 'Cloud Technologies' },
    { id: 'course-v1:AITU+PM_NI_01+26-27_C1_Y3', name: 'Project Management' }
];

const MAX_SUBSCRIBERS_LIMIT = parseInt(process.env.AITU_MAX_SUBSCRIBERS_LIMIT || process.env.LEARN_MAX_SUBSCRIBERS_LIMIT || '70', 10);
const userSessionsMemory = new BoundedMap(5000);
const quizSubscribersMemory = new Set();
const quizCompletedMemory = new BoundedMap(5000);
const quizCacheMemory = new BoundedMap(2000); // cacheKey -> { timestamp, data }
const quizLastSuccessfulSnapshot = new BoundedMap(2000); // cacheKey -> { timestamp, data }
const QUIZ_CACHE_TTL_MS = 60 * 1000; // 60 секунд SWR

/**
 * Персональная сессия Learn из KV (gm:user:<id>:session), расшифрованная.
 * Значение, сохранённое ещё в открытом виде, перешифровывается на месте (TTL сохраняется).
 */
async function readKvUserSession(strId) {
    const key = `gm:user:${strId}:session`;
    const raw = await statsEngine.kvCommand(['GET', key]);
    if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
    const clean = openSecret(raw.trim());
    if (!clean) return null;
    if (!isSealed(raw) && hasEncryptionKey()) {
        try {
            statsEngine.kvCommand(['SET', key, sealSecret(clean), 'KEEPTTL']).catch(() => { });
        } catch (err) {
            console.warn('readKvUserSession: re-seal skipped:', safeErrorLabel(err));
        }
    }
    return clean;
}

/**
 * Сессия Learn администратора (или указанного чата) для общих проверок квизов:
 * 1. Память процесса / KV
 * 2. process.env.AITU_SESSION_ID
 */
async function getStoredSession(targetChatId) {
    const id = String(targetChatId || getAdminChatIds()[0] || '').trim();
    if (id.startsWith('-')) return null;
    if (id) {
        if (userSessionsMemory.has(id)) {
            return userSessionsMemory.get(id);
        }
        try {
            const sid = await readKvUserSession(id);
            if (sid) return sid;
        } catch (err) {
            console.warn(`getStoredSession error for ${id}:`, safeErrorLabel(err));
        }
    }
    return (process.env.AITU_SESSION_ID || '').trim() || null;
}

/**
 * Получить сохраненную сессию для конкретного пользователя:
 * 1. Из памяти процесса userSessionsMemory
 * 2. Из KV по ключу gm:user:${chatId}:session
 * 3. Если это администратор — process.env.AITU_SESSION_ID
 */
async function getUserSession(chatId) {
    if (!chatId) return getStoredSession();
    const strId = String(chatId).trim();
    if (strId.startsWith('-')) return null;

    if (userSessionsMemory.has(strId)) {
        return userSessionsMemory.get(strId);
    }

    try {
        const sid = await readKvUserSession(strId);
        if (sid) {
            userSessionsMemory.set(strId, sid);
            quizSubscribersMemory.add(strId);
            return sid;
        }
    } catch (err) {
        console.warn(`getUserSession error for ${strId}:`, safeErrorLabel(err));
    }

    if (getAdminChatIds().includes(strId)) {
        return (process.env.AITU_SESSION_ID || '').trim() || null;
    }

    return null;
}

/**
 * Проверить, не превышен ли лимит подписчиков (55 человек)
 */
async function canUserSubscribe(chatId) {
    const strId = String(chatId).trim();
    const adminIds = getAdminChatIds();
    if (adminIds.includes(strId)) {
        return { allowed: true, currentCount: 0, limit: MAX_SUBSCRIBERS_LIMIT, isExisting: true };
    }

    const existing = await getUserSession(strId);
    if (existing) {
        return { allowed: true, currentCount: quizSubscribersMemory.size, limit: MAX_SUBSCRIBERS_LIMIT, isExisting: true };
    }

    const subscribers = (await getAllQuizUsers()).filter(id => !adminIds.includes(id));
    const currentCount = subscribers.length;

    if (currentCount >= MAX_SUBSCRIBERS_LIMIT) {
        return {
            allowed: false,
            currentCount,
            limit: MAX_SUBSCRIBERS_LIMIT,
            isExisting: false,
            message: `⚠️ <b>Достигнут лимит активных пользователей (${currentCount}/${MAX_SUBSCRIBERS_LIMIT}).</b>\n` +
                `Для обеспечения высокой скорости и стабильности приём новых подписчиков временно приостановлен.`
        };
    }

    return { allowed: true, currentCount, limit: MAX_SUBSCRIBERS_LIMIT, isExisting: false };
}

/**
 * Сохранить персональную сессию пользователя
 */
async function saveUserSession(chatId, sessionId) {
    if (!chatId || !sessionId) return false;
    const strId = String(chatId).trim();
    if (strId.startsWith('-')) return false;
    const cleanSid = String(sessionId).trim();
    const sealed = sealSecret(cleanSid);

    userSessionsMemory.set(strId, cleanSid);
    quizSubscribersMemory.add(strId);

    try {
        if (typeof statsEngine.kvCommand === 'function') {
            await statsEngine.kvCommand(['SET', `gm:user:${strId}:session`, sealed, 'EX', 2592000]);
            await statsEngine.kvCommand(['SADD', 'gm:quiz_subscribers', strId]);
        }
    } catch (err) {
        console.warn(`saveUserSession Redis error for ${strId}:`, safeErrorLabel(err));
    }

    return true;
}

/**
 * Удалить персональную сессию пользователя (отписка)
 */
async function deleteUserSession(chatId) {
    if (!chatId) return false;
    const strId = String(chatId).trim();

    userSessionsMemory.delete(strId);
    quizSubscribersMemory.delete(strId);
    quizCompletedMemory.delete(strId);

    try {
        if (typeof statsEngine.kvCommand === 'function') {
            await statsEngine.kvCommand(['DEL', `gm:user:${strId}:session`]);
            await statsEngine.kvCommand(['DEL', `gm:user:${strId}:quiz_completed`]);
            await statsEngine.kvCommand(['DEL', `gm:user:${strId}:completed`]);
            await statsEngine.kvCommand(['SREM', 'gm:quiz_subscribers', strId]);
        }
    } catch (err) {
        console.warn(`deleteUserSession Redis error for ${strId}:`, safeErrorLabel(err));
    }

    return true;
}

/**
 * Получить список ID сданных студентом квизов Learn
 */
async function getUserCompletedQuizzes(chatId) {
    if (!chatId) return new Set();
    const strId = String(chatId).trim();
    const result = new Set(quizCompletedMemory.get(strId) || []);

    try {
        if (typeof statsEngine.kvCommand === 'function') {
            const redisMembers = await statsEngine.kvCommand(['SMEMBERS', `gm:user:${strId}:quiz_completed`]);
            if (Array.isArray(redisMembers)) {
                for (const m of redisMembers) {
                    if (m) result.add(String(m).trim());
                }
            }
        }
    } catch (err) {
        console.warn(`getUserCompletedQuizzes Redis error for ${strId}:`, safeErrorLabel(err));
    }
    return result;
}

/**
 * Отметить квиз Learn как сданный
 */
async function markQuizCompleted(chatId, blockId) {
    if (!chatId || !blockId) return false;
    const strId = String(chatId).trim();
    const cleanId = String(blockId).trim();

    if (!quizCompletedMemory.has(strId)) {
        quizCompletedMemory.set(strId, new Set());
    }
    quizCompletedMemory.get(strId).add(cleanId);

    try {
        if (typeof statsEngine.kvCommand === 'function') {
            await statsEngine.kvCommand(['SADD', `gm:user:${strId}:quiz_completed`, cleanId]);
        }
    } catch (err) {
        console.warn(`markQuizCompleted Redis error for ${strId}:`, safeErrorLabel(err));
    }
    return true;
}

/**
 * Отметить сразу несколько квизов Learn как сданные (массовая отметка)
 */
async function markAllQuizzesCompleted(chatId, blockIds = []) {
    if (!chatId || !Array.isArray(blockIds) || blockIds.length === 0) return 0;
    const strId = String(chatId).trim();
    if (!quizCompletedMemory.has(strId)) {
        quizCompletedMemory.set(strId, new Set());
    }
    const cleanIds = blockIds.map(id => String(id).trim()).filter(Boolean);
    for (const id of cleanIds) {
        quizCompletedMemory.get(strId).add(id);
    }
    try {
        if (typeof statsEngine.kvCommand === 'function' && cleanIds.length > 0) {
            await statsEngine.kvCommand(['SADD', `gm:user:${strId}:quiz_completed`, ...cleanIds]);
        }
    } catch (err) {
        console.warn(`markAllQuizzesCompleted Redis error for ${strId}:`, safeErrorLabel(err));
    }
    return cleanIds.length;
}

/**
 * Снять отметку сданного с квиза Learn (вернуть в активные)
 */
async function unmarkQuizCompleted(chatId, blockId) {
    if (!chatId || !blockId) return false;
    const strId = String(chatId).trim();
    const cleanId = String(blockId).trim();

    if (quizCompletedMemory.has(strId)) {
        quizCompletedMemory.get(strId).delete(cleanId);
    }

    try {
        if (typeof statsEngine.kvCommand === 'function') {
            await statsEngine.kvCommand(['SREM', `gm:user:${strId}:quiz_completed`, cleanId]);
        }
    } catch (err) {
        console.warn(`unmarkQuizCompleted Redis error for ${strId}:`, safeErrorLabel(err));
    }
    return true;
}

/**
 * Очистить все отметки сданных квизов
 */
async function clearUserCompletedQuizzes(chatId) {
    if (!chatId) return false;
    const strId = String(chatId).trim();
    quizCompletedMemory.delete(strId);
    try {
        if (typeof statsEngine.kvCommand === 'function') {
            await statsEngine.kvCommand(['DEL', `gm:user:${strId}:quiz_completed`]);
        }
    } catch {}
    return true;
}

/**
 * Получить список всех пользователей, подписанных на напоминания по квизам
 */
async function getAllQuizUsers() {
    const users = new Set(quizSubscribersMemory);

    try {
        if (typeof statsEngine.kvCommand === 'function') {
            const redisMembers = await statsEngine.kvCommand(['SMEMBERS', 'gm:quiz_subscribers']);
            if (Array.isArray(redisMembers)) {
                for (const m of redisMembers) {
                    if (m) users.add(String(m).trim());
                }
            }
        }
    } catch (err) {
        console.warn('getAllQuizUsers Redis error:', safeErrorLabel(err));
    }

    const rawAdminIds = (process.env.ADMIN_CHAT_ID || process.env.TELEGRAM_CHAT_ID || '').trim();
    const adminIds = rawAdminIds ? rawAdminIds.split(/[,\s;]+/).map(s => s.trim()).filter(Boolean) : [];
    for (const adm of adminIds) {
        users.add(adm);
    }

    return Array.from(users).filter(id => id && !id.startsWith('-'));
}

/**
 * Получить квизы для конкретного пользователя (по chatId)
 */
async function getUpcomingQuizzesForUser(chatId, forceRefresh = false) {
    const sid = await getUserSession(chatId);
    let res;
    if (sid) {
        res = await module.exports.getUpcomingQuizzes(sid, forceRefresh);
    } else {
        const adminIds = getAdminChatIds();
        if (!chatId || adminIds.includes(String(chatId).trim())) {
            const globalSid = await getStoredSession();
            res = globalSid ? await module.exports.getUpcomingQuizzes(globalSid, forceRefresh) : await module.exports.getUpcomingQuizzes(undefined, forceRefresh);
        } else {
            return {
                ok: false,
                error: 'Сессия learn.astanait.edu.kz не подключена. Отправьте боту команду /set_cookie ВАШ_SESSION_ID.',
                sessionExpired: true,
                quizzes: []
            };
        }
    }

    if (res && res.ok && res.quizzes) {
        const completedSet = await getUserCompletedQuizzes(chatId);
        const completedList = Array.from(completedSet);
        for (const q of res.quizzes) {
            const bId = String(q.blockId || '');
            const id = String(q.id || '');
            const shortId = String(q.shortId || '');
            if (completedSet.has(bId) || completedSet.has(id) || completedSet.has(shortId) ||
                completedList.some(cId => (bId && (bId.startsWith(cId) || bId.includes(cId))) || (id && id.startsWith(cId)) || (shortId && shortId.startsWith(cId)))) {
                q.isCompleted = true;
            }
        }
        res.activeQuizzes = res.quizzes.filter(q => !q.isPast && !q.isCompleted);
        res.completedQuizzes = res.quizzes.filter(q => q.isCompleted);
        res.completedCount = res.completedQuizzes.length;
        res.pendingCount = res.activeQuizzes.length;
    }
    return res;
}

function getCalendarDayDiff(targetDate, nowDate = new Date()) {
    try {
        const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty', year: 'numeric', month: '2-digit', day: '2-digit' });
        const [nowY, nowM, nowD] = fmt.format(nowDate).split('-').map(Number);
        const [targetY, targetM, targetD] = fmt.format(targetDate).split('-').map(Number);

        const nowUtc = Date.UTC(nowY, nowM - 1, nowD);
        const targetUtc = Date.UTC(targetY, targetM - 1, targetD);

        return Math.round((targetUtc - nowUtc) / (24 * 60 * 60 * 1000));
    } catch {
        const diffMs = targetDate.getTime() - nowDate.getTime();
        return Math.floor(diffMs / (24 * 60 * 60 * 1000));
    }
}

/**
 * Получить список предстоящих квизов из курсов learn.astanait.edu.kz
 * @param {string} [sessionId] - Cookie sessionid пользователя (если не указан, извлекается из персистентного хранилища)
 * @param {boolean} [forceRefresh=false] - Игнорировать кэш и запросить свежие данные
 * @returns {Promise<{ ok: boolean, error?: string, sessionExpired?: boolean, quizzes: Array, isStale?: boolean, staleTimestamp?: number }>}
 */
async function getUpcomingQuizzes(sessionId, forceRefresh = false) {
    let sid = (sessionId || '').trim();
    if (!sid) {
        sid = (await getStoredSession()) || '';
    }

    if (!sid) {
        return {
            ok: false,
            error: 'Сессия learn.astanait.edu.kz не настроена. Отправьте боту команду /set_cookie ВАШ_SESSION_ID.',
            sessionExpired: true,
            quizzes: []
        };
    }

    const cacheKey = hashCacheKey(sid);

    if (!forceRefresh && quizCacheMemory.has(cacheKey)) {
        const cached = quizCacheMemory.get(cacheKey);
        if (Date.now() - cached.timestamp < QUIZ_CACHE_TTL_MS) {
            return JSON.parse(JSON.stringify(cached.data));
        }
    }

    const headers = {
        'Cookie': `sessionid=${sid}; openedx-language-preference=ru`,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    };

    let coursesToScan = [...DEFAULT_COURSES];

    try {
        // 1. Пытаемся получить список активных курсов с дашборда
        try {
            const dashRes = await fetch('https://learn.astanait.edu.kz/dashboard', {
                headers,
                redirect: 'manual',
                signal: AbortSignal.timeout(6000)
            });

            if (dashRes.status === 302 || dashRes.status === 401 || dashRes.status === 403) {
                const loc = dashRes.headers.get('location') || '';
                if (loc.includes('login') || dashRes.status === 401 || dashRes.status === 403) {
                    return {
                        ok: false,
                        error: 'Сессия learn.astanait.edu.kz устарела (требуется повторный вход через Microsoft SSO).',
                        sessionExpired: true,
                        quizzes: []
                    };
                }
            }

            if (dashRes.status >= 500) {
                if (quizLastSuccessfulSnapshot.has(cacheKey)) {
                    const snap = quizLastSuccessfulSnapshot.get(cacheKey);
                    return {
                        ...JSON.parse(JSON.stringify(snap.data)),
                        isStale: true,
                        staleTimestamp: snap.timestamp
                    };
                }
            }

            if (dashRes.ok) {
                const dashHtml = await dashRes.text();
                const courseMatches = [...dashHtml.matchAll(/href="[^"]*\/courses\/([^"\/]+)\/course\/"/g)];
                const activeCourseIds = new Set();
                for (const m of courseMatches) {
                    const cId = m[1];
                    // Фильтруем курсы: берем только текущий учебный год 26-27 (чтобы не парсить архивные прошлые курсы)
                    if (cId && /^[A-Za-z0-9:+_.-]{1,128}$/.test(cId) && !cId.includes('..') && cId.includes('26-27')) {
                        activeCourseIds.add(cId);
                    }
                }

                if (activeCourseIds.size > 0) {
                    coursesToScan = Array.from(activeCourseIds).map(cId => {
                        const existing = DEFAULT_COURSES.find(c => c.id === cId);
                        const cleanName = cId.replace(/^course-v1:AITU\+/, '').replace(/\+.*$/, '').replace(/_.*$/, '');
                        return {
                            id: cId,
                            name: existing ? existing.name : cleanName
                        };
                    });
                }
            }
        } catch (err) {
            console.warn('Dashboard fetch error, using default courses:', safeErrorLabel(err));
        }

        const allQuizzes = [];
        const now = new Date();

        // 2. Сканируем курсы параллельно
        const fetchPromises = coursesToScan.map(async (course) => {
            try {
                if (!course || typeof course.id !== 'string' || !/^[A-Za-z0-9:+_.-]{1,128}$/.test(course.id) || course.id.includes('..')) {
                    return;
                }
                const courseUrl = `https://learn.astanait.edu.kz/courses/${course.id}/course/`;
                const res = await fetch(courseUrl, {
                    headers,
                    redirect: 'manual',
                    signal: AbortSignal.timeout(7000)
                });

                if (!res.ok) return;

                const html = await res.text();
                const blockRegex = /<a[^>]*outline-button[^>]*id="([^"]+)"[\s\S]*?<h4[^>]*class="subsection-title">([\s\S]*?)<\/h4>([\s\S]*?)<\/a>/gi;
                let match;

                while ((match = blockRegex.exec(html)) !== null) {
                    const blockId = match[1];
                    if (!blockId || !/^[A-Za-z0-9:@_+.-]{1,256}$/.test(blockId) || blockId.includes('..')) continue;
                    const rawTitle = match[2].replace(/\s+/g, ' ').trim();
                    const detailsHtml = match[3];

                    const dateMatch = detailsHtml.match(/data-datetime="([^"]+)"/);
                    const descMatch = detailsHtml.match(/data-string="([^"]+)"/);

                    const isQuiz = /quiz|квиз|тест|test|assignment|final|midterm/i.test(rawTitle) ||
                                   (descMatch && /quiz|квиз|до/i.test(descMatch[1]));

                    const isAutoCompleted = /complete-checkmark|fa-check|icon-check|\bcomplete\b/i.test(match[0]) ||
                                            /completed|завершено|выполнено|сдано/i.test(detailsHtml);

                    if (dateMatch) {
                        const dueUtc = new Date(dateMatch[1]);
                        const diffMs = dueUtc.getTime() - now.getTime();
                        const diffMinutes = Math.round(diffMs / (1000 * 60));
                        const diffHours = Number((diffMs / (1000 * 60 * 60)).toFixed(1));
                        const diffDays = getCalendarDayDiff(dueUtc, now);
                        const isPast = diffMs < 0;
                        const isCriticalHour = !isPast && diffMinutes > 0 && diffMinutes <= 75;

                        const shortBlockId = blockId.includes('@') ? blockId.split('@').pop() : blockId;
                        allQuizzes.push({
                            id: shortBlockId,
                            shortId: shortBlockId,
                            courseId: course.id,
                            courseName: course.name,
                            title: rawTitle,
                            blockId,
                            link: `https://learn.astanait.edu.kz/courses/${course.id}/jump_to/${blockId}`,
                            dueDate: dueUtc.toISOString(),
                            dueString: descMatch ? descMatch[1] : null,
                            diffMinutes,
                            diffHours,
                            diffDays,
                            isPast,
                            isCriticalHour,
                            isQuiz,
                            isCompleted: Boolean(isAutoCompleted)
                        });
                    }
                }
            } catch (err) {
                console.error(`Ошибка проверки курса ${course.id}:`, safeErrorLabel(err));
            }
        });

        await Promise.all(fetchPromises);

        // Сортируем: сначала ближайшие предстоящие, затем прошедшие
        allQuizzes.sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));

        const data = {
            ok: true,
            sessionExpired: false,
            quizzes: allQuizzes
        };

        quizCacheMemory.set(cacheKey, { timestamp: Date.now(), data });
        quizLastSuccessfulSnapshot.set(cacheKey, { timestamp: Date.now(), data });

        return JSON.parse(JSON.stringify(data));
    } catch (err) {
        if (quizLastSuccessfulSnapshot.has(cacheKey)) {
            const snap = quizLastSuccessfulSnapshot.get(cacheKey);
            return {
                ...JSON.parse(JSON.stringify(snap.data)),
                isStale: true,
                staleTimestamp: snap.timestamp
            };
        }
        return {
            ok: false,
            error: 'Не удалось получить квизы. Попробуйте позже.',
            sessionExpired: false,
            quizzes: []
        };
    }
}

/**
 * Красиво отформатировать список квизов для Telegram (HTML)
 * @param {Object} result
 * @param {boolean} [isGauharUser=false]
 * @param {boolean} [showCompletedOnly=false]
 * @param {'week'|'all'} [viewMode='week'] - Режим отображения: 'week' (текущая неделя) или 'all' (весь семестр)
 * @param {string|null} [targetCourse=null] - Фильтр по названию/ID предмета
 */
function formatQuizzesMessage(result, isGauharUser = false, showCompletedOnly = false, viewMode = 'week', targetCourse = null) {
    if (!result || !result.ok) {
        if (result?.sessionExpired) {
            if (isGauharUser) {
                return `⚠️ <b>Гаухар, твоя сессия learn.astanait.edu.kz истекла!</b> 😱\n\n` +
                       `Спокойно, без паники: войди в <a href="https://learn.astanait.edu.kz">learn.astanait.edu.kz</a> через Microsoft SSO, скопируй cookie <code>sessionid</code> и отправь боту:\n<code>/set_cookie ТВОЙ_SESSION_ID</code>\n\n` +
                       `🧠 <i>Иначе бот не сможет спасать тебя от забытых дедлайнов!</i>`;
            }
            return `⚠️ <b>Сессия learn.astanait.edu.kz истекла!</b>\n\n` +
                   `Пожалуйста, войдите в <a href="https://learn.astanait.edu.kz">learn.astanait.edu.kz</a> через Microsoft SSO, скопируйте cookie <code>sessionid</code> и отправьте боту команду:\n<code>/set_cookie ВАШ_SESSION_ID</code>\n\n` +
                   `💡 <i>Сессия будет автоматически сохранена в Telegram storage, и утренние напоминания продолжат работать без сбоев.</i>`;
        }
        return `❌ <b>Ошибка при проверке квизов:</b>\n${esc(result?.error || 'Неизвестная ошибка')}`;
    }

    let staleBanner = '';
    if (result.isStale) {
        const timeStr = result.staleTimestamp
            ? new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Almaty', hour: '2-digit', minute: '2-digit' }).format(new Date(result.staleTimestamp))
            : 'недавно';
        staleBanner = `⚠️ <i>Сервер Learn сейчас перегружен. Показана сохранённая копия квизов от ${timeStr} 📦</i>\n\n`;
    }

    if (showCompletedOnly) {
        const completed = result.completedQuizzes || (result.quizzes || []).filter(q => q.isCompleted);
        if (completed.length === 0) {
            return staleBanner + `📋 <b>Сданные квизы AITU Learn:</b>\n\n` +
                   `У вас пока нет отмеченных сданных квизов.\n` +
                   `Если вы прошли тест, но он ещё отображается, нажмите кнопку «✅ Отметить сданное».`;
        }
        let compText = staleBanner + `📋 <b>Ваши сданные квизы Learn (${completed.length}):</b>\n\n`;
        for (const item of completed) {
            compText += `✅ <b>${esc(item.courseName)}</b>\n` +
                        `• <a href="${esc(item.link)}">${esc(item.title)}</a>\n\n`;
        }
        compText += `<i>💡 Эти квизы скрыты из напоминаний и утренней сводки. Чтобы вернуть квиз в активные, выберите его в меню ниже.</i>`;
        return compText;
    }

    let upcoming = (result.activeQuizzes !== undefined)
        ? result.activeQuizzes
        : (result.quizzes || []).filter(q => !q.isPast && !q.isCompleted);
    const past = (result.quizzes || []).filter(q => q.isPast);

    if (targetCourse) {
        const cleanTarget = String(targetCourse).trim().toLowerCase();
        upcoming = upcoming.filter(q =>
            (q.courseName && q.courseName.toLowerCase().includes(cleanTarget)) ||
            (q.courseId && q.courseId.toLowerCase().includes(cleanTarget))
        );
    }

    if (upcoming.length === 0 && (!past.length || targetCourse)) {
        if (targetCourse) {
            return staleBanner + `ℹ️ <b>По предмету «${esc(targetCourse)}» активных квизов не найдено!</b> 🥳`;
        }
        if (result.completedCount && result.completedCount > 0) {
            return isGauharUser
                ? staleBanner + `🎉 <b>Гаухар, все квизы сданы!</b> 🥳\nТы закрыла все квизы (сдано: <b>${result.completedCount}</b>)! Бот больше не потревожит тебя по ним. Можешь спокойно отдыхать! ☕✨`
                : staleBanner + `🎉 <b>Все квизы в AITU Learn сданы!</b>\nВы отметили сданными все квизы (всего: <b>${result.completedCount}</b>). Бот исключил их из напоминаний. 👏`;
        }
        if (isGauharUser) {
            return staleBanner + `ℹ️ <b>Гаухар, квизов и дедлайнов не найдено!</b> 🥳\n\nЛибо ты сдала абсолютно всё, либо преподаватели ещё не открыли тесты. Можешь спокойно выдохнуть!`;
        }
        return staleBanner + `ℹ️ <b>Квизы и дедлайны не найдены</b>\n\nВозможно, преподаватели еще не опубликовали даты тестов в курсах текущего семестра.`;
    }

    // Режим текущей недели (по умолчанию)
    if (viewMode === 'week' && !targetCourse) {
        const now = new Date();
        const endOfWeek = getEndOfWeek(now);
        const weekQuizzes = upcoming.filter(q => {
            if (q.isPast) return false;
            const due = new Date(q.dueDate);
            return !Number.isNaN(due.getTime()) && due >= now && due <= endOfWeek;
        });

        if (weekQuizzes.length === 0) {
            let emptyWeekMsg = isGauharUser
                ? `🎉 <b>Гаухар, на этой неделе горящих квизов нет!</b> ☕️✨\n\n` +
                  `Все ближайшие тесты запланированы уже на следующей неделе (всего в семестре: <b>${upcoming.length}</b>).\n` +
                  `Нажми кнопку ниже, чтобы заглянуть во все квизы на семестр!`
                : `🎉 <b>На этой неделе (до конца воскресенья) горящих квизов нет!</b> ☕️\n\n` +
                  `Ближайшие квизы запланированы на следующей неделе (всего в семестре: <b>${upcoming.length}</b>).\n` +
                  `Нажмите кнопку <b>«🗓 Показать весь семестр»</b> ниже, чтобы посмотреть их.`;
            if (result.completedCount && result.completedCount > 0) {
                emptyWeekMsg += `\n\n✅ <i>Сдано вами: <b>${result.completedCount}</b> квизов (скрыты из напоминаний)</i>`;
            }
            return staleBanner + emptyWeekMsg;
        }

        let msg = isGauharUser
            ? `📅 <b>Квизы и дедлайны для Гаухар (на эту неделю)</b> 🧠\n<i>(Смотри внимательно и ничего не откладывай!)</i>\n\n`
            : `📅 <b>Квизы learn.astanait.edu.kz на эту неделю:</b>\n\n`;

        const dayGroups = new Map();
        for (const item of weekQuizzes) {
            const dateObj = new Date(item.dueDate);
            const dayName = new Intl.DateTimeFormat('ru-RU', {
                timeZone: 'Asia/Almaty',
                weekday: 'short',
                day: 'numeric',
                month: 'short'
            }).format(dateObj);
            const capDay = dayName.charAt(0).toUpperCase() + dayName.slice(1);
            if (!dayGroups.has(capDay)) dayGroups.set(capDay, []);
            dayGroups.get(capDay).push(item);
        }

        for (const [day, items] of dayGroups.entries()) {
            msg += `🗓 <b>${day}:</b>\n`;
            for (const item of items) {
                const dateObj = new Date(item.dueDate);
                const astanaTime = new Intl.DateTimeFormat('ru-RU', {
                    timeZone: 'Asia/Almaty',
                    hour: '2-digit',
                    minute: '2-digit'
                }).format(dateObj);

                let badge = '';
                if (item.diffMinutes !== undefined && item.diffMinutes <= 60 && item.diffMinutes > 0) {
                    badge = `⏰ <b>Осталось ${item.diffMinutes} мин.</b>`;
                } else if (item.diffDays <= 0) {
                    badge = '⚠️ <b>Сегодня</b>';
                } else if (item.diffDays === 1) {
                    badge = '📌 <b>Завтра</b>';
                } else {
                    badge = `⏳ через ${item.diffDays} дн.`;
                }

                msg += `📝 <b>${esc(item.courseName)}</b> — <a href="${esc(item.link)}">${esc(item.title)}</a>\n` +
                       `⏰ До <b>${astanaTime}</b> (${badge})\n\n`;
            }
        }

        if (result.completedCount && result.completedCount > 0) {
            msg += `✅ <i>Сдано вами: <b>${result.completedCount}</b> квизов (скрыты из напоминаний)</i>\n\n`;
        }

        msg += `💡 <i>Показаны квизы на эту неделю: <b>${weekQuizzes.length}</b>. Всего в семестре: <b>${upcoming.length}</b>.</i>`;
        if (isGauharUser) {
            msg += `\n💡 <i>Совет дня для Гаухар: поставь ещё три будильника ⏰ Бот на всякий случай напомнит за 1 час!</i>`;
        }
        return staleBanner + msg;
    }

    // Режим всего семестра ('all') или фильтр по курсу
    let msg = targetCourse
        ? `🔍 <b>Квизы по предмету: ${esc(targetCourse)}</b>\n\n`
        : (isGauharUser
            ? `📋 <b>Все квизы learn.astanait.edu.kz на семестр для Гаухар:</b> 🧠\n\n`
            : `📋 <b>Все квизы learn.astanait.edu.kz на семестр:</b>\n\n`);

    if (upcoming.length > 0) {
        msg += `🟢 <b>Предстоящие дедлайны:</b>\n`;
        const displayLimit = 15;
        const displayItems = upcoming.slice(0, displayLimit);
        for (const item of displayItems) {
            const dateObj = new Date(item.dueDate);
            const astanaTime = new Intl.DateTimeFormat('ru-RU', {
                timeZone: 'Asia/Almaty',
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit'
            }).format(dateObj);

            let remainingText = '';
            if (item.diffMinutes !== undefined && item.diffMinutes <= 60 && item.diffMinutes > 0) {
                remainingText = `⏰ <b>Осталось ${item.diffMinutes} мин.</b>`;
            } else if (item.diffDays > 1) {
                remainingText = `⏳ осталось ${item.diffDays} дн.`;
            } else if (item.diffHours > 0) {
                remainingText = `⚠️ <b>осталось ${item.diffHours} ч.</b>`;
            } else {
                remainingText = `⚠️ <b>дедлайн сегодня</b>`;
            }

            msg += `\n📚 <b>${esc(item.courseName)}</b>\n` +
                   `📝 <a href="${esc(item.link)}">${esc(item.title)}</a>\n` +
                   `⏰ Дедлайн: <b>${astanaTime}</b> (${remainingText})\n`;
        }
        if (upcoming.length > displayLimit) {
            msg += `\n<i>... и ещё ${upcoming.length - displayLimit} квизов на семестр.</i>\n`;
        }
    } else {
        msg += isGauharUser
            ? `🎉 <i>Гаухар, активных квизов нет! Ты всё закрыла (или они ещё не начались). Чудеса случаются! ✨</i>\n`
            : `🎉 <i>Активных предстоящих квизов нет! Все сдано или еще не началось.</i>\n`;
    }

    if (result.completedCount && result.completedCount > 0) {
        msg += `\n✅ <i>Сдано вами: <b>${result.completedCount}</b> квизов (скрыты из напоминаний)</i>\n`;
    }

    if (past.length > 0 && !targetCourse) {
        msg += `\n──────────────\n` +
               `⚪️ <b>Прошедшие дедлайны:</b>\n`;
        for (const item of past.slice(-3)) {
            const dateObj = new Date(item.dueDate);
            const astanaTime = new Intl.DateTimeFormat('ru-RU', {
                timeZone: 'Asia/Almaty',
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit'
            }).format(dateObj);

            msg += `\n📚 ${esc(item.courseName)}\n` +
                   `📝 <a href="${esc(item.link)}">${esc(item.title)}</a>\n` +
                   `⏰ Был дедлайн: ${astanaTime} (завершён)\n`;
        }
    }

    if (isGauharUser) {
        msg += `\n💡 <i>Совет дня для Гаухар: поставь ещё три будильника ⏰ Бот на всякий случай напомнит за 1 час!</i>`;
    } else {
        msg += `\n💡 <i>Бот автоматически проверяет дедлайны каждое утро и за 1 час до окончания.</i>`;
    }
    return staleBanner + msg;
}

/**
 * Сформировать экстренное оповещение за 1 час до дедлайна с кнопкой прямого перехода
 */
function formatCriticalHourAlert(quiz, isGauharUser = false) {
    const dateObj = new Date(quiz.dueDate);
    const astanaTime = new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Asia/Almaty',
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit'
    }).format(dateObj);

    const remainingStr = (quiz.diffMinutes !== undefined && quiz.diffMinutes <= 60 && quiz.diffMinutes > 0)
        ? `<b>${quiz.diffMinutes} мин.</b>`
        : `<b>${quiz.diffHours || 1} ч.</b>`;

    let text;
    let buttonText = '🚀 Сдать квиз прямо сейчас';

    if (isGauharUser) {
        text = `⏰ <b>Горящий дедлайн: остался 1 час</b>\n\n` +
            `👩‍🎓 <b>Гаухар, мы знаем, что ты забыла!</b> 🚨\n` +
            `Если твоя память тебя опять подводит — до закрытия квиза осталось всего ${remainingStr}!\n\n` +
            `📚 <b>Курс:</b> ${esc(quiz.courseName)}\n` +
            `📝 <b>Квиз:</b> <a href="${esc(quiz.link)}">${esc(quiz.title)}</a>\n` +
            `⏰ <b>Точный дедлайн:</b> <b>${astanaTime}</b> (Алматы)\n\n` +
            `⚡️ <i>После окончания времени сдать работу будет невозможно.</i>`;
        buttonText = '🚀 Спасти оценку прямо сейчас';
    } else {
        text = `⏰ <b>Горящий дедлайн: остался 1 час</b>\n\n` +
            `⚠️ <b>Внимание:</b> до закрытия квиза на <a href="https://learn.astanait.edu.kz">learn.astanait.edu.kz</a> осталось ${remainingStr}.\n` +
            `После окончания времени попытка сгорит, сдать квиз позже будет невозможно.\n\n` +
            `📚 <b>Курс:</b> ${esc(quiz.courseName)}\n` +
            `📝 <b>Квиз:</b> <a href="${esc(quiz.link)}">${esc(quiz.title)}</a>\n` +
            `⏰ <b>Точный дедлайн:</b> <b>${astanaTime}</b> (Алматы)\n\n` +
            `⚡️ <i>Перейдите по ссылке ниже и сдайте работу вовремя.</i>`;
    }

    const replyMarkup = {
        inline_keyboard: [
            [
                { text: buttonText, url: quiz.link }
            ]
        ]
    };

    return { text, replyMarkup };
}

module.exports = {
    getUpcomingQuizzes,
    getUpcomingQuizzesForUser,
    getUserSession,
    saveUserSession,
    deleteUserSession,
    getAllQuizUsers,
    formatQuizzesMessage,
    formatCriticalHourAlert,
    isGauhar,
    GAUHAR_CHAT_ID,
    getStoredSession,
    canUserSubscribe,
    MAX_SUBSCRIBERS_LIMIT,
    DEFAULT_COURSES,
    getUserCompletedQuizzes,
    markQuizCompleted,
    markAllQuizzesCompleted,
    unmarkQuizCompleted,
    clearUserCompletedQuizzes,
    _userSessionsMemory: userSessionsMemory,
    _quizSubscribersMemory: quizSubscribersMemory,
    _quizCompletedMemory: quizCompletedMemory,
    _quizCacheMemory: quizCacheMemory,
    _quizLastSuccessfulSnapshot: quizLastSuccessfulSnapshot
};
