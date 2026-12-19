// api/bot/index.js
// Универсальный Telegram-бот GradeMaster (@aitugrademaster_bot)
// Полноценная замена веб-сайта GradeMaster прямо в Telegram.
// Работает и как Vercel Serverless Webhook (/api/bot), и как локальный Long-Polling скрипт.

const aitu = require('./aitu.js');
const lms = require('./lms.js');
const lmsGrades = require('./lms_grades.js');
const { MYDU_SCHEDULE_BUTTON, handleMyDuScheduleCommand, handleMyDuScheduleCallback } = require('./mydu-schedule.js');
const statsEngine = require('../stats/engine.js');
const { setTimeout: delay } = require('node:timers/promises');
const { safeCompare, getBotToken, getAdminChatIds, isProduction, esc, BoundedMap } = require('../_lib/util.js');
const { callTelegram, sendText, TelegramError } = require('../_lib/telegram.js');
const { getBotSupportResponse } = require('../_lib/support.js');
const { protectApi } = require('../_lib/security.js');
const { claimTelegramUpdate } = require('../_lib/replay.js');

const WEBAPP_URL = process.env.WEBAPP_URL || 'https://calculator-not-404.vercel.app';

let botUsernameCache = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
let botIdCache = null;

async function getBotInfo() {
    const token = getBotToken();
    if (token && !botIdCache) {
        const p = token.split(':')[0];
        if (p && /^\d+$/.test(p)) botIdCache = p;
    }
    if (botUsernameCache && botIdCache) {
        return { username: botUsernameCache, id: botIdCache };
    }
    try {
        const me = await apiCall('getMe');
        if (me) {
            if (me.username) botUsernameCache = me.username;
            if (me.id) botIdCache = String(me.id);
        }
    } catch (_) { }
    return { username: botUsernameCache, id: botIdCache };
}

function _setBotInfoForTesting(info) {
    if (info && info.username !== undefined) botUsernameCache = (info.username || '').replace(/^@/, '');
    if (info && info.id !== undefined) botIdCache = info.id ? String(info.id) : null;
}

function getPrimaryAdminId() {
    return getAdminChatIds()[0] || '';
}

const ATTENDANCE_WEEKS = 10;
const ATTENDANCE_LIMIT_PERCENT = 0.30;

// Хранилище сессий пользователей (для пошаговых диалогов)
// В serverless сохраняется в памяти инстанса с TTL
const userSessions = new BoundedMap(5000);
// Хранилище списка пользователей для рассылки админа
const activeUsers = new Set();
for (const id of getAdminChatIds()) {
    activeUsers.add(id);
}

/**
 * Регистрация пользователя бота:
 * 1. Сохранение в in-memory Set (activeUsers) инстанса
 * 2. Персистентная запись в Redis Set (gm:all_users)
 */
async function recordBotUser(chatId) {
    if (!chatId) return;
    const strId = String(chatId).trim();
    if (!strId) return;

    const isNewToMemory = !activeUsers.has(strId);
    activeUsers.add(strId);

    if (isNewToMemory) {
        try {
            if (typeof statsEngine.kvCommand === 'function') {
                await statsEngine.kvCommand(['SADD', 'gm:all_users', strId]);
            }
        } catch (err) {
            console.warn(`recordBotUser Redis warning for ${strId}:`, err.message);
        }
    }
}

/**
 * Удаление пользователя из базы (если заблокировал бота или аккаунт удален)
 */
async function removeBotUser(chatId) {
    if (!chatId) return;
    const strId = String(chatId).trim();
    activeUsers.delete(strId);
    try {
        if (typeof statsEngine.kvCommand === 'function') {
            await statsEngine.kvCommand(['SREM', 'gm:all_users', strId]);
        }
    } catch (err) {
        console.warn(`removeBotUser Redis warning for ${strId}:`, err.message);
    }
}

/**
 * Получение полного объединенного списка пользователей для рассылки:
 * 1. Redis gm:all_users
 * 2. In-memory activeUsers
 * 3. Подписчики LMS Moodle (gm:lms_subscribers)
 * 4. Подписчики квизов Learn (gm:quiz_subscribers)
 * 5. Администраторы
 */
async function getAllBotUsers() {
    const users = new Set(activeUsers);

    try {
        if (typeof statsEngine.kvCommand === 'function') {
            const redisMembers = await statsEngine.kvCommand(['SMEMBERS', 'gm:all_users']);
            if (Array.isArray(redisMembers)) {
                for (const m of redisMembers) {
                    if (m) users.add(String(m).trim());
                }
            }
        }
    } catch (err) {
        console.warn('getAllBotUsers Redis warning:', err.message);
    }

    try {
        if (typeof lms.getAllLmsUsers === 'function') {
            const lmsUsers = await lms.getAllLmsUsers();
            if (Array.isArray(lmsUsers)) {
                for (const u of lmsUsers) if (u) users.add(String(u).trim());
            }
        }
    } catch (err) {
        console.warn('getAllBotUsers lms warning:', err.message);
    }

    try {
        if (typeof aitu.getAllQuizUsers === 'function') {
            const quizUsers = await aitu.getAllQuizUsers();
            if (Array.isArray(quizUsers)) {
                for (const u of quizUsers) if (u) users.add(String(u).trim());
            }
        }
    } catch (err) {
        console.warn('getAllBotUsers quiz warning:', err.message);
    }

    for (const adm of getAdminChatIds()) {
        if (adm) users.add(String(adm).trim());
    }

    return Array.from(users).filter(Boolean);
}

// Хранилище таймаута на сообщения пользователей (1 сообщение в 5 минут для NLP и фидбека)
const userRateLimits = new BoundedMap(10000); // chatId -> timestamp
const userCourseListMemory = new BoundedMap(5000); // chatId + '_lms' / '_learn' -> Array<courseName>
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000; // 5 минут

function checkRateLimit(chatId) {
    if (isAdmin(chatId)) {
        return { allowed: true };
    }
    const strId = String(chatId);
    const last = userRateLimits.get(strId);
    const now = Date.now();
    if (last && now - last < RATE_LIMIT_COOLDOWN_MS) {
        const remainingSec = Math.ceil((RATE_LIMIT_COOLDOWN_MS - (now - last)) / 1000);
        const remainingMin = Math.ceil(remainingSec / 60);
        return {
            allowed: false,
            remainingSec,
            remainingMin,
            message: `⏳ <b>Пожалуйста, подождите:</b> отправка свободных запросов и сообщений ограничена 1 раз в 5 минут.\n` +
                `Следующее сообщение можно отправить через <b>${remainingMin} мин.</b>\n\n` +
                `<i>💡 Кнопки меню и стандартные калькуляторы работают без ограничений!</i>`
        };
    }
    return { allowed: true };
}

function recordRateLimit(chatId) {
    if (isAdmin(chatId)) return;
    userRateLimits.set(String(chatId), Date.now());
}

function getSession(chatId) {
    const id = String(chatId);
    if (!userSessions.has(id)) {
        userSessions.set(id, { step: null, data: {}, lastActive: Date.now() });
    }
    const session = userSessions.get(id);
    session.lastActive = Date.now();
    return session;
}

function clearSession(chatId) {
    userSessions.delete(String(chatId));
}

/**
 * Анализ безопасности входящих сообщений от студентов
 * Выявляет ссылки на BotFather, фишинг, вредоносные токены
 */
function analyzeMessageSecurity(text) {
    if (!text || typeof text !== 'string') {
        return { hasLinks: false, isSuspicious: false, isBotFatherLink: false, foundUrls: [], warnings: [] };
    }
    const warnings = [];
    const urlRegex = /(?:https?:\/\/|tg:\/\/|t\.me\/|telegram\.me\/)[^\s<>"]+/gi;
    const foundUrls = text.match(urlRegex) || [];
    const hasLinks = foundUrls.length > 0;

    let isBotFatherLink = false;
    let isPhishingOrDangerous = false;

    for (const rawUrl of foundUrls) {
        const lower = rawUrl.toLowerCase();
        if (lower.includes('botfather')) {
            isBotFatherLink = true;
            warnings.push(`🚨 <b>Внимание:</b> Сообщение содержит ссылку на <b>@BotFather</b> (<code>${esc(rawUrl)}</code>). ` +
                `Ни в коем случае не нажимайте и не подтверждайте системные команды передачи прав (/transfer), сброса токена (/token) или удаления бота (/deletebot)!`);
        } else if (lower.includes('login') || lower.includes('auth') || lower.includes('verify') || lower.includes('token=') || lower.includes('gift') || lower.includes('airdrop') || lower.includes('boost')) {
            isPhishingOrDangerous = true;
            warnings.push(`⚠️ <b>Внимание:</b> Ссылка содержит подозрительные маркеры авторизации/розыгрыша (<code>${esc(rawUrl)}</code>). Возможно, фишинг!`);
        } else {
            warnings.push(`ℹ️ <i>В сообщении есть внешняя ссылка:</i> <code>${esc(rawUrl)}</code> <i>(будьте осторожны)</i>`);
        }
    }

    return {
        hasLinks,
        isBotFatherLink,
        isSuspicious: isBotFatherLink || isPhishingOrDangerous,
        foundUrls,
        warnings
    };
}

// Telegram API клиент

async function apiCall(method, payload = {}) {
    return callTelegram(method, payload);
}

async function rawSendMessage(chatId, text, options = {}) {
    const opts = { ...options };
    // In group chats (negative chatId), never send huge persistent reply keyboards
    if (Number(chatId) < 0 && opts.reply_markup && opts.reply_markup.keyboard) {
        delete opts.reply_markup;
    }
    return sendText(chatId, text, opts);
}

async function sendMessage(chatId, text, options = {}) {
    return rawSendMessage(chatId, text, options);
}

async function answerCallbackQuery(callbackQueryId, text = '', showAlert = false) {
    return apiCall('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert
    }).catch(() => { });
}

async function editMessageText(chatId, messageId, text, options = {}) {
    return apiCall('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...options
    }).catch(() => { });
}

function formatBroadcastContent(rawText) {
    if (!rawText) return '';
    // Поддерживаем markdown обратные кавычки `текст` -> <code>текст</code> для мгновенного копирования по тапу
    let text = rawText.replace(/`([^`]+)`/g, '<code>$1</code>');

    // Сохраняем разрешенные безопасные HTML-теги
    const tagTokens = [];

    // 1. Ссылки <a href="...">...</a>
    text = text.replace(/<a\s+(href="[^"]+")[^>]*>(.*?)<\/a>/gi, (match, href, body) => {
        const token = `___SAFE_TAG_${tagTokens.length}___`;
        tagTokens.push(`<a ${href}>${esc(body)}</a>`);
        return token;
    });

    // 2. Парные теги (b, strong, i, em, code, pre, u, s)
    const safeTags = ['b', 'strong', 'i', 'em', 'code', 'pre', 'u', 's', 'strike', 'del'];
    for (const tag of safeTags) {
        const regex = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'gi');
        text = text.replace(regex, (match, body) => {
            const token = `___SAFE_TAG_${tagTokens.length}___`;
            tagTokens.push(`<${tag}>${esc(body)}</${tag}>`);
            return token;
        });
    }

    // Экранируем весь остальной пользовательский текст (предотвращает ошибки парсинга Telegram)
    text = esc(text);

    // Восстанавливаем безопасные теги
    for (let i = 0; i < tagTokens.length; i++) {
        text = text.replace(`___SAFE_TAG_${i}___`, tagTokens[i]);
    }

    return text;
}

function isAdmin(chatId) {
    if (!chatId) return false;
    const strId = String(chatId).trim();
    if (!/^\d+$/.test(strId) || Number(strId) <= 0) return false;
    return getAdminChatIds().includes(strId);
}

// Клавиатуры и меню

function getMainKeyboard(chatId) {
    const isUserAdmin = isAdmin(chatId);
    const keyboard = [
        [{ text: 'Итоговая оценка' }, { text: 'Калькулятор GPA' }],
        [{ text: '🧮 Калькуляторы ▾' }, { text: '⚙️ Прочее ▾' }]
    ];
    if (process.env.MYDU_SCHEDULE_TEST_ENABLED === 'true' && Number(chatId) > 0) {
        keyboard.splice(1, 0, [{ text: MYDU_SCHEDULE_BUTTON }]);
    }

    if (isUserAdmin) {
        keyboard.unshift(
            [{ text: 'Панель Администратора' }, { text: '📝 Квизы AITU' }, { text: '📚 Дедлайны LMS' }]
        );
    } else {
        const strId = String(chatId);
        const hasAitu = Boolean(chatId && aitu._userSessionsMemory && aitu._userSessionsMemory.has(strId));
        const hasLms = Boolean(chatId && lms._lmsUserSessionsMemory && lms._lmsUserSessionsMemory.has(strId));
        if (hasAitu && hasLms) {
            keyboard.unshift([{ text: '📝 Мои квизы AITU' }, { text: '📚 Дедлайны LMS' }]);
        } else if (hasAitu) {
            keyboard.unshift([{ text: '📝 Мои квизы AITU' }]);
        } else if (hasLms) {
            keyboard.unshift([{ text: '📚 Дедлайны LMS' }]);
        }
    }

    return {
        keyboard,
        resize_keyboard: true
    };
}

function getCancelKeyboard() {
    return {
        keyboard: [
            [{ text: '❌ Отмена / Главное меню' }]
        ],
        resize_keyboard: true
    };
}

function getCalculatorsInlineKeyboard() {
    return {
        inline_keyboard: [
            [
                { text: '📊 Итоговая оценка', callback_data: 'wiz_total' },
                { text: '🎓 GPA триместра', callback_data: 'wiz_gpa' }
            ],
            [
                { text: '📋 Посещаемость', callback_data: 'wiz_att' },
                { text: '☕ Поддержать', callback_data: 'wiz_support' }
            ]
        ]
    };
}

// Расчёт оценок и GPA

// Конвертация процента в GPA (0 - 4.00) и буквенную оценку
function percentageToGradeInfo(percentage) {
    const p = parseFloat(percentage);
    if (isNaN(p) || p < 0 || p > 100) return null;

    if (p >= 95) return { gpa: 4.00, letter: 'A', ects: 'A', desc: 'Отлично (Excellent)', status: 'success', emoji: '💎' };
    if (p >= 90) return { gpa: 3.67, letter: 'A-', ects: 'B', desc: 'Отлично (Very Good)', status: 'success', emoji: '🌟' };
    if (p >= 85) return { gpa: 3.33, letter: 'B+', ects: 'C', desc: 'Хорошо (Good)', status: 'success', emoji: '✅' };
    if (p >= 80) return { gpa: 3.00, letter: 'B', ects: 'C', desc: 'Хорошо (Satisfactory Good)', status: 'success', emoji: '👍' };
    if (p >= 75) return { gpa: 2.67, letter: 'B-', ects: 'D', desc: 'Хорошо (Above Average)', status: 'warning', emoji: '👌' };
    if (p >= 70) return { gpa: 2.33, letter: 'C+', ects: 'D', desc: 'Удовлетворительно (Average)', status: 'warning', emoji: '⚠️' };
    if (p >= 65) return { gpa: 2.00, letter: 'C', ects: 'E', desc: 'Удовлетворительно (Fair)', status: 'warning', emoji: '⚠️' };
    if (p >= 60) return { gpa: 1.67, letter: 'C-', ects: 'E', desc: 'Удовлетворительно (Passing)', status: 'warning', emoji: '⚠️' };
    if (p >= 55) return { gpa: 1.33, letter: 'D+', ects: 'E', desc: 'Удовлетворительно (Poor)', status: 'warning', emoji: '⚠️' };
    if (p >= 50) return { gpa: 1.00, letter: 'D', ects: 'E', desc: 'Минимально зачтено (Barely Passing)', status: 'warning', emoji: '⚠️' };
    return { gpa: 0.00, letter: 'F', ects: 'F', desc: 'Неудовлетворительно / Летник', status: 'danger', emoji: '❌' };
}

// Хранилище последних выбранных едких комментариев (чтобы бот не повторялся)
const lastEvilIndices = new Map();

function pickEvil(category, options) {
    if (!Array.isArray(options) || options.length === 0) return '';
    if (options.length === 1) return options[0];
    const last = lastEvilIndices.get(category);
    let idx = Math.floor(Math.random() * options.length);
    if (idx === last) {
        idx = (idx + 1) % options.length;
    }
    lastEvilIndices.set(category, idx);
    return options[idx];
}

// Проверка, является ли ответ калькулятора ошибкой валидации ввода (а не расчётным вердиктом)
function isReportValidationError(report) {
    if (typeof report !== 'string' || !report.trim()) return true;
    return /^❌\s*(?:<b>(?:Ошибка|Введите|Укажите|Не удалось|Недостаточно)|Некорректный|Общее количество)/.test(report.trim());
}

function calcRequiredFinal(target, regScore) {
    return Math.ceil(Number(((target - regScore) / 0.4).toFixed(6)));
}

// 1. Калькулятор итоговой оценки
function calculateGradeReport(regmid, regend, finalGrade = null, isGauharUser = false) {
    const rawRm = (regmid === null || regmid === undefined) ? '' : String(regmid).trim();
    const rawRe = (regend === null || regend === undefined) ? '' : String(regend).trim();
    regmid = rawRm === '' ? NaN : Number(rawRm);
    regend = rawRe === '' ? NaN : Number(rawRe);

    if (!Number.isFinite(regmid) || !Number.isFinite(regend) || regmid < 0 || regmid > 100 || regend < 0 || regend > 100) {
        return '❌ <b>Ошибка:</b> Оценки бывают от 0 до 100, а не от минус бесконечности до небес. Ты точно студент AITU?\n<i>Пример:</i> <code>80 85</code> или <code>80 85 90</code>';
    }

    if (regmid < 25) {
        return `❌ <b>Летник без вариантов!</b> 💀\n\n` +
            `• РегМид: <b>${regmid}</b> (порог — минимум 25 баллов).\n` +
            `• Допуск к экзамену заблокирован. Кажется, кто-то пропустил пару важных лекций. Или все. Предмет отправляется на летний семестр (Retake).`;
    }
    if (regend < 25) {
        return `❌ <b>Летник без вариантов!</b> 💀\n\n` +
            `• РегЭнд: <b>${regend}</b> (порог — минимум 25 баллов).\n` +
            `• Допуск к экзамену заблокирован. Увидимся на ретейке. Предмет отправляется на летний семестр (Retake).`;
    }

    const regterm = (regmid + regend) / 2;

    if (regterm < 50) {
        return `❌ <b>Летник!</b> 🚫\n\n` +
            `• РегТерм: <b>${regterm.toFixed(2)}</b> (нужно минимум 50.00 для допуска).\n` +
            `• Допуска к экзамену нет. Даже идеальный файнал не спасёт ситуацию.`;
    }

    // Если введен файнал
    if (finalGrade !== null && finalGrade !== undefined && String(finalGrade).trim() !== '') {
        const finalVal = Number(String(finalGrade).trim());
        if (!Number.isFinite(finalVal) || finalVal < 0 || finalVal > 100) {
            return '❌ <b>Ошибка:</b> Оценка за файнал должна быть числом от 0 до 100.';
        }

        const total = (regterm * 0.6) + (finalVal * 0.4);
        const gradeInfo = percentageToGradeInfo(total);

        let verdict = '';
        if (finalVal < 25) {
            verdict = pickEvil('fail_final', [
                `❌ <b>Летник!</b> Оценка за файнал (${finalVal}) ниже порога 25 баллов. Это даже не FX, добро пожаловать на летний семестр.`,
                `❌ <b>Летник!</b> Оценка за файнал (${finalVal}) ниже порога 25 баллов. Не плачь, я только посчитал. Встретимся на ретейке!`,
                `❌ <b>Летник!</b> Оценка за файнал (${finalVal}) ниже порога 25 баллов. Формула безжалостна, зато сюжет предсказуемый.`,
                `❌ <b>Летник!</b> Оценка за файнал (${finalVal}) ниже порога 25 баллов. Профессор даже красную ручку не успел разогреть.`
            ]);
        } else if (finalVal >= 25 && finalVal < 50) {
            verdict = pickEvil('retake', [
                `⚠️ <b>Пересдача (FX / Retake)!</b> Файнал от 25 до 49 баллов. Судьба дала второй шанс — не облажайся.`,
                `⚠️ <b>Пересдача (FX / Retake)!</b> Файнал от 25 до 49 баллов. Шанс спастись ещё есть, второй раз так не повезёт.`,
                `⚠️ <b>Пересдача (FX / Retake)!</b> Файнал от 25 до 49 баллов. Готовься к пересдаче, второй шанс не резиновый.`,
                `⚠️ <b>Пересдача (FX / Retake)!</b> Файнал ${finalVal}: в шаге от бездны, но кошелёк и нервы ещё можно спасти.`
            ]);
        } else if (total < 50) {
            verdict = pickEvil('fail_total', [
                `❌ <b>Летник!</b> Итоговый балл ниже 50.00. Летний семестр гарантирован.`,
                `❌ <b>Летник!</b> Итоговый балл ниже 50.00. Даже идеальный файнал не спас. Увидимся на ретейке.`,
                `❌ <b>Летник!</b> Итоговый балл ниже 50.00. Жизнь сурова, а летник ещё суровее.`,
                `❌ <b>Летник!</b> Итог ниже 50.00. Математика безжалостна: готовь план на июнь.`
            ]);
        } else if (total >= 90) {
            verdict = '🏆 <b>Повышенная стипендия:</b> по этому предмету порог 90 баллов достигнут. Для стипендии учитываются оценки по всем предметам.\n' +
                pickEvil('high_stipend', [
                    '<i>Деканат уже подозрительно смотрит на твою ведомость.</i>',
                    '<i>Осталось не растерять этот темп на остальных курсах.</i>',
                    '<i>Кофе и бессонные ночи официально окупились.</i>'
                ]);
        } else if (total >= 70) {
            verdict = '✅ <b>Обычная стипендия:</b> по этому предмету порог 70 баллов достигнут. Для стипендии учитываются оценки по всем предметам.\n' +
                pickEvil('stipend', [
                    '<i>На доширак и кофе точно хватит.</i>',
                    '<i>Не золотая медаль, но голодным не останешься.</i>',
                    '<i>Главное — не завалить соседние курсы.</i>'
                ]);
        } else {
            verdict = '⚠️ <b>Курс успешно сдан.</b> Итоговая оценка по предмету ниже порога 70 баллов для стипендии.\n' +
                pickEvil('pass_only', [
                    '<i>Зато без летника — уже маленькая победа.</i>',
                    '<i>Стипендия машет ручкой, но зачёт в кармане.</i>',
                    '<i>На морально-волевых: ретейк прошёл мимо, и это главное.</i>'
                ]);
        }

        let gauharNote = '';
        if (isGauharUser) {
            if (finalVal >= 50 && total >= 70) {
                gauharNote = `\n\n🌟 <i>Гаухар, этот предмет закрыт! Как дела с остальными?</i>`;
            } else if (finalVal < 50) {
                gauharNote = `\n\n⚠️ <i>Гаухар, главное подготовиться к пересдаче (FX) и закрыть экзамен на 50+ баллов! 🧠</i>`;
            } else {
                gauharNote = `\n\n⚠️ <i>Гаухар, главное на экзамен не забудь прийти! Паспорт, ручку и голову возьми с собой обязательно 🧠</i>`;
            }
        }

        return `🎯 <b>Итоговый расчёт оценки:</b>\n\n` +
            `• РегТерм (60%): <b>${regterm.toFixed(2)}</b> (РМ: ${regmid}, РЭ: ${regend})\n` +
            `• Файнал (40%): <b>${finalVal}</b>\n` +
            `• Итоговый балл: <code>${total.toFixed(2)}</code> (${gradeInfo ? gradeInfo.letter + ', GPA ' + gradeInfo.gpa.toFixed(2) : ''})\n\n` +
            `${verdict}` +
            gauharNote;
    }

    // Прогноз на файнал (если файнал еще не сдан)
    const regScore = regterm * 0.6;
    const minPass = Math.max(50, calcRequiredFinal(50, regScore));
    const minRegular = calcRequiredFinal(70, regScore);
    const minHigh = calcRequiredFinal(90, regScore);

    let report = `🔮 <b>Прогноз на экзамен:</b>\n\n` +
        `• <b>Ваш РегТерм:</b> <code>${regterm.toFixed(2)}</code> (РМ: ${regmid} | РЭ: ${regend})\n\n` +
        `🎯 <i>Сколько нужно набрать на экзамене:</i>\n`;

    if (minPass > 100) {
        report += `❌ <b>Для сдачи курса (50+):</b> Невозможно (требуется более 100 баллов)\n`;
    } else {
        report += `🟢 <b>Для сдачи курса (50+):</b> минимум <b>${Math.max(50, minPass)}</b> баллов\n`;
    }

    if (minRegular > 100) {
        report += pickEvil('impossible_reg', [
            `🟡 <b>Обычная стипендия (70+):</b> Нужно больше 100 баллов. Мечтать не вредно.\n`,
            `🟡 <b>Обычная стипендия (70+):</b> Нужно больше 100 баллов. Может, взятку? Шучу... или нет.\n`
        ]);
    } else if (minRegular <= 50) {
        report += pickEvil('easy_reg', [
            `🟡 <b>Обычная стипендия (70+):</b> Достаточно набрать <b>50</b> на экзамене. В этот раз тебе повезло.\n`,
            `🟡 <b>Обычная стипендия (70+):</b> Для этого предмета достаточно <b>50</b> баллов на экзамене.\n`
        ]);
    } else {
        report += `🟡 <b>Обычная стипендия (70+):</b> минимум <b>${minRegular}</b> баллов\n`;
    }

    if (minHigh > 100) {
        report += pickEvil('impossible_high', [
            `💎 <b>Повышенная стипендия (90+):</b> Из области фантастики. Начинай молиться.\n`,
            `💎 <b>Повышенная стипендия (90+):</b> С такими оценками? Мечтать не вредно!\n`
        ]);
    } else if (minHigh <= 50) {
        report += `💎 <b>Повышенная стипендия (90+):</b> Достаточно сдать экзамен на <b>50+</b>!\n`;
    } else {
        report += `💎 <b>Повышенная стипендия (90+):</b> минимум <b>${minHigh}</b> баллов. Придётся выложиться на максимум.\n`;
    }

    let gauharNote = '';
    if (isGauharUser) {
        if (minRegular <= 70) {
            gauharNote = `\n\n🌟 <i>Гаухар, цель по этому предмету в пределах досягаемости. Удачи на экзамене!</i>`;
        } else {
            gauharNote = `\n\n⚠️ <i>Гаухар, главное на экзамен не забудь прийти! Паспорт, ручку и голову возьми с собой обязательно 🧠</i>`;
        }
    }

    report += '\n<i>Это прогноз по одному предмету. Для стипендии учитываются оценки по всем предметам.</i>' + gauharNote;
    return report;
}

// 2. Калькулятор GPA за семестр/триместр
function calculateGPAReport(inputStr, isGauharUser = false) {
    if (!inputStr || typeof inputStr !== 'string') {
        return '❌ <b>Введите оценки и кредиты!</b>\n<i>Пример:</i> <code>90 3, 85 4, 95 2</code>\n(Балл_1 Кредиты_1, Балл_2 Кредиты_2)';
    }

    const items = inputStr.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
    if (items.length === 0) {
        return '❌ <b>Не удалось распознать предметы.</b>\n<i>Пример:</i> <code>/gpa 90 3, 85 4, 95 2</code>';
    }

    const letterMap = {
        'A+': { gpa: 4.0, letter: 'A+', percent: 95, emoji: '💎' },
        'A': { gpa: 4.0, letter: 'A', percent: 95, emoji: '💎' },
        'A-': { gpa: 3.67, letter: 'A-', percent: 90, emoji: '🌟' },
        'B+': { gpa: 3.33, letter: 'B+', percent: 85, emoji: '🟢' },
        'B': { gpa: 3.0, letter: 'B', percent: 80, emoji: '🟢' },
        'B-': { gpa: 2.67, letter: 'B-', percent: 75, emoji: '🟡' },
        'C+': { gpa: 2.33, letter: 'C+', percent: 70, emoji: '🟡' },
        'C': { gpa: 2.0, letter: 'C', percent: 65, emoji: '🟠' },
        'C-': { gpa: 1.67, letter: 'C-', percent: 60, emoji: '🟠' },
        'D+': { gpa: 1.33, letter: 'D+', percent: 55, emoji: '🔴' },
        'D': { gpa: 1.0, letter: 'D', percent: 50, emoji: '🔴' },
        'FX': { gpa: 0.0, letter: 'FX', percent: 35, emoji: '❌' },
        'F': { gpa: 0.0, letter: 'F', percent: 0, emoji: '❌' },
    };

    let totalQualityPoints = 0;
    let totalCredits = 0;
    const rows = [];

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const tokens = item.split(/\s+/).filter(Boolean);

        let gradeInfo = null;
        let grade = null;
        let credits = null;

        // Parse trailing standalone numeric tokens first so single-letter course names like "C 85 3" do not collide with letterMap
        const scorePart = item.includes(':') ? item.slice(item.lastIndexOf(':') + 1).trim() : item;
        const scoreTokens = scorePart.split(/\s+/).filter(Boolean);
        const trailingNums = [];
        for (let t = scoreTokens.length - 1; t >= 0; t--) {
            if (/^-?\d+(?:\.\d+)?%?$/.test(scoreTokens[t])) {
                trailingNums.unshift(Number(scoreTokens[t].replace(/%$/, '')));
            } else {
                break;
            }
        }

        if (trailingNums.length >= 2) {
            credits = trailingNums[trailingNums.length - 1];
            grade = trailingNums[trailingNums.length - 2];
            gradeInfo = percentageToGradeInfo(grade);
        } else {
            const nums = (scorePart.match(/(?:^|[\s,;:])(-?\d+(?:\.\d+)?)(?=%?(?:$|[\s,;:]))/g) || [])
                .map(s => Number(s.replace(/^[\s,;:]+/, '')));

            if (nums.length >= 2) {
                credits = nums[nums.length - 1];
                grade = nums[nums.length - 2];
                gradeInfo = percentageToGradeInfo(grade);
            } else if (nums.length === 1) {
                // Check if a token before the credits token is a letter grade (A, B+, C, etc.)
                const candidateTokens = trailingNums.length === 1 ? scoreTokens.slice(0, -1) : tokens;
                for (let t = candidateTokens.length - 1; t >= 0; t--) {
                    const up = candidateTokens[t].toUpperCase();
                    if (letterMap[up]) {
                        gradeInfo = letterMap[up];
                        grade = gradeInfo.percent;
                        credits = nums[0];
                        break;
                    }
                }
            }
        }

        if (grade === null || credits === null || isNaN(grade) || isNaN(credits)) {
            return `❌ <b>Ошибка в предмете #${i + 1} («${esc(item)}»):</b>\nУкажите и оценку (0-100 или букву), и кредиты. Пример: <code>85 3</code> или <code>A 4</code>`;
        }

        if (grade < 0 || grade > 100) {
            return `❌ <b>Ошибка в предмете #${i + 1}:</b> Оценка должна быть от 0 до 100% (получено: ${grade}).`;
        }

        if (credits <= 0) {
            return `❌ <b>Ошибка в предмете #${i + 1}:</b> Кредиты должны быть больше 0 (получено: ${credits}).`;
        }

        if (!gradeInfo) {
            gradeInfo = percentageToGradeInfo(grade);
        }

        const qualityPoints = gradeInfo.gpa * credits;
        totalQualityPoints += qualityPoints;
        totalCredits += credits;

        rows.push({
            num: i + 1,
            grade,
            credits,
            letter: gradeInfo.letter,
            gpa: gradeInfo.gpa,
            emoji: gradeInfo.emoji
        });
    }

    if (totalCredits === 0) {
        return '❌ Общее количество кредитов равно нулю.';
    }

    const finalGPA = totalQualityPoints / totalCredits;

    let verdict = '';
    if (finalGPA >= 3.67) {
        verdict = pickEvil('gpa_high', [
            '🏆 <b>Отличный GPA за триместр!</b>',
            '🏆 <b>Потрясающий результат! Не ожидал такого от тебя.</b>',
            '🏆 <b>Впечатлил! Главное — удержи планку.</b>'
        ]);
    } else if (finalGPA >= 3.00) {
        verdict = '✅ <b>Хороший GPA за триместр.</b> Для стипендии важна оценка по каждому предмету.';
    } else if (finalGPA >= 2.00) {
        verdict = pickEvil('gpa_pass', [
            '👍 <b>Курс закрыт. Выжил — и ладно.</b>',
            '👍 <b>Едва, но выжил. Поздравляю с проходным баллом.</b>',
            '👍 <b>Сойдёт. Почти чудо, что без хвостов.</b>'
        ]);
    } else {
        verdict = pickEvil('gpa_low', [
            '⚠️ <b>Низкий GPA. Пора браться за ум, а не листать мемы.</b>',
            '⚠️ <b>Низкий GPA. Готовься жить в библиотеке в следующем триместре.</b>',
            '⚠️ <b>Низкий GPA. Стоило больше учиться, а не спать на парах.</b>'
        ]);
    }

    let msg = `📊 <b>Расчёт GPA за триместр:</b>\n\n`;
    rows.forEach(r => {
        msg += `${r.emoji} <b>Предмет ${r.num}:</b> ${r.grade}% → <b>${r.letter}</b> (${r.gpa.toFixed(2)}) | <b>${r.credits} кр.</b>\n`;
    });

    msg += `\n• <b>Всего кредитов:</b> <b>${totalCredits}</b>\n` +
        `• <b>Итоговый GPA:</b> <code>${finalGPA.toFixed(2)}</code> / 4.00\n\n` +
        `${verdict}`;

    if (isGauharUser) {
        msg += `\n\n📸 <i>Гаухар, сделай скриншот и запиши куда-нибудь, а то через 10 минут опять забудешь и будешь заново считать 😉</i>`;
    }

    return msg;
}

// 2.5. Мультипредметный трекер стипендии (РегМид, РегЭнд, Файнал)
function calculateTrackerReport(inputStr, isGauharUser = false) {
    if (!inputStr || typeof inputStr !== 'string' || !inputStr.trim()) {
        return '❌ <b>Укажите предметы с баллами за РегМид и РегЭнд!</b>\n<i>Пример:</i>\n<code>Матанализ 80 85\nАлгоритмы 75 80\nФизика 70 65</code>';
    }

    const subjects = [];

    // Поддержка формата выгрузки оценок AITU / LMS (Register Midterm -> ..., Register Endterm -> ...)
    if (/Register\s*Midterm/i.test(inputStr)) {
        const allLines = inputStr.split(/\r?\n/);
        const rmIndices = [];

        for (let i = 0; i < allLines.length; i++) {
            if (/Register\s*Midterm/i.test(allLines[i])) rmIndices.push(i);
        }

        const registerLineRegex = /Register\s*(?:Midterm|Endterm|Term|Final)/i;
        const blocks = [];
        for (let k = 0; k < rmIndices.length; k++) {
            let start = 0;
            if (k > 0) {
                start = rmIndices[k - 1] + 1;
                for (let j = rmIndices[k] - 1; j > rmIndices[k - 1]; j--) {
                    if (registerLineRegex.test(allLines[j])) {
                        start = j + 1;
                        break;
                    }
                }
            }
            let end = allLines.length;
            if (k < rmIndices.length - 1) {
                end = rmIndices[k + 1];
                for (let j = rmIndices[k + 1] - 1; j > rmIndices[k]; j--) {
                    if (registerLineRegex.test(allLines[j])) {
                        end = j + 1;
                        break;
                    }
                }
            }
            blocks.push(allLines.slice(start, end).join('\n'));
        }

        for (const block of blocks) {
            const rmMatch = block.match(/Register\s*Midterm\s*[-–—>:\s]+(-?\d+(?:\.\d+)?)/i);
            const reMatch = block.match(/Register\s*Endterm\s*[-–—>:\s]+(-?\d+(?:\.\d+)?)/i);
            if (!rmMatch && !reMatch) continue;

            const teacherMatch = block.match(/Teacher\s*[:\-]\s*([^\r\n]+)/i);
            const teacher = teacherMatch ? teacherMatch[1].trim() : '';

            const lines = block.split(/\r?\n/).map(s => s.trim());
            let name = '';
            const teacherIdx = lines.findIndex(l => /^Teacher\s*:/i.test(l));
            if (teacherIdx > 0) {
                for (let i = teacherIdx - 1; i >= 0; i--) {
                    if (lines[i] && !lines[i].startsWith('/')) {
                        name = lines[i];
                        break;
                    }
                }
            }
            if (!name) {
                const rmIdx = lines.findIndex(l => /Register\s*Midterm/i.test(l));
                if (rmIdx > 0) {
                    for (let i = rmIdx - 1; i >= 0; i--) {
                        if (lines[i] && !lines[i].startsWith('/') && !lines[i].startsWith('Teacher') && !lines[i].startsWith('Attendance')) {
                            name = lines[i];
                            break;
                        }
                    }
                }
            }

            const rm = rmMatch ? parseFloat(rmMatch[1]) : 0;
            const re = reMatch ? parseFloat(reMatch[1]) : 0;
            const rfMatch = block.match(/Register\s*Final\s*[-–—>:\s]+(-?\d+(?:\.\d+)?)/i);
            const fn = (rfMatch && parseFloat(rfMatch[1]) !== 0) ? parseFloat(rfMatch[1]) : null;

            subjects.push({
                name: name ? (teacher ? `${name} (${teacher})` : name) : 'Subject',
                regmid: rm,
                regend: re,
                final: fn
            });
        }
    } else {
        const lines = inputStr.split(/[\n;]+/).map(s => s.trim()).filter(Boolean);
        if (lines.length === 0) {
            return '❌ <b>Не удалось распознать предметы.</b>\n<i>Пример:</i> <code>Матанализ 80 85, Физика 70 75</code>';
        }

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const colonIdx = line.lastIndexOf(':');
            const hasColon = colonIdx !== -1;
            const scoreSegment = hasColon ? line.slice(colonIdx + 1) : line;
            const tokenMatches = [...scoreSegment.matchAll(/(?:^|[\s,;:])(-?\d+(?:\.\d+)?)(?=$|[\s,;:])/g)];

            if (tokenMatches.length < 2) {
                return `❌ <b>Ошибка в строке #${i + 1} («${esc(line)}»):</b>\nНужно указать хотя бы 2 числа (РегМид и РегЭнд). Пример: <code>Математика 80 85</code>`;
            }

            // «Calculus 2 80 85»: одиночная цифра 1–9 перед двумя оценками — часть названия предмета,
            // а не РегМид (РегМид < 10 — это заведомо недопуск, так пишут крайне редко). Для явности можно использовать «Название: 80 85».
            const looksLikeNumberedName = !hasColon && tokenMatches.length === 3 && /^[1-9]$/.test(tokenMatches[0][1]);
            const trailingMatches = tokenMatches.length >= 3 && !looksLikeNumberedName ? tokenMatches.slice(-3) : tokenMatches.slice(-2);
            const nums = trailingMatches.map(m => Number(m[1]));
            const rm = nums[0];
            const re = nums[1];
            const fn = nums.length >= 3 ? nums[2] : null;

            let name = '';
            if (hasColon) {
                name = line.slice(0, colonIdx).trim();
            } else {
                const firstNumMatch = trailingMatches[0];
                const prefixEnd = (firstNumMatch.index || 0) + (firstNumMatch[0].length - firstNumMatch[1].length);
                name = line.slice(0, prefixEnd).replace(/[:,\-\s]+$/, '').trim();
            }
            if (!name) name = `Предмет ${i + 1}`;

            subjects.push({ name, regmid: rm, regend: re, final: fn });
        }
    }

    if (subjects.length === 0) {
        return '❌ <b>Не удалось распознать оценки за Register Midterm и Register Endterm.</b>';
    }

    // Evaluation
    let joint70 = 1.0;
    let joint90 = 1.0;
    let bottleneck = null;
    let minProb = 1.0;
    const evaluated = [];

    for (const sub of subjects) {
        const { regmid, regend, final, name } = sub;
        if (regmid < 0 || regmid > 100 || regend < 0 || regend > 100 || (final !== null && (final < 0 || final > 100))) {
            return `❌ <b>Ошибка в предмете «${esc(name)}»:</b>\nОценки должны быть в диапазоне от 0 до 100.`;
        }

        const regterm = (regmid + regend) / 2;
        const regScore = (regmid * 0.3) + (regend * 0.3);

        const isAdmitted = regmid >= 25 && regend >= 25 && regterm >= 50;
        let blockedReason = '';
        if (!isAdmitted) {
            if (regmid < 25) blockedReason = 'РМ < 25';
            else if (regend < 25) blockedReason = 'РЭ < 25';
            else blockedReason = 'РТ < 50';
        }

        let prob70 = 0.0;
        let prob90 = 0.0;
        let need70 = 50;
        let need90 = 50;
        let total = 0;

        if (!isAdmitted) {
            prob70 = 0.0;
            prob90 = 0.0;
        } else if (final !== null) {
            total = regScore + (final * 0.4);
            const passed = final >= 50 && total >= 50;
            prob70 = (passed && total >= 70) ? 1.0 : 0.0;
            prob90 = (passed && total >= 90) ? 1.0 : 0.0;
            need70 = final;
            need90 = final;
        } else {
            need70 = Math.max(50, calcRequiredFinal(70, regScore));
            need90 = Math.max(50, calcRequiredFinal(90, regScore));

            function getP(target) {
                if (target > 100) return 0.0;
                if (target <= 50) return 0.98;
                if (target <= 60) return 0.98 - ((target - 50) / 10) * 0.08;
                if (target <= 70) return 0.90 - ((target - 60) / 10) * 0.12;
                if (target <= 80) return 0.78 - ((target - 70) / 10) * 0.18;
                if (target <= 85) return 0.60 - ((target - 80) / 5) * 0.15;
                if (target <= 90) return 0.45 - ((target - 85) / 5) * 0.15;
                if (target <= 95) return 0.30 - ((target - 90) / 5) * 0.18;
                return 0.12 - ((target - 95) / 5) * 0.09;
            }

            prob70 = getP(need70);
            prob90 = getP(need90);
        }

        joint70 *= prob70;
        joint90 *= prob90;

        if (prob70 < minProb) {
            minProb = prob70;
            bottleneck = { name, isAdmitted, blockedReason, need70, prob70 };
        }

        evaluated.push({ name, regmid, regend, regterm, final, isAdmitted, blockedReason, need70, need90, total, prob70, prob90 });
    }

    const p70Pct = Math.round(joint70 * 100);
    function formatOdds(joint, key) {
        const rounded = Math.round(joint * 100);
        return rounded === 0 && evaluated.every(course => course[key] > 0) ? '&lt;1%' : `${rounded}%`;
    }

    let verdict = '';
    if (minProb === 0) {
        verdict = '❌ <b>Порог 70 баллов недостижим хотя бы по одному из введённых предметов.</b>';
    } else if (p70Pct < 45) {
        verdict = '⚠️ <b>Стипендия в зоне высокого риска!</b> Срочно бросайте все силы на подготовку к файналам.';
    } else if (p70Pct < 80) {
        verdict = '✨ <b>Хорошие шансы на стипендию!</b> Держите планку на экзаменах.';
    } else {
        verdict = '💎 <b>Высокий шанс набрать 70 баллов по всем введённым предметам.</b>';
    }

    let report = `📊 <b>Мультипредметный трекер стипендии:</b>\n\n` +
        `Предметов в расчёте: <b>${subjects.length}</b>. Модель оценивает шанс по требуемому баллу на каждом предстоящем экзамене и перемножает шансы, считая экзамены независимыми.\n\n` +
        `🎯 <b>Шанс на обычную стипендию (70+):</b> <b>${formatOdds(joint70, 'prob70')}</b>\n` +
        `🏆 <b>Шанс на повышенную (90+):</b> <b>${formatOdds(joint90, 'prob90')}</b>\n\n` +
        `${verdict}\n\n`;

    if (bottleneck && minProb < 0.95) {
        if (bottleneck.isAdmitted) {
            const bTarget = bottleneck.need70 > 100 ? 'невозможно (>100)' : `${bottleneck.need70}+ баллов`;
            report += `⚠️ <b>Критический экзамен (Bottleneck):</b> <code>${esc(bottleneck.name)}</code> — нужно <b>${bTarget}</b> на экзамене\n\n`;
        } else {
            report += `⚠️ <b>Критический предмет (Bottleneck):</b> <code>${esc(bottleneck.name)}</code> — 🚫 <b>Недопуск (${bottleneck.blockedReason})</b>\n\n`;
        }
    }

    report += `📋 <i>Детали по предметам:</i>\n`;
    evaluated.forEach((item, idx) => {
        if (!item.isAdmitted) {
            report += `❌ <b>${idx + 1}. ${esc(item.name)}:</b> РМ ${item.regmid}, РЭ ${item.regend} ➔ 🚫 <b>Недопуск (${item.blockedReason})</b>\n`;
        } else if (item.final !== null) {
            const passIcon = (item.final >= 50 && item.total >= 70) ? '✅' : (item.final < 50 ? '❌' : '⚠️');
            report += `${passIcon} <b>${idx + 1}. ${esc(item.name)}:</b> Итог: <b>${item.total.toFixed(1)}</b> (Файнал: ${item.final})${item.final < 50 ? ' [FX]' : ''}\n`;
        } else {
            const n70 = item.need70 > 100 ? '❌ >100' : `${item.need70}`;
            const n90 = item.need90 > 100 ? '—' : `${item.need90}`;
            const chance = Math.round(item.prob70 * 100);
            report += `• <b>${idx + 1}. ${esc(item.name)}:</b> РТ ${item.regterm.toFixed(1)} ➔ Нужно на файнале: <b>${n70}</b> (90+: <b>${n90}</b>) | шанс: ${chance}%\n`;
        }
    });

    if (isGauharUser) {
        report += `\n🌟 <i>Гаухар, главное перед каждым из этих экзаменов проверить студенческий и не забыть зайти в аудиторию! 🧠</i>`;
    }

    return report;
}

// 3. Калькулятор кумулятивного GPA
function calculateCumulativeGPAReport(inputStr, isGauharUser = false) {
    if (!inputStr || typeof inputStr !== 'string') {
        return '❌ <b>Введите GPA и кредиты триместров!</b>\n<i>Пример:</i> <code>3.5 15, 3.8 20, 3.2 18</code>\n(GPA_1 Кредиты_1, GPA_2 Кредиты_2)';
    }

    const items = inputStr.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
    if (items.length === 0) {
        return '❌ <b>Не удалось распознать данные.</b>\n<i>Пример:</i> <code>/cgpa 3.5 15, 3.8 20</code>';
    }

    let totalQP = 0;
    let totalCredits = 0;
    const rows = [];

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const tokens = item.split(/\s+/).filter(Boolean);
        const trailingNums = [];
        for (let t = tokens.length - 1; t >= 0; t--) {
            if (/^-?\d+(?:\.\d+)?$/.test(tokens[t])) {
                trailingNums.unshift(Number(tokens[t]));
            } else {
                break;
            }
        }
        const nums = trailingNums.length >= 2
            ? trailingNums
            : (item.match(/(?:^|[\s:;,])(-?\d+(?:\.\d+)?)(?=$|[\s:;,])/g) || []).map(s => Number(s.replace(/^[\s:;,]+/, '')));
        if (!nums || nums.length < 2) {
            return `❌ <b>Ошибка в триместре #${i + 1} («${esc(item)}»):</b>\nУкажите GPA (0.0-4.0) и кредиты. Пример: <code>3.67 18</code>`;
        }

        const credits = nums[nums.length - 1];
        const gpa = nums[nums.length - 2];

        if (isNaN(gpa) || gpa < 0 || gpa > 4.0) {
            return `❌ <b>Ошибка:</b> GPA в триместре #${i + 1} должен быть от 0.0 до 4.0 (получено: ${gpa}).`;
        }
        if (isNaN(credits) || credits <= 0) {
            return `❌ <b>Ошибка:</b> Кредиты в триместре #${i + 1} должны быть больше 0.`;
        }

        totalQP += gpa * credits;
        totalCredits += credits;
        rows.push({ num: i + 1, gpa, credits });
    }

    const cumGPA = totalCredits > 0 ? totalQP / totalCredits : 0;

    let msg = `📈 <b>Кумулятивный (общий) GPA:</b>\n\n`;
    rows.forEach(r => {
        msg += `• <b>Триместр ${r.num}:</b> GPA <b>${r.gpa.toFixed(2)}</b> × <b>${r.credits} кр.</b>\n`;
    });

    let cgpaVerdict = '';
    if (cumGPA >= 3.67) {
        cgpaVerdict = pickEvil('cgpa_high', [
            '🔥 <i>Сильный общий GPA. Красный диплом уже нервно поглядывает в твою сторону.</i>',
            '🔥 <i>Стабильный топ. Ты точно учишься в том же вузе, что и все остальные?</i>',
            '🔥 <i>Такой транскрипт можно хоть в рамку вешать — деканат одобряет.</i>'
        ]);
    } else if (cumGPA >= 3.0) {
        cgpaVerdict = pickEvil('cgpa_good', [
            '✅ <i>Крепкий средний балл. Без паники, но расслабляться на финише не стоит.</i>',
            '✅ <i>Достойная дистанция: нервные клетки и GPA пока в разумном балансе.</i>',
            '✅ <i>Уверенный результат — ещё пара сильных триместров, и будет вообще красота.</i>'
        ]);
    } else if (cumGPA >= 2.0) {
        cgpaVerdict = pickEvil('cgpa_pass', [
            '⚠️ <i>Держишься на плаву, но запас прочности тонкий. Пора подтянуть хвосты.</i>',
            '⚠️ <i>Выживание в чистом виде: диплом ещё реален, но чудо само себя не сделает.</i>',
            '⚠️ <i>GPA на грани «лишь бы закрыть». Следующий триместр лучше не сливать.</i>'
        ]);
    } else {
        cgpaVerdict = pickEvil('cgpa_low', [
            '💀 <i>Красный уровень тревоги. Самое время открыть конспекты, а не мемы.</i>',
            '💀 <i>Транскрипт подаёт сигнал SOS. Нужен срочный камбэк, пока не поздно.</i>',
            '💀 <i>Цифра суровая, но математика лечится пересдачами и трудом.</i>'
        ]);
    }

    msg += `\n• <b>Сумма кредитов за все периоды:</b> <b>${totalCredits}</b>\n` +
        `• <b>Итоговый Cumulative GPA:</b> <code>${cumGPA.toFixed(2)}</code> / 4.00\n\n${cgpaVerdict}`;

    if (isGauharUser) {
        msg += `\n\n📸 <i>Гаухар, сделай скриншот и запиши куда-нибудь, а то через 10 минут опять забудешь и будешь заново считать 😉</i>`;
    }

    return msg;
}

// 4. Калькулятор посещаемости
function calculateAttendanceReport(lessonsPerWeek, alreadyMissed = 0, isGauharUser = false) {
    const rawLessons = lessonsPerWeek === undefined || lessonsPerWeek === null ? '' : String(lessonsPerWeek).trim();
    const lessons = rawLessons === '' ? NaN : Number(rawLessons);
    if (!Number.isFinite(lessons) || lessons < 1 || lessons > 20 || !Number.isInteger(lessons)) {
        return '❌ <b>Ошибка:</b> Количество пар в неделю должно быть целым числом от 1 до 20.\n<i>Пример:</i> <code>/att 3</code> или <code>/att 3 2</code> (где 2 — уже пропущено)';
    }

    const rawMissed = (alreadyMissed === undefined || alreadyMissed === null || String(alreadyMissed).trim() === '')
        ? '0'
        : String(alreadyMissed).trim();
    const missed = Number(rawMissed);
    if (!Number.isFinite(missed) || missed < 0 || missed > 200 || !Number.isInteger(missed)) {
        return '❌ <b>Ошибка:</b> Количество пропущенных пар должно быть целым числом от 0 до 200.';
    }

    const totalLessons = lessons * ATTENDANCE_WEEKS;
    const allowedAbsences = Math.floor(totalLessons * ATTENDANCE_LIMIT_PERCENT);
    const currentPercent = totalLessons > 0 ? (missed / totalLessons) * 100 : 0;
    const remaining = allowedAbsences - missed;

    // Визуальная шкала
    let bar = '';
    const safeSlots = Math.min(10, Math.round((missed / (allowedAbsences * 1.3 || 1)) * 10));
    for (let i = 0; i < 10; i++) {
        if (i < safeSlots) {
            if (i < 4) bar += '🟢';
            else if (i < 7) bar += '🟡';
            else bar += '🔴';
        } else {
            bar += '⚪';
        }
    }

    let statusHeader = '';
    if (missed > allowedAbsences || currentPercent > 30) {
        statusHeader = pickEvil('att_danger', [
            '🚨 <b>Критический лимит превышен (недопуск к экзамену).</b>\nМеньше надо было листать мемы — автоматический летник.',
            '🚨 <b>Критический лимит превышен (недопуск к экзамену).</b>\nСиллабус стоило хотя бы открыть. Увидимся на ретейке!',
            '🚨 <b>Критический лимит превышен (недопуск к экзамену).</b>\nДаже 100 на файнале не спасёт. Летник неизбежен.'
        ]);
    } else if (currentPercent > 15 || remaining <= 1) {
        statusHeader = pickEvil('att_warning', [
            '⚠️ <b>Внимание: близко к лимиту пропусков.</b>\nОстался край — ходи на пары даже при апокалипсисе.',
            '⚠️ <b>Внимание: близко к лимиту пропусков.</b>\nЕщё один пропуск — и ретейк гарантирован. Не рискуй.',
            '⚠️ <b>Внимание: близко к лимиту пропусков.</b>\nНа грани возможного! Потребуются невероятные усилия.'
        ]);
    } else {
        statusHeader = pickEvil('att_safe', [
            '🟢 <b>Безопасная зона посещаемости.</b> Пока всё под контролем, но не наглей.',
            '🟢 <b>Безопасная зона посещаемости.</b> В этот раз повезло >:) но расслабляться рано.',
            '🟢 <b>Безопасная зона посещаемости.</b> Посещаемость в норме. Главное — удержи планку.'
        ]);
    }

    let gauharNote = '';
    if (isGauharUser) {
        gauharNote = `\n\n🧠 <i>Гаухар, зная твою забывчивость, ты случайно прогуляешь на две пары больше, перепутаешь корпус и скажешь: «Ой, а я забыла, что сегодня вторник...» 📅😅 Не рискуй!</i>`;
    }

    return `📋 <b>Расчёт посещаемости (10 недель семестра):</b>\n\n` +
        `${statusHeader}\n\n` +
        `• Пар в неделю: <b>${lessons}</b>\n` +
        `• Всего занятий за семестр: <b>${totalLessons}</b>\n` +
        `• Порог недопуска (30%): <b>${allowedAbsences} пар максимум</b>\n` +
        `• Уже пропущено: <b>${missed} пар (${currentPercent.toFixed(1)}%)</b>\n\n` +
        `📊 <b>Шкала риска:</b>\n[${bar}]\n\n` +
        `🚪 <b>Осталось безопасных пропусков:</b> <b>${remaining >= 0 ? remaining : 0} пар</b>` +
        gauharNote;
}

// 5. Конвертер процента в GPA
function convertGradeReport(scoreInput) {
    const score = parseFloat(scoreInput);
    if (isNaN(score) || score < 0 || score > 100) {
        return '❌ <b>Ошибка:</b> Введите балл от 0 до 100.\n<i>Пример:</i> <code>/convert 87</code>';
    }

    const info = percentageToGradeInfo(score);
    if (!info) return '❌ Некорректный балл.';

    return `🔄 <b>Конвертер оценки:</b>\n\n` +
        `💯 <b>Балл:</b> <code>${score}%</code>\n` +
        `🎓 <b>GPA:</b> <code>${info.gpa.toFixed(2)}</code> / 4.00\n` +
        `🔤 <b>Буквенная оценка:</b> <b>${info.letter}</b> (ECTS: <b>${info.ects}</b>)\n` +
        `📝 <b>Традиционная шкала:</b> ${info.desc}\n` +
        `${info.emoji} <b>Статус:</b> ${info.status === 'success' ? 'Отличная оценка' : info.status === 'warning' ? 'Зачет / Проходной балл' : 'Неудовлетворительно'}`;
}

// 6. Парсер естественного языка для академических вопросов (Top-6)
function parseNaturalLanguageAcademicQuery(rawText, isGauharUser = false) {
    if (!rawText || typeof rawText !== 'string') return null;
    const text = rawText.toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ');

    // Проверяем, похож ли запрос на академический вопрос
    const hasAcademicKeywords = /(?:файнал|экзамен|экз\b|final|exam|регмид|рег\s*мид|мидк[а-я]*|мидтерм|мид\b|регенд|рег\s*энд|эндк[а-я]*|эндтерм|энд\b|рм\b|рэ\b|rk1|rk2|midterm|endterm|стипенди|стипух|балл|оценк)/i.test(text);
    const hasQuestionIntent = /(?:сколько|хватит|нужн[а-я]*|надо|можно|выйдет|получится|допуск|сдам|сдать|какой|какая|какие|каком|какому|что|че|чо|как|нужен[а-я]*)/i.test(text);
    const hasTwoScores = (text.match(/\b\d{1,3}(?:\.\d+)?\b/g) || []).length >= 2;

    if (!hasAcademicKeywords || (!hasQuestionIntent && !hasTwoScores)) {
        return null;
    }

    // 1. Извлекаем РегМид и РегЭнд
    let rm = null;
    let re = null;

    // Регмид (включая сленг: мидка, мидки, мид, рм)
    const rmPattern1 = /(?:регмид|рег\s*мид|мидк[а-я]*|мидтерм|мид(?![а-яёa-z0-9])|рм(?![а-яёa-z0-9])|midterm|mid\b|rk1\b|рк1(?![а-яёa-z0-9]))\s*[:=-]?\s*(\d{1,3}(?:\.\d+)?)/i;
    const rmPattern2 = /(\d{1,3}(?:\.\d+)?)\s*(?:за\s*)?(?:регмид|рег\s*мид|мидк[а-я]*|мидтерм|мид(?![а-яёa-z0-9])|рм(?![а-яёa-z0-9])|midterm|mid\b|rk1\b|рк1(?![а-яёa-z0-9]))/i;
    let m = text.match(rmPattern1) || text.match(rmPattern2);
    if (m) rm = parseFloat(m[1]);

    // Регэнд (включая сленг: эндка, эндки, энд, рэ)
    const rePattern1 = /(?:регенд|рег\s*энд|эндк[а-я]*|эндтерм|энд(?![а-яёa-z0-9])|рэ(?![а-яёa-z0-9])|endterm|end\b|rk2\b|рк2(?![а-яёa-z0-9]))\s*[:=-]?\s*(\d{1,3}(?:\.\d+)?)/i;
    const rePattern2 = /(\d{1,3}(?:\.\d+)?)\s*(?:за\s*)?(?:регенд|рег\s*энд|эндк[а-я]*|эндтерм|энд(?![а-яёa-z0-9])|рэ(?![а-яёa-z0-9])|endterm|end\b|rk2\b|рк2(?![а-яёa-z0-9]))/i;
    m = text.match(rePattern1) || text.match(rePattern2);
    if (m) re = parseFloat(m[1]);

    // Если rm и re не найдены по отдельным меткам, пробуем паттерны типа "если 80 и 70", "при 80 70", "80 70"
    if (rm === null || re === null) {
        const pairMatch = text.match(/(?:если|при|у меня)?\s*(?:балл[ыа]?\s+)?(\d{1,3}(?:\.\d+)?)\s*(?:и\s*|\s+)\s*(\d{1,3}(?:\.\d+)?)/i);
        if (pairMatch) {
            rm = parseFloat(pairMatch[1]);
            re = parseFloat(pairMatch[2]);
        }
    }

    if (rm === null || re === null || isNaN(rm) || isNaN(re) || rm < 0 || rm > 100 || re < 0 || re > 100) {
        return null;
    }

    // 2. Проверяем допуск к экзамену в AITU
    if (rm < 25) {
        return `❌ <b>Недопуск к экзамену!</b> 💀\n\n` +
            `По правилам AITU балл за РегМид должен быть не менее <b>25</b> (у вас: <b>${rm}</b>).\n` +
            `К сожалению, вы не допущены к файналу и отправляетесь на повторный курс (Retake).`;
    }
    if (re < 25) {
        return `❌ <b>Недопуск к экзамену!</b> 💀\n\n` +
            `По правилам AITU балл за РегЭнд должен быть не менее <b>25</b> (у вас: <b>${re}</b>).\n` +
            `К сожалению, вы не допущены к файналу и отправляетесь на повторный курс (Retake).`;
    }

    const regterm = (rm + re) / 2;
    if (regterm < 50) {
        return `❌ <b>Недопуск к экзамену!</b> 🚫\n\n` +
            `Ваш РегТерм: <b>${regterm.toFixed(2)}</b> (РегМид: ${rm}, РегЭнд: ${re}).\n` +
            `Для допуска к экзамену средний балл РегТерм должен быть не менее <b>50.00</b>.`;
    }

    // 3. Проверяем наличие вопроса вида "хватит ли X на экзамене..."
    let givenFinal = null;
    const finalMatch = text.match(/(?:хватит\s+ли|если\s+(?:наберу|получу|сдам\s+на))\s+(\d{1,3}(?:\.\d+)?)/i) ||
        text.match(/(?:на\s+файнал[еа]?|на\s+экзамен[еа]?)\s+(\d{1,3}(?:\.\d+)?)/i);
    if (finalMatch) {
        const cand = parseFloat(finalMatch[1]);
        if (!isNaN(cand) && cand >= 0 && cand <= 100 && cand !== rm && cand !== re) {
            givenFinal = cand;
        }
    }

    // 4. Проверяем целевую оценку/статус
    let target = null;
    let targetName = null;

    if (/повышенн\w*\s+стипенди\w*/i.test(text)) {
        target = 90;
        targetName = 'повышенную стипендию (A-)';
    } else if (/стипенди\w*|стипух\w*|стип\b/i.test(text)) {
        target = 70;
        targetName = 'обычную стипендию (C+)';
    } else if (/\b[aа]\+(?!\w)/i.test(text)) {
        target = 95;
        targetName = 'A+';
    } else if (/\b[aа]-(?!\w)/i.test(text)) {
        target = 90;
        targetName = 'A-';
    } else if (/\b[aа]\b/i.test(text) && !/на\s+файнал|на\s+экзамен/i.test(text)) {
        target = 95;
        targetName = 'A';
    } else if (/\b[bб]\+(?!\w)/i.test(text)) {
        target = 85;
        targetName = 'B+';
    } else if (/\b[bб]-(?!\w)/i.test(text)) {
        target = 75;
        targetName = 'B-';
    } else if (/\b[bб]\b/i.test(text)) {
        target = 80;
        targetName = 'B';
    } else if (/\b[cс]\+(?!\w)/i.test(text)) {
        target = 70;
        targetName = 'C+';
    } else if (/\b[cс]-(?!\w)/i.test(text)) {
        target = 60;
        targetName = 'C-';
    } else if (/\b[cс]\b/i.test(text)) {
        target = 65;
        targetName = 'C';
    } else if (/сдать|сдач\w*|зачет|проходн\w*/i.test(text)) {
        target = 50;
        targetName = 'сдачу предмета';
    }

    // Если был задан конкретный балл за файнал: "Хватит ли 75..."
    if (givenFinal !== null) {
        const total = (regterm * 0.6) + (givenFinal * 0.4);
        const gradeInfo = percentageToGradeInfo(total);

        // Порог сдачи файнала в AITU: минимум 50 баллов
        if (givenFinal < 50) {
            return `⚠️ <b>Хватит ли ${givenFinal} на экзамене?</b>\n\n` +
                `❌ <b>Нет, не хватит!</b>\n` +
                `По регламенту AITU на самом файнале необходимо набрать <b>минимум 50 баллов</b>.\n` +
                `При оценке ${givenFinal} студент направляется на пересдачу (FX / Retake), даже если суммарный балл выше 50!`;
        }

        const effectiveTarget = target !== null ? target : 70;
        const effTargetName = targetName || 'стипендию (70+)';
        const isEnough = total >= effectiveTarget;

        let verdict = isEnough
            ? `✅ <b>Да, хватит с запасом!</b> 🎉`
            : `❌ <b>Нет, не хватит!</b> ⚠️`;

        let gauharTroll = '';
        if (isGauharUser) {
            gauharTroll = isEnough
                ? `\n\n🌟 <i>Гаухар, отличный расклад! Главное теперь — дойти до аудитории вовремя и не перепутать дату экзамена 🧠</i>`
                : `\n\n😅 <i>Гаухар, нужно поднажать! Отложи соцсети и учи конспекты прямо сейчас! ☕</i>`;
        }

        return `💡 <b>Анализ запроса:</b>\n\n` +
            `${verdict}\n\n` +
            `• РегТерм (60%): <b>${regterm.toFixed(2)}</b> (РМ: ${rm}, РЭ: ${re})\n` +
            `• Проверяемый Файнал: <b>${givenFinal}</b>\n` +
            `• Итоговый балл: <code>${total.toFixed(2)}</code> (${gradeInfo ? gradeInfo.letter + ', GPA ' + gradeInfo.gpa.toFixed(2) : ''})\n` +
            `• Цель (${effTargetName}): <b>${effectiveTarget}</b> баллов\n\n` +
            `<i>Формула: (${regterm.toFixed(2)} × 0.6) + (${givenFinal} × 0.4) = ${total.toFixed(2)}</i>` +
            gauharTroll;
    }

    // Иначе вопрос вида "Сколько надо на файнале..."
    if (target !== null) {
        const needed = calcRequiredFinal(target, regterm * 0.6);
        const finalNeeded = Math.max(50, needed); // минимум 50 в AITU

        let gauharTroll = '';
        if (isGauharUser) {
            gauharTroll = finalNeeded <= 65
                ? `\n\n🌟 <i>Гаухар, задача абсолютно реальная! Главное — поставь три будильника на утро экзамена ⏰</i>`
                : `\n\n☕️ <i>Гаухар, готовь термос с кофе — учить придётся усердно! 🧠</i>`;
        }

        if (needed > 100) {
            return `🎯 <b>Сколько нужно на экзамене для ${targetName}:</b>\n\n` +
                `❌ <b>Математически невозможно!</b> 😔\n` +
                `При РегТерме ${regterm.toFixed(2)} для цели ${target} требуется <b>${needed}</b> баллов (максимум за экзамен — 100).` +
                gauharTroll;
        }

        if (needed <= 50) {
            return `🎯 <b>Сколько нужно на экзамене для ${targetName}:</b>\n\n` +
                `🟢 <b>Вам достаточно сдать экзамен на 50 баллов!</b> 🥳\n` +
                `Благодаря высокому РегТерму (<b>${regterm.toFixed(2)}</b>) вы набираете цель сразу при преодолении минимального порога сдачи (50 баллов).` +
                gauharTroll;
        }

        return `🎯 <b>Сколько нужно на экзамене для ${targetName}:</b>\n\n` +
            `👉 Вам нужно набрать минимум <b>${finalNeeded} баллов</b> на файнале.\n\n` +
            `• РегТерм (60%): <b>${regterm.toFixed(2)}</b> (РМ: ${rm}, РЭ: ${re})\n` +
            `• Порог для ${targetName}: <b>${target}</b> баллов\n` +
            `<i>Расчёт: (${target} - ${regterm.toFixed(2)} × 0.6) / 0.4 = ${needed}</i>` +
            gauharTroll;
    }

    // Если целевая оценка не указана, выводим полный прогноз
    return `💡 <i>Распознан запрос: РегМид = ${rm}, РегЭнд = ${re}</i>\n\n` + calculateGradeReport(rm, re, null, isGauharUser);
}

// Инструкция по использованию бота

function getFoolproofHelpText(isGauharUser = false) {
    const gauharHeader = isGauharUser
        ? `📖 <b>Специальная версия инструкции для Гаухар:</b>\n<i>Читать медленно, сохранить в закладки, перед сном перечитывать три раза, чтобы не забыть! 😉</i>\n\n`
        : '';
    return gauharHeader + `📖 <b>Инструкция по использованию бота:</b>\n\n` +
        `🚀 <b>Калькулятор итоговой оценки:</b>\n` +
        `• <code>/calc 80 85</code> — прогноз на экзамен по РегМиду и РегЭнду\n` +
        `• <code>/calc 80 85 90</code> — точный итоговый расчёт (РМ, РЭ, Файнал)\n\n` +
        `📊 <b>Калькулятор GPA (триместр):</b>\n` +
        `• <code>/gpa 90 3, 85 4, 95 2</code> (Оценка Кредиты)\n\n` +
        `📈 <b>Кумулятивный GPA:</b>\n` +
        `• <code>/cgpa 3.5 15, 3.8 20</code> (GPA Кредиты)\n\n` +
        `📋 <b>Посещаемость (лимит 30%):</b>\n` +
        `• <code>/att 3</code> (пар в неделю) или <code>/att 3 2</code> (2 уже пропущено)\n\n` +
        `🎓 <b>Трекер стипендии:</b>\n` +
        `• <code>/tracker</code> — мультипредметный расчёт шансов на стипендию\n\n` +
        `📚 <b>Предметные шаблоны (свои веса):</b>\n` +
        `• <code>/templates 30:85, 30:90, 40:80</code> (Вес:Балл, сумма весов 100%)\n\n` +
        `🔄 <b>Конвертер оценок:</b>\n` +
        `• <code>/convert 87</code> — перевод процента в букву и GPA\n\n` +
        `🍪 <b>Дедлайны и квизы:</b>\n` +
        `• <code>/lms</code> — дедлайны Moodle LMS\n` +
        `• <code>/quizzes</code> — тесты AITU Learn\n` +
        `• <code>/cookie</code> — как подключить напоминания\n\n` +
        `💬 <b>Поддержка:</b> кнопка «Отзыв / Поддержка» в меню или <code>/support</code> / <code>/donate</code>.`;
}

function getCookieGuideText(isGauharUser = false) {
    const gauharHeader = isGauharUser
        ? `🍪 <b>Пошаговый гайд по кукам специально для Гаухар:</b> 🧠✨\n` +
        `<i>(Гаухар, сохрани этот пост в «Избранное», чтобы не спрашивать разработчика через 5 минут!)</i> 😉\n\n`
        : `🍪 <b>Как подключить куки и напоминания (с телефона и ПК):</b>\n\n`;

    return gauharHeader +
        `Бот GradeMaster собирает дедлайны из двух платформ AITU:\n` +
        `1️⃣ <b>Moodle LMS</b> (все лабы, домашки, проекты — 90% всех заданий!)\n` +
        `2️⃣ <b>AITU Learn</b> (еженедельные онлайн-квизы и тесты курсов)\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📱 <b>Инструкция с телефона (без ПК и F12):</b>\n\n` +
        `🟢 <b>1. Moodle LMS (лабы и задания — делается за 15 секунд):</b>\n` +
        `<i>(Работает на iPhone и Android в обычном браузере Safari/Chrome/Яндекс)</i>\n` +
        `1. Перейдите по прямой ссылке: <a href="https://lms.astanait.edu.kz/calendar/export.php">Экспорт календаря Moodle</a> (войдите, если потребуется).\n` +
        `2. В параметрах выберите:\n` +
        `   • Какие события: <b>«Все события»</b>\n` +
        `   • За какой период: <b>«Недавние и предстоящие»</b>\n` +
        `3. Нажмите синюю кнопку <b>«Получить URL календаря» (Get calendar URL)</b>.\n` +
        `4. Зажмите пальцем появившуюся ссылку и выберите <b>«Скопировать»</b> (она выглядит как <code>https://lms.astanait.edu.kz/calendar/export_execute.php?...</code>).\n` +
        `5. Отправьте эту ссылку боту:\n` +
        `👉 <code>/set_lms ВАША_ССЫЛКА_ИЗ_LMS</code>\n` +
        `<i>✨ Готово! Токен календаря постоянный — сессия никогда не истекает!</i>\n\n` +
        `🔵 <b>2. AITU Learn (квизы курсов):</b>\n` +
        `<i>(Для квизов нужен параметр <code>sessionid</code>)</i>\n` +
        `• <b>На Android:</b> установите бесплатный браузер с поддержкой расширений (например, <b>Kiwi Browser</b> или <b>Яндекс Браузер</b>) → установите расширение <b>Cookie-Editor</b> из Chrome Web Store → войдите на <a href="https://learn.astanait.edu.kz/">learn.astanait.edu.kz</a> → откройте расширение в меню (три точки) → найдите строку <code>sessionid</code> и скопируйте.\n` +
        `• <b>На iPhone (iOS):</b> проще всего 1 раз открыть сайт с любого ПК/ноутбука или использовать бесплатное приложение <b>Inspect Browser</b> / <b>Web Inspector</b> из App Store.\n` +
        `• Отправьте скопированный ключ боту:\n` +
        `👉 <code>/set_cookie ВАШ_SESSIONID</code>\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `💻 <b>Инструкция с компьютера (через F12):</b>\n` +
        `1. <b>AITU Learn:</b> войдите на <a href="https://learn.astanait.edu.kz/">learn.astanait.edu.kz</a> → нажмите <b>F12</b> → вкладка <b>Application</b> (в Firefox: <b>«Память» / «Storage»</b>) → слева <b>Cookies</b> → <code>https://learn.astanait.edu.kz</code> → скопируйте значение строки <code>sessionid</code> → отправьте: <code>/set_cookie ВАШ_SESSIONID</code>\n` +
        `2. <b>Moodle LMS:</b> войдите на <a href="https://lms.astanait.edu.kz/">lms.astanait.edu.kz</a> → <b>F12</b> → <b>Application</b> → <b>Cookies</b> → скопируйте <code>MoodleSession</code> → отправьте: <code>/set_lms ВАШ_MOODLESESSION</code> (или используйте экспорт календаря выше).\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🔔 <b>Что вы получите:</b>\n` +
        `• Экстренный сигнал тревоги с кнопкой сдачи <b>за 1 час до дедлайна</b> ⏰\n` +
        `• Утреннюю сводку в 08:00 по всем горящим заданиям на 3 дня ☀️\n` +
        `• Кнопки быстрого просмотра в главном меню бота 📱\n\n` +
        `🔒 <i>Ваши данные изолированы и хранятся в защищённом виде. Отключить напоминания можно в любой момент командами <code>/logout</code> (для Learn) и <code>/del_lms</code> (для LMS).</i>`;
}

// Админ-панель (только для ADMIN_CHAT_ID)

async function handleAdminPanel(chatId, messageId = null) {
    if (!isAdmin(chatId)) {
        return sendMessage(chatId, '❌ <b>Доступ запрещён.</b> Эта команда доступна только создателю бота.');
    }

    const isPolling = process.env.BOT_POLLING === 'true';
    const hasBotToken = Boolean(getBotToken());
    const hasCron = process.env.ENABLE_BACKGROUND_CRON === 'true';
    const kvBackend = statsEngine.getKvBackend();
    const kvReady = statsEngine.isKvReady();
    const kvLabel = kvBackend === 'redis'
        ? (kvReady ? '🟢 Redis (connected)' : '🟡 Redis (connecting)')
        : (kvBackend === 'upstash' ? '🟢 Upstash REST' : '🟡 In-Memory');
    const hasEncKey = Buffer.from(process.env.SESSION_ENC_KEY || '', 'base64').length === 32;
    const hasIngest = Boolean((process.env.ANALYTICS_INGEST_TOKEN || '').trim());
    const hasTipJarBot = process.env.TIP_JAR_BOT_ENABLED === 'true';
    const uptimeMin = Math.floor(process.uptime() / 60);
    const uptimeStr = uptimeMin >= 60 ? `${Math.floor(uptimeMin / 60)}ч ${uptimeMin % 60}м` : `${uptimeMin}м`;

    const storedSession = await aitu.getStoredSession(chatId);
    const hasAitu = Boolean(storedSession);
    const storedLms = await lms.getUserLmsSession(chatId);
    const hasLms = Boolean(storedLms);

    let quizUsersCount = 0;
    try {
        const qUsers = await aitu.getAllQuizUsers();
        quizUsersCount = qUsers.length;
    } catch { }

    let lmsUsersCount = 0;
    try {
        const lUsers = await lms.getAllLmsUsers();
        lmsUsersCount = lUsers.length;
    } catch { }

    const quizLimit = aitu.MAX_SUBSCRIBERS_LIMIT || 70;
    const lmsLimit = lms.MAX_SUBSCRIBERS_LIMIT || 200;
    let allBotUsersCount = activeUsers.size;
    try {
        const allU = await getAllBotUsers();
        allBotUsersCount = allU.length;
    } catch { }

    const adminMsg = `⚙️ <b>Панель администратора GradeMaster</b>\n\n` +
        `🖥 <b>Рантайм и хранилище:</b>\n` +
        `• Режим: <b>${isPolling ? 'Long Polling (VPS)' : 'Webhook'}</b> | Аптайм: <code>${uptimeStr}</code>\n` +
        `• База: ${kvLabel} | Крон: ${hasCron ? '🟢 Активен' : '⚪ Выкл'}\n` +
        `• <code>TELEGRAM_BOT_TOKEN</code>: ${hasBotToken ? '✅ Настроен' : '❌ Не задан'}\n` +
        `• Шифрование (AES-GCM): ${hasEncKey ? '✅ Вкл' : '⚠️ Нет ключа'}\n` +
        `• Приём веб-аналитики: ${hasIngest ? '✅ Настроен' : '⚪ Не задан'}\n` +
        `• Tip Jar в боте: ${hasTipJarBot ? '✅ Вкл' : '⚪ Выкл'}\n\n` +
        `👥 <b>Аудитория и подписки:</b>\n` +
        `• Пользователей бота в базе: <b>${allBotUsersCount}</b>\n` +
        `• Квизы Learn: <b>${quizUsersCount} / ${quizLimit}</b> (админ: ${hasAitu ? '✅' : '⚪'})\n` +
        `• Дедлайны LMS: <b>${lmsUsersCount} / ${lmsLimit}</b> (админ: ${hasLms ? '✅' : '⚪'})\n\n` +
        `🛠 <b>Команды:</b> <code>/stats</code> • <code>/broadcast &lt;текст&gt;</code> • <code>/reply &lt;id&gt; &lt;текст&gt;</code> • <code>/status</code>`;

    const inlineRows = [
        [
            { text: '📊 Статистика', callback_data: 'adm_stats' },
            { text: '☕ Поддержка', callback_data: 'adm_fin' }
        ],
        [
            { text: '📅 Снимки (7 дн.)', callback_data: 'adm_snapshots' },
            { text: '🔄 Обновить', callback_data: 'adm_panel' }
        ],
        [
            { text: '📝 Квизы Learn', callback_data: 'adm_quizzes' },
            { text: '📚 Дедлайны LMS', callback_data: 'adm_lms' }
        ],
        [
            { text: '🚨 Тест 1ч', callback_data: 'adm_test_1h' },
            { text: '🔔 Тест крона', callback_data: 'adm_cron' }
        ]
    ];

    if (!isPolling) {
        inlineRows.push([
            { text: '📡 Webhook Info', callback_data: 'adm_webhookinfo' },
            { text: '🔄 Set Webhook', callback_data: 'adm_setwebhook' }
        ]);
    }

    inlineRows.push([{ text: '🏠 Главное меню', callback_data: 'adm_home' }]);

    const inlineKeyboard = { inline_keyboard: inlineRows };

    if (messageId) {
        return editMessageText(chatId, messageId, adminMsg, { reply_markup: inlineKeyboard });
    }
    return sendMessage(chatId, adminMsg, { reply_markup: inlineKeyboard });
}

function getLmsSessionKeyboard(result, mode = 'week') {
    const inline_keyboard = [];
    if (mode === 'week' || mode === 'active') {
        const activeItems = (result && result.academicEvents) ? result.academicEvents : (result?.quizzes || []);
        inline_keyboard.push([
            { text: '🗓 Весь семестр', callback_data: 'lms_view_all' },
            { text: '🔍 По предметам', callback_data: 'lms_courses_menu' }
        ]);
        if (activeItems.length > 0) {
            inline_keyboard.push([
                { text: '✅ Отметить сданное', callback_data: 'lms_mark_menu' }
            ]);
        }
        if (result && result.completedCount > 0) {
            inline_keyboard.push([
                { text: `📦 Показать сданные (${result.completedCount})`, callback_data: 'lms_show_completed' }
            ]);
        }
        inline_keyboard.push([
            { text: '🔄 Обновить дедлайны', callback_data: 'user_lms_refresh' },
            { text: '🚪 Отключить LMS', callback_data: 'user_lms_logout' }
        ]);
    } else if (mode === 'all') {
        const activeItems = (result && result.academicEvents) ? result.academicEvents : (result?.quizzes || []);
        inline_keyboard.push([
            { text: '◀️ Только эта неделя', callback_data: 'lms_view_week' },
            { text: '🔍 По предметам', callback_data: 'lms_courses_menu' }
        ]);
        if (activeItems.length > 0) {
            inline_keyboard.push([
                { text: '✅ Отметить сданное', callback_data: 'lms_mark_menu' }
            ]);
        }
        if (result && result.completedCount > 0) {
            inline_keyboard.push([
                { text: `📦 Показать сданные (${result.completedCount})`, callback_data: 'lms_show_completed' }
            ]);
        }
        inline_keyboard.push([
            { text: '🔄 Обновить дедлайны', callback_data: 'user_lms_refresh' },
            { text: '🚪 Отключить LMS', callback_data: 'user_lms_logout' }
        ]);
    } else if (mode === 'course') {
        inline_keyboard.push([
            { text: '◀️ Назад к неделе', callback_data: 'lms_view_week' },
            { text: '🗓 Весь семестр', callback_data: 'lms_view_all' }
        ]);
        inline_keyboard.push([
            { text: '🔍 Другой предмет', callback_data: 'lms_courses_menu' }
        ]);
    } else if (mode === 'completed') {
        inline_keyboard.push([
            { text: '◀️ Вернуться к активным', callback_data: 'user_lms_refresh' }
        ]);
        inline_keyboard.push([
            { text: '🚪 Отключить LMS', callback_data: 'user_lms_logout' }
        ]);
    }
    return { inline_keyboard };
}

function getLearnSessionKeyboard(result, mode = 'week') {
    const inline_keyboard = [];
    if (mode === 'week' || mode === 'active') {
        const activeItems = (result && result.activeQuizzes) ? result.activeQuizzes : (result?.quizzes || []).filter(q => !q.isPast && !q.isCompleted);
        inline_keyboard.push([
            { text: '🗓 Весь семестр', callback_data: 'learn_view_all' },
            { text: '🔍 По предметам', callback_data: 'learn_courses_menu' }
        ]);
        if (activeItems.length > 0) {
            inline_keyboard.push([
                { text: '✅ Отметить сданное', callback_data: 'learn_mark_menu' }
            ]);
        }
        if (result && result.completedCount > 0) {
            inline_keyboard.push([
                { text: `📦 Показать сданные (${result.completedCount})`, callback_data: 'learn_show_completed' }
            ]);
        }
        inline_keyboard.push([
            { text: '🔄 Обновить', callback_data: 'user_quizzes_refresh' },
            { text: '🚪 Отключить сессию', callback_data: 'user_logout' }
        ]);
    } else if (mode === 'all') {
        const activeItems = (result && result.activeQuizzes) ? result.activeQuizzes : (result?.quizzes || []).filter(q => !q.isPast && !q.isCompleted);
        inline_keyboard.push([
            { text: '◀️ Только эта неделя', callback_data: 'learn_view_week' },
            { text: '🔍 По предметам', callback_data: 'learn_courses_menu' }
        ]);
        if (activeItems.length > 0) {
            inline_keyboard.push([
                { text: '✅ Отметить сданное', callback_data: 'learn_mark_menu' }
            ]);
        }
        if (result && result.completedCount > 0) {
            inline_keyboard.push([
                { text: `📦 Показать сданные (${result.completedCount})`, callback_data: 'learn_show_completed' }
            ]);
        }
        inline_keyboard.push([
            { text: '🔄 Обновить', callback_data: 'user_quizzes_refresh' },
            { text: '🚪 Отключить сессию', callback_data: 'user_logout' }
        ]);
    } else if (mode === 'course') {
        inline_keyboard.push([
            { text: '◀️ Назад к неделе', callback_data: 'learn_view_week' },
            { text: '🗓 Весь семестр', callback_data: 'learn_view_all' }
        ]);
        inline_keyboard.push([
            { text: '🔍 Другой предмет', callback_data: 'learn_courses_menu' }
        ]);
    } else if (mode === 'completed') {
        inline_keyboard.push([
            { text: '◀️ Вернуться к активным', callback_data: 'user_quizzes_refresh' }
        ]);
        inline_keyboard.push([
            { text: '🚪 Отключить сессию', callback_data: 'user_logout' }
        ]);
    }
    return { inline_keyboard };
}

// Вспомогательные функции построения меню отметки сданного
function buildLmsMarkMenu(result, isGauharUser = false) {
    const active = (result && result.activeAcademicEvents)
        ? result.activeAcademicEvents
        : (result?.academicEvents ? result.academicEvents.filter(e => !e.isCompleted) : []);
    if (active.length === 0) {
        const text = isGauharUser
            ? `🎉 <b>Гаухар, все задания Moodle LMS отмечены как сданные!</b> 🧠✨\n\nТы всё сдала (или отметила)! Бот не будет доставать тебя напоминаниями по ним 🔕\n\n<i>(Если нужно вернуть задания обратно в дедлайны — нажми «📦 Показать сданные»)</i>`
            : `🎉 <b>Все задания Moodle LMS отмечены как сданные!</b>\n\nБот исключил их из списка дедлайнов и отключил утренние и экстренные напоминания 🔕\n\n<i>(Если захотите вернуть их в дедлайны — нажмите «📦 Показать сданные»)</i>`;
        const buttons = [];
        if (result && result.completedCount > 0) {
            buttons.push([{ text: `📦 Показать сданные (${result.completedCount})`, callback_data: 'lms_show_completed' }]);
        }
        buttons.push([{ text: '◀️ Вернуться к дедлайнам', callback_data: 'user_lms_refresh' }]);
        return { text, reply_markup: { inline_keyboard: buttons } };
    }

    const buttons = [];
    buttons.push([{ text: `✨ Отметить ВСЕ как сданные (${active.length})`, callback_data: 'mark_all_lms' }]);
    for (const ev of active.slice(0, 15)) {
        const titleRaw = ev.title || 'Задание';
        const courseRaw = ev.courseName || '';
        const shortTitle = titleRaw.length > 25 ? titleRaw.slice(0, 22) + '...' : titleRaw;
        const shortCourse = courseRaw.length > 15 ? courseRaw.slice(0, 12) + '...' : courseRaw;
        const label = shortCourse ? `✅ ${shortCourse}: ${shortTitle}` : `✅ ${shortTitle}`;
        buttons.push([{
            text: label,
            callback_data: `mark_lms_${String(ev.id).slice(0, 45)}`
        }]);
    }
    buttons.push([{ text: '◀️ Готово', callback_data: 'user_lms_refresh' }]);

    const text = isGauharUser
        ? `<b>Гаухар, выбери сданные задания Moodle LMS:</b> 🎓\n\n` +
        `Нажимай на задания, которые ты уже сдала. Бот исключит их из напоминаний 🔕\n\n` +
        `💡 <i>Можно нажимать подряд несколько заданий или нажать «✨ Сдать всё». По завершении нажми «Готово».</i>`
        : `<b>Выберите сданные задания Moodle LMS:</b>\n\n` +
        `Нажимайте на задания, которые вы уже сдали. Бот исключит их из списка дедлайнов и отключит утренние и экстренные напоминания 🔕\n\n` +
        `💡 <i>Можно нажимать подряд несколько заданий или нажать «✨ Сдать всё». По завершении нажмите «Готово».</i>`;

    return { text, reply_markup: { inline_keyboard: buttons } };
}

function buildLearnMarkMenu(result, isGauharUser = false) {
    const active = (result && result.activeQuizzes)
        ? result.activeQuizzes
        : (result?.quizzes ? result.quizzes.filter(q => !q.isPast && !q.isCompleted) : []);
    if (active.length === 0) {
        const text = isGauharUser
            ? `🎉 <b>Гаухар, все квизы AITU Learn отмечены как сданные!</b> 🧠✨\n\nТы всё сдала! Бот не будет доставать тебя напоминаниями по ним 🔕\n\n<i>(Если нужно вернуть квизы обратно — нажми «📦 Показать сданные»)</i>`
            : `🎉 <b>Все квизы AITU Learn отмечены как сданные!</b>\n\nБот исключил их из списка и отключил звуковые напоминания и утреннюю сводку 🔕\n\n<i>(Если захотите вернуть их — нажмите «📦 Показать сданные»)</i>`;
        const buttons = [];
        if (result && result.completedCount > 0) {
            buttons.push([{ text: `📦 Показать сданные (${result.completedCount})`, callback_data: 'learn_show_completed' }]);
        }
        buttons.push([{ text: '◀️ Вернуться к квизам', callback_data: 'user_quizzes_refresh' }]);
        return { text, reply_markup: { inline_keyboard: buttons } };
    }

    const buttons = [];
    buttons.push([{ text: `✨ Отметить ВСЕ как сданные (${active.length})`, callback_data: 'mark_all_lrn' }]);
    for (const q of active.slice(0, 15)) {
        const titleRaw = q.title || 'Квиз';
        const courseRaw = q.courseName || '';
        const shortTitle = titleRaw.length > 25 ? titleRaw.slice(0, 22) + '...' : titleRaw;
        const shortCourse = courseRaw.length > 15 ? courseRaw.slice(0, 12) + '...' : courseRaw;
        const label = shortCourse ? `✅ ${shortCourse}: ${shortTitle}` : `✅ ${shortTitle}`;
        const qId = q.shortId || q.id || q.blockId;
        buttons.push([{
            text: label,
            callback_data: `mark_lrn_${String(qId).slice(0, 45)}`
        }]);
    }
    buttons.push([{ text: '◀️ Готово', callback_data: 'user_quizzes_refresh' }]);

    const text = isGauharUser
        ? `<b>Гаухар, выбери пройденные квизы AITU Learn:</b> 🎓\n\n` +
        `Нажимай на квизы, которые ты уже сдала. Бот исключит их из напоминаний 🔕\n\n` +
        `💡 <i>Можно нажимать подряд несколько квизов или нажать «✨ Сдать всё». По завершении нажми «Готово».</i>`
        : `<b>Выберите сданные квизы AITU Learn:</b>\n\n` +
        `Нажимайте на квизы, которые вы уже сдали. Бот исключит их из списка и отключит звуковые напоминания и утреннюю сводку 🔕\n\n` +
        `💡 <i>Можно нажимать подряд несколько квизов или нажать «✨ Сдать всё». По завершении нажмите «Готово».</i>`;

    return { text, reply_markup: { inline_keyboard: buttons } };
}

// Обработка callback_query (inline-кнопки)

async function handleCallbackQuery(cq) {
    if (!cq || !cq.data) return;

    const chatId = cq.message?.chat?.id || cq.from?.id;
    const chatType = cq.message?.chat?.type;
    const isGroup = chatType === 'group' || chatType === 'supergroup';
    const data = cq.data;

    // IDOR protection: in private chats, callback sender must match chat owner
    if (chatType === 'private' && cq.from?.id && String(cq.from.id) !== String(chatId)) {
        return answerCallbackQuery(cq.id, 'Доступ запрещён.', true);
    }

    if (data.startsWith('mydu:')) {
        const messageId = cq.message?.message_id;
        if (process.env.MYDU_SCHEDULE_TEST_ENABLED !== 'true' || chatType !== 'private' || !messageId) {
            return answerCallbackQuery(cq.id, 'Расписание доступно в личном чате с тестовым ботом.', true);
        }
        const reply = handleMyDuScheduleCallback(data, chatId);
        if (!reply) return answerCallbackQuery(cq.id, 'Не удалось открыть расписание.', true);
        await answerCallbackQuery(cq.id);
        if (reply.send) return sendMessage(chatId, reply.text, reply.options);
        return editMessageText(chatId, messageId, reply.text, reply.options);
    }

    // Group isolation: personal sessions, deadlines, quizzes and admin actions require private chat
    if (isGroup && /^(adm_|user_|mark_|unmark_|lms_|course_|done_)/.test(data)) {
        return answerCallbackQuery(cq.id, 'Эта функция доступна только в личном чате с ботом.', true);
    }

    const senderId = cq.from?.id ? String(cq.from.id) : String(chatId);
    const sessionKey = isGroup ? `${chatId}:${senderId}` : String(chatId);
    const actorId = cq.from?.id || chatId;
    if (!isGroup && chatId) {
        recordBotUser(chatId).catch(() => { });
    }
    if (cq.from?.id) {
        recordBotUser(cq.from.id).catch(() => { });
    }
    if (actorId) {
        const anonId = statsEngine.anonymizeUserId(actorId);
        await statsEngine.recordVisit({ anonId, platform: 'bot' }).catch(() => { });
    }
    const messageId = cq.message?.message_id;
    const session = getSession(sessionKey);

    // Не гасим уведомление сразу, если обработчик отправляет свой тост (например, "✅ Задание отмечено")
    const hasCustomToast = data.startsWith('mark_') || data.startsWith('unmark_') ||
        data === 'mark_all_lms' || data === 'mark_all_lrn' || data === 'mark_all_everything' ||
        data === 'unmark_all_lms' || data === 'unmark_all_lrn';
    if (!hasCustomToast) {
        await answerCallbackQuery(cq.id);
    }

    // Админские колбэки
    if (data.startsWith('adm_')) {
        if (!isAdmin(chatId)) {
            return answerCallbackQuery(cq.id, 'Доступ запрещен', true);
        }

        if (data === 'adm_quizzes') {
            await sendMessage(chatId, '⏳ <i>Проверяю квизы и дедлайны на learn.astanait.edu.kz...</i>');
            const result = await aitu.getUpcomingQuizzes();
            const msgText = aitu.formatQuizzesMessage(result);
            return sendMessage(chatId, msgText, {
                reply_markup: getMainKeyboard(chatId),
                disable_web_page_preview: true
            });
        }

        if (data === 'adm_lms') {
            await sendMessage(chatId, '⏳ <i>Проверяю дедлайны на lms.astanait.edu.kz...</i>');
            const result = await lms.getUpcomingDeadlines();
            const msgText = lms.formatLmsDeadlinesMessage(result);
            return sendMessage(chatId, msgText, {
                reply_markup: getMainKeyboard(chatId),
                disable_web_page_preview: true
            });
        }

        if (data === 'adm_test_1h') {
            await sendMessage(chatId, '⏳ Генерирую тестовое оповещение за 1 час до дедлайна...');
            const result = await aitu.getUpcomingQuizzes();
            let targetQuiz = null;
            if (result.ok && result.quizzes && result.quizzes.length > 0) {
                targetQuiz = result.quizzes.find(q => !q.isPast) || result.quizzes[0];
            }
            if (!targetQuiz) {
                targetQuiz = {
                    courseName: 'Philosophy',
                    title: 'Quiz 2. Epistemological Paradigms',
                    link: 'https://learn.astanait.edu.kz/courses/course-v1:AITU+PHIL01+26-27_C1_Y3/course/',
                    dueDate: new Date(Date.now() + 48 * 60 * 1000).toISOString(),
                    diffMinutes: 48,
                    diffHours: 0.8,
                    diffDays: 0,
                    isCriticalHour: true
                };
            }
            const { text: alertText, replyMarkup } = aitu.formatCriticalHourAlert(targetQuiz);
            return sendMessage(chatId, alertText, {
                reply_markup: replyMarkup,
                disable_notification: false
            });
        }

        if (data === 'adm_cron') {
            await sendMessage(chatId, '⏳ Запускаю тестовую проверку напоминаний по квизам...');
            const result = await aitu.getUpcomingQuizzes();
            if (!result.ok) {
                return sendMessage(chatId, '❌ Ошибка: ' + esc(result.error));
            }
            const urgent = result.quizzes.filter(q => !q.isPast && q.diffDays <= 3);
            if (urgent.length === 0) {
                return sendMessage(chatId, 'ℹ️ В ближайшие 3 дня срочных дедлайнов нет. Всего активных квизов в семестре: <b>' + result.quizzes.length + '</b>.');
            }
            let alertMsg = '🔔 <b>Тестовое напоминание о квизах AITU:</b>\n\n';
            for (const item of urgent) {
                const dateObj = new Date(item.dueDate);
                const astanaTime = new Intl.DateTimeFormat('ru-RU', {
                    timeZone: 'Asia/Almaty',
                    day: 'numeric',
                    month: 'short',
                    hour: '2-digit',
                    minute: '2-digit'
                }).format(dateObj);
                alertMsg += `📚 <b>${esc(item.courseName)}</b>\n📝 <a href="${esc(item.link)}">${esc(item.title)}</a>\n⏰ Дедлайн: <b>${astanaTime}</b> (осталось ${item.diffDays} дн.)\n\n`;
            }
            return sendMessage(chatId, alertMsg, { disable_web_page_preview: true });
        }

        if (data === 'adm_setwebhook') {
            if (process.env.BOT_POLLING === 'true') {
                return sendMessage(chatId, '⚠️ Бот работает в режиме <b>Long Polling (VPS)</b> — установка Webhook отключена, чтобы не сломать приём сообщений.');
            }
            try {
                const webhookUrl = `${WEBAPP_URL}/api/bot`;
                const payload = { url: webhookUrl };
                if (process.env.TELEGRAM_SECRET_TOKEN) {
                    payload.secret_token = process.env.TELEGRAM_SECRET_TOKEN;
                }
                const res = await apiCall('setWebhook', payload);
                await answerCallbackQuery(cq.id, '✅ Webhook успешно привязан!', true);
                return sendMessage(chatId, `✅ <b>Webhook успешно обновлен!</b>\nURL: <code>${webhookUrl}</code>\nОтвет Telegram: <code>${JSON.stringify(res)}</code>`);
            } catch (err) {
                return sendMessage(chatId, `❌ <b>Ошибка привязки Webhook:</b> ${esc(err.message)}`);
            }
        }

        if (data === 'adm_webhookinfo') {
            try {
                const info = await apiCall('getWebhookInfo');
                return sendMessage(chatId, `📡 <b>Информация о Webhook Telegram:</b>\n\n<code>${esc(JSON.stringify(info, null, 2))}</code>`);
            } catch (err) {
                return sendMessage(chatId, `❌ <b>Ошибка:</b> ${esc(err.message)}`);
            }
        }

        if (data === 'adm_fin') {
            const fin = await statsEngine.getFinancialSummary();
            const options = {
                reply_markup: { inline_keyboard: [[{ text: '◀️ Назад в Панель управления', callback_data: 'adm_panel' }]] }
            };
            const heading = '☕ <b>Аналитика поддержки (Tip Jar):</b>\n\n';
            if (!fin.available) return sendMessage(chatId, heading + 'Данные временно недоступны', options);

            const clicks = fin.amounts.clicks;
            const msg = heading +
                `• Просмотров страницы/команды: <b>${fin.views}</b>\n` +
                `• Выборов суммы: <b>${fin.selects}</b>\n` +
                `• Переходов в Kaspi Pay: <b>${fin.clicks}</b>\n` +
                `• Платформы: 🌐 Сайт: <b>${fin.byPlatform.web}</b> | 🤖 Бот: <b>${fin.byPlatform.bot}</b>\n\n` +
                `💰 <b>Переходы по суммам:</b>\n` +
                `• 200 ₸: <code>${clicks['200']}</code> | 500 ₸: <code>${clicks['500']}</code> | 1 000 ₸: <code>${clicks['1000']}</code> | Другая: <code>${clicks.custom}</code>`;
            return sendMessage(chatId, msg, options);
        }

        if (data === 'adm_snapshots') {
            const snaps = await statsEngine.getDailySnapshots(7);
            let msg = '📅 <b>Ежедневные снимки (последние 7 дней):</b>\n\n';
            if (!snaps || snaps.length === 0) {
                msg += '<i>Снимков пока нет — первый сохранится автоматически при ночном прогоне крона.</i>';
            } else {
                for (const s of snaps) {
                    msg += `• <code>${esc(s.date)}</code> — DAU: <b>${s.dau ?? 0}</b> (🤖 ${s.dauBot ?? 0} | 🌐 ${s.dauWeb ?? 0}), расчётов: <b>${s.calcsDay ?? s.calcsToday ?? 0}</b>\n`;
                }
            }
            return sendMessage(chatId, msg, {
                reply_markup: { inline_keyboard: [[{ text: '◀️ Назад в Панель управления', callback_data: 'adm_panel' }]] }
            });
        }

        if (data === 'adm_stats') {
            const statsMsg = await statsEngine.formatStatsTelegram();
            return sendMessage(chatId, statsMsg, {
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '◀️ Назад в Панель управления', callback_data: 'adm_panel' }]
                    ]
                }
            });
        }

        if (data === 'adm_panel') {
            return handleAdminPanel(chatId, messageId);
        }

        if (data === 'adm_home') {
            return sendMessage(chatId, '🏠 Вы в главном меню.', { reply_markup: getMainKeyboard(chatId) });
        }
    }

    // Пользовательские колбэки мастеров
    if (data === 'wiz_total') {
        session.step = 'total_regmid';
        session.data = {};
        return sendMessage(chatId, `🚀 <b>Калькулятор итоговой оценки (Шаг 1 из 2):</b>\n\nВведи твой балл за <b>РегМид</b> (число от 0 до 100).\n<i>Например:</i> <code>85</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_gpa') {
        session.step = 'gpa_input';
        session.data = {};
        return sendMessage(chatId, `📊 <b>Калькулятор GPA за триместр:</b>\n\nОтправь оценки и кредиты предметов через запятую.\n<b>Формат:</b> <code>Оценка Кредиты</code>\n\n<i>Пример:</i> <code>90 3, 85 4, 95 2</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_cgpa' || data === 'wiz_cum') {
        session.step = 'cgpa_input';
        session.data = {};
        return sendMessage(chatId, `📈 <b>Кумулятивный GPA (CGPA):</b>\n\nОтправь GPA и количество кредитов за каждый триместр через запятую.\n<b>Формат:</b> <code>GPA Кредиты</code>\n\n<i>Пример:</i> <code>3.5 15, 3.8 20, 3.2 18</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_att') {
        session.step = 'att_lessons';
        session.data = {};
        return sendMessage(chatId, `📋 <b>Калькулятор посещаемости (Шаг 1 из 2):</b>\n\nСколько занятий (академ. часов по 50 минут) в неделю по предмету?\n\n💡 <i><b>Справка:</b> 1 занятие = 50 минут. Если пара сдвоенная (100 минут) — считайте её как <b>2 занятия</b> в журнале!</i>\n<i>Введи число от 1 до 20 (например: <code>3</code> или <code>4</code>)</i>`, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_conv') {
        session.step = 'conv_input';
        session.data = {};
        return sendMessage(chatId, `🔄 <b>Конвертер оценок в GPA:</b>\n\nВведи процентную оценку (число от 0 до 100).\n<i>Например:</i> <code>87</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_feed') {
        session.step = 'feed_input';
        session.data = {};
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const feedText = isGauharUser
            ? `💬 <b>Служба поддержки и отзывов:</b>\n\nГаухар, ты точно хотела написать разработчику или случайно забыла, куда нажимала? 😉 Пиши свой вопрос или идею — создатель бота всё равно прочитает первым! 🫡`
            : `💬 <b>Служба поддержки и отзывов:</b>\n\nНапишите ваше предложение, вопрос или сообщение об ошибке. Администратор получит его и ответит вам!`;
        return sendMessage(chatId, feedText, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_support') {
        await statsEngine.recordFinancialEvent({ finAction: 'support_view', platform: 'bot' }).catch(() => { });
        const supportReply = getBotSupportResponse();
        return sendMessage(chatId, supportReply.text, {
            ...(supportReply.reply_markup ? { reply_markup: supportReply.reply_markup } : {}),
            disable_web_page_preview: true
        });
    }

    if (data === 'wiz_tracker') {
        session.step = 'tracker_input';
        return sendMessage(chatId, `🎓 <b>Трекер предметов и шансов на стипендию:</b>\n\nОтправь список предметов с баллами за РегМид и РегЭнд (по одному на строку):\n<code>Матанализ 80 85\nАлгоритмы 75 80\nАнглийский 90 95</code>\n\n<i>Формат:</i> <code>[Название] РегМид РегЭнд [Файнал]</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_templates') {
        session.step = 'template_input';
        return sendMessage(chatId, `📚 <b>Предметные шаблоны (произвольные веса):</b>\n\nОтправь пары <code>Вес:Балл</code> (сумма весов = 100%):\n` +
            `• <b>Стандарт (30/30/40):</b> <code>30:85, 30:90, 40:80</code>\n` +
            `• <b>Лабы 40% (40/20/40):</b> <code>Лабы 40:95, Квизы 20:80, Файнал 40:75</code>\n` +
            `• <b>Квизы 40% (20/40/40):</b> <code>20:90, 40:85, 40:80</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (data === 'wiz_help') {
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(actorId);
        return sendMessage(chatId, getFoolproofHelpText(isGauharUser), {
            reply_markup: getCalculatorsInlineKeyboard()
        });
    }

    if (data === 'wiz_cookie_guide' || data === 'show_cookie_guide') {
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const guide = getCookieGuideText(isGauharUser);
        return sendMessage(chatId, guide, {
            reply_markup: getMainKeyboard(chatId),
            disable_web_page_preview: true
        });
    }

    if (data === 'user_quizzes_refresh') {
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const refreshText = isGauharUser
            ? '⏳ <i>Обновляю квизы для Гаухар... Спойлер: проверь дедлайны ещё раз! 🔍</i>'
            : '⏳ <i>Обновляю список квизов...</i>';
        await sendMessage(chatId, refreshText);
        const userSid = await aitu.getUserSession(chatId);
        if (!userSid) {
            return sendMessage(chatId, '⚠️ Сессия не найдена. Отправьте команду /set_cookie ВАШ_SESSION_ID.');
        }
        const result = await aitu.getUpcomingQuizzesForUser(chatId, true);
        const msgText = aitu.formatQuizzesMessage(result, isGauharUser, false, 'week');
        return sendMessage(chatId, msgText, {
            reply_markup: getLearnSessionKeyboard(result, 'week'),
            disable_web_page_preview: true
        });
    }

    if (data === 'user_logout') {
        await aitu.deleteUserSession(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const logoutNote = isGauharUser
            ? '🚪 <b>Гаухар, твоя сессия отключена.</b>\nАвтоматические напоминания остановлены. Теперь вся надежда только на твою память! 😅'
            : '🚪 <b>Ваша сессия отключена.</b>\nАвтоматические напоминания остановлены.';
        return sendMessage(chatId, logoutNote, {
            reply_markup: getMainKeyboard(chatId)
        });
    }

    if (data === 'user_lms_refresh') {
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const refreshText = isGauharUser
            ? '⏳ <i>Обновляю дедлайны LMS для Гаухар... Спойлер: лабы сами себя не сдадут! 🔍</i>'
            : '⏳ <i>Обновляю список дедлайнов LMS...</i>';
        await sendMessage(chatId, refreshText);
        const userLms = await lms.getUserLmsSession(chatId);
        if (!userLms) {
            return sendMessage(chatId, '⚠️ Сессия LMS не найдена. Отправьте команду /set_lms ВАШ_MOODLESESSION.');
        }
        const result = await lms.getUpcomingDeadlinesForUser(chatId, true);
        const msgText = lms.formatLmsDeadlinesMessage(result, isGauharUser, false, 'week');
        return sendMessage(chatId, msgText, {
            reply_markup: getLmsSessionKeyboard(result, 'week'),
            disable_web_page_preview: true
        });
    }

    if (data === 'user_lms_logout') {
        await lms.deleteUserLmsSession(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const logoutNote = isGauharUser
            ? '🚪 <b>Гаухар, напоминания LMS отключены.</b>\nАвтоматические сигналы по заданиям остановлены. Не забудь сдать лабы! 😅'
            : '🚪 <b>Сессия Moodle LMS отключена.</b>\nАвтоматические напоминания о дедлайнах заданий остановлены.';
        return sendMessage(chatId, logoutNote, {
            reply_markup: getMainKeyboard(chatId)
        });
    }

    // Режим всего семестра для LMS
    if (data === 'lms_view_all') {
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = lms.formatLmsDeadlinesMessage(result, isGauharUser, false, 'all');
        const sessionKeyboard = getLmsSessionKeyboard(result, 'all');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
    }

    // Режим текущей недели для LMS
    if (data === 'lms_view_week') {
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = lms.formatLmsDeadlinesMessage(result, isGauharUser, false, 'week');
        const sessionKeyboard = getLmsSessionKeyboard(result, 'week');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
    }

    // Меню фильтрации по курсам для LMS
    if (data === 'lms_courses_menu') {
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const allEvts = (result && (result.allEvents || result.academicEvents)) ? (result.allEvents || result.academicEvents) : [];
        const courses = [...new Set(allEvts.map(e => e.courseName).filter(Boolean))];
        if (courses.length === 0) {
            await answerCallbackQuery(cq.id, 'Курсы с дедлайнами не найдены', true);
            return;
        }
        userCourseListMemory.set(String(chatId) + '_lms', courses);
        const buttons = [];
        for (let i = 0; i < courses.length; i++) {
            const cName = courses[i];
            const shortName = cName.length > 28 ? cName.slice(0, 25) + '...' : cName;
            buttons.push([{ text: `📚 ${shortName}`, callback_data: `lms_c_${i}` }]);
        }
        buttons.push([{ text: '◀️ Назад к дедлайнам', callback_data: 'lms_view_week' }]);
        const promptMsg = `🔍 <b>Выберите предмет для фильтрации дедлайнов LMS:</b>`;
        if (messageId) {
            return editMessageText(chatId, messageId, promptMsg, { reply_markup: { inline_keyboard: buttons } });
        }
        return sendMessage(chatId, promptMsg, { reply_markup: { inline_keyboard: buttons } });
    }

    // Фильтр по конкретному курсу для LMS
    if (data.startsWith('lms_c_')) {
        const idx = parseInt(data.replace('lms_c_', ''), 10);
        const courses = userCourseListMemory.get(String(chatId) + '_lms') || [];
        const targetCourse = courses[idx] || null;
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = lms.formatLmsDeadlinesMessage(result, isGauharUser, false, 'course', targetCourse);
        const sessionKeyboard = getLmsSessionKeyboard(result, 'course');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
    }

    // Режим всего семестра для Learn
    if (data === 'learn_view_all') {
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = aitu.formatQuizzesMessage(result, isGauharUser, false, 'all');
        const sessionKeyboard = getLearnSessionKeyboard(result, 'all');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
    }

    // Режим текущей недели для Learn
    if (data === 'learn_view_week') {
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = aitu.formatQuizzesMessage(result, isGauharUser, false, 'week');
        const sessionKeyboard = getLearnSessionKeyboard(result, 'week');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
    }

    // Меню фильтрации по курсам для Learn
    if (data === 'learn_courses_menu') {
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const allQ = (result && result.quizzes) ? result.quizzes : [];
        const courses = [...new Set(allQ.map(q => q.courseName).filter(Boolean))];
        if (courses.length === 0) {
            await answerCallbackQuery(cq.id, 'Курсы с квизами не найдены', true);
            return;
        }
        userCourseListMemory.set(String(chatId) + '_learn', courses);
        const buttons = [];
        for (let i = 0; i < courses.length; i++) {
            const cName = courses[i];
            const shortName = cName.length > 28 ? cName.slice(0, 25) + '...' : cName;
            buttons.push([{ text: `📝 ${shortName}`, callback_data: `learn_c_${i}` }]);
        }
        buttons.push([{ text: '◀️ Назад к квизам', callback_data: 'learn_view_week' }]);
        const promptMsg = `🔍 <b>Выберите предмет для фильтрации квизов Learn:</b>`;
        if (messageId) {
            return editMessageText(chatId, messageId, promptMsg, { reply_markup: { inline_keyboard: buttons } });
        }
        return sendMessage(chatId, promptMsg, { reply_markup: { inline_keyboard: buttons } });
    }

    // Фильтр по конкретному курсу для Learn
    if (data.startsWith('learn_c_')) {
        const idx = parseInt(data.replace('learn_c_', ''), 10);
        const courses = userCourseListMemory.get(String(chatId) + '_learn') || [];
        const targetCourse = courses[idx] || null;
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = aitu.formatQuizzesMessage(result, isGauharUser, false, 'course', targetCourse);
        const sessionKeyboard = getLearnSessionKeyboard(result, 'course');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard, disable_web_page_preview: true });
    }

    // Меню отметки сданных заданий LMS
    if (data === 'lms_mark_menu') {
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const menu = buildLmsMarkMenu(result, isGauharUser);
        if (messageId) {
            return editMessageText(chatId, messageId, menu.text, { reply_markup: menu.reply_markup });
        }
        return sendMessage(chatId, menu.text, { reply_markup: menu.reply_markup });
    }

    // Отметка конкретного задания LMS как сданного (мультивыбор: остается в меню)
    if (data.startsWith('mark_lms_')) {
        const eventId = data.replace('mark_lms_', '').trim();
        await lms.markLmsEventCompleted(chatId, eventId);
        await answerCallbackQuery(cq.id, '✅ Задание отмечено как сданное!', false);
        const refreshed = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const menu = buildLmsMarkMenu(refreshed, isGauharUser);
        if (messageId) {
            return editMessageText(chatId, messageId, menu.text, { reply_markup: menu.reply_markup }).catch(err => {
                if (!err.message?.includes('message is not modified')) {
                    console.error('editMessageText mark_lms error:', err.message);
                }
            });
        }
        return sendMessage(chatId, menu.text, { reply_markup: menu.reply_markup });
    }

    // Отметка ВСЕХ заданий LMS как сданных в один клик
    if (data === 'mark_all_lms') {
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const active = (result && result.activeAcademicEvents)
            ? result.activeAcademicEvents
            : (result?.academicEvents ? result.academicEvents.filter(e => !e.isCompleted) : []);
        const activeIds = active.map(e => e.id).filter(Boolean);
        if (activeIds.length > 0) {
            await lms.markAllLmsEventsCompleted(chatId, activeIds);
            await answerCallbackQuery(cq.id, `🎉 Все задания LMS (${activeIds.length}) отмечены как сданные!`, false);
        } else {
            await answerCallbackQuery(cq.id, 'У вас нет активных заданий в LMS!', true);
        }
        const refreshed = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const menu = buildLmsMarkMenu(refreshed, isGauharUser);
        if (messageId) {
            return editMessageText(chatId, messageId, menu.text, { reply_markup: menu.reply_markup }).catch(err => {
                if (!err.message?.includes('message is not modified')) {
                    console.error('editMessageText mark_all_lms error:', err.message);
                }
            });
        }
        return sendMessage(chatId, menu.text, { reply_markup: menu.reply_markup });
    }

    // Просмотр сданных заданий LMS
    if (data === 'lms_show_completed') {
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = lms.formatLmsDeadlinesMessage(result, isGauharUser, true);
        const buttons = [];
        const completed = (result && result.completedAcademicEvents) ? result.completedAcademicEvents : [];
        if (completed.length > 0) {
            buttons.push([{ text: `↩️ Вернуть ВСЕ в активные (${completed.length})`, callback_data: 'unmark_all_lms' }]);
        }
        for (const ev of completed.slice(0, 15)) {
            const shortTitle = ev.title.length > 25 ? ev.title.slice(0, 22) + '...' : ev.title;
            buttons.push([{
                text: `↩️ Вернуть: ${shortTitle}`,
                callback_data: `unmark_lms_${String(ev.id).slice(0, 45)}`
            }]);
        }
        buttons.push([{ text: '◀️ Назад к активным дедлайнам', callback_data: 'user_lms_refresh' }]);
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: { inline_keyboard: buttons } });
        }
        return sendMessage(chatId, msgText, { reply_markup: { inline_keyboard: buttons } });
    }

    // Возврат ВСЕХ заданий LMS в активные
    if (data === 'unmark_all_lms') {
        await lms.clearUserCompletedLmsEvents(chatId);
        await answerCallbackQuery(cq.id, '↩️ Все задания возвращены в активные!', false);
        const refreshed = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = lms.formatLmsDeadlinesMessage(refreshed, isGauharUser);
        const sessionKeyboard = getLmsSessionKeyboard(refreshed, 'active');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard });
    }

    // Возврат одного задания LMS в активные
    if (data.startsWith('unmark_lms_')) {
        const eventId = data.replace('unmark_lms_', '').trim();
        await lms.unmarkLmsEventCompleted(chatId, eventId);
        await answerCallbackQuery(cq.id, '↩️ Задание возвращено в активные дедлайны!', false);
        const refreshed = await lms.getUpcomingDeadlinesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        if (refreshed.completedCount > 0) {
            const msgText = lms.formatLmsDeadlinesMessage(refreshed, isGauharUser, true);
            const buttons = [];
            buttons.push([{ text: `↩️ Вернуть ВСЕ в активные (${refreshed.completedCount})`, callback_data: 'unmark_all_lms' }]);
            for (const ev of refreshed.completedAcademicEvents.slice(0, 15)) {
                const shortTitle = ev.title.length > 25 ? ev.title.slice(0, 22) + '...' : ev.title;
                buttons.push([{
                    text: `↩️ Вернуть: ${shortTitle}`,
                    callback_data: `unmark_lms_${String(ev.id).slice(0, 45)}`
                }]);
            }
            buttons.push([{ text: '◀️ Назад к активным дедлайнам', callback_data: 'user_lms_refresh' }]);
            if (messageId) {
                return editMessageText(chatId, messageId, msgText, { reply_markup: { inline_keyboard: buttons } });
            }
            return sendMessage(chatId, msgText, { reply_markup: { inline_keyboard: buttons } });
        } else {
            const msgText = lms.formatLmsDeadlinesMessage(refreshed, isGauharUser);
            const sessionKeyboard = getLmsSessionKeyboard(refreshed, 'active');
            if (messageId) {
                return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard });
            }
            return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard });
        }
    }

    // Меню отметки сданных квизов Learn
    if (data === 'learn_mark_menu') {
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const menu = buildLearnMarkMenu(result, isGauharUser);
        if (messageId) {
            return editMessageText(chatId, messageId, menu.text, { reply_markup: menu.reply_markup });
        }
        return sendMessage(chatId, menu.text, { reply_markup: menu.reply_markup });
    }

    // Отметка конкретного квиза Learn как сданного (мультивыбор: остается в меню)
    if (data.startsWith('mark_lrn_')) {
        const quizId = data.replace('mark_lrn_', '').trim();
        await aitu.markQuizCompleted(chatId, quizId);
        await answerCallbackQuery(cq.id, '✅ Квиз отмечен как сданный!', false);
        const refreshed = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const menu = buildLearnMarkMenu(refreshed, isGauharUser);
        if (messageId) {
            return editMessageText(chatId, messageId, menu.text, { reply_markup: menu.reply_markup }).catch(err => {
                if (!err.message?.includes('message is not modified')) {
                    console.error('editMessageText mark_lrn error:', err.message);
                }
            });
        }
        return sendMessage(chatId, menu.text, { reply_markup: menu.reply_markup });
    }

    // Отметка ВСЕХ квизов Learn как сданных в один клик
    if (data === 'mark_all_lrn') {
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const active = (result && result.activeQuizzes)
            ? result.activeQuizzes
            : (result?.quizzes ? result.quizzes.filter(q => !q.isPast && !q.isCompleted) : []);
        const activeIds = active.map(q => q.shortId || q.id || q.blockId).filter(Boolean);
        if (activeIds.length > 0) {
            await aitu.markAllQuizzesCompleted(chatId, activeIds);
            await answerCallbackQuery(cq.id, `🎉 Все квизы (${activeIds.length}) отмечены как сданные!`, false);
        } else {
            await answerCallbackQuery(cq.id, 'У вас нет активных несданных квизов!', true);
        }
        const refreshed = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const menu = buildLearnMarkMenu(refreshed, isGauharUser);
        if (messageId) {
            return editMessageText(chatId, messageId, menu.text, { reply_markup: menu.reply_markup }).catch(err => {
                if (!err.message?.includes('message is not modified')) {
                    console.error('editMessageText mark_all_lrn error:', err.message);
                }
            });
        }
        return sendMessage(chatId, menu.text, { reply_markup: menu.reply_markup });
    }

    // Просмотр сданных квизов Learn
    if (data === 'learn_show_completed') {
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = aitu.formatQuizzesMessage(result, isGauharUser, true);
        const buttons = [];
        const completed = (result && result.completedQuizzes) ? result.completedQuizzes : [];
        if (completed.length > 0) {
            buttons.push([{ text: `↩️ Вернуть ВСЕ в активные (${completed.length})`, callback_data: 'unmark_all_lrn' }]);
        }
        for (const q of completed.slice(0, 15)) {
            const shortTitle = q.title.length > 25 ? q.title.slice(0, 22) + '...' : q.title;
            const qId = q.shortId || q.id || q.blockId;
            buttons.push([{
                text: `↩️ Вернуть: ${shortTitle}`,
                callback_data: `unmark_lrn_${String(qId).slice(0, 45)}`
            }]);
        }
        buttons.push([{ text: '◀️ Назад к активным квизам', callback_data: 'user_quizzes_refresh' }]);
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: { inline_keyboard: buttons } });
        }
        return sendMessage(chatId, msgText, { reply_markup: { inline_keyboard: buttons } });
    }

    // Возврат ВСЕХ квизов Learn в активные
    if (data === 'unmark_all_lrn') {
        await aitu.clearUserCompletedQuizzes(chatId);
        await answerCallbackQuery(cq.id, '↩️ Все квизы возвращены в активные!', false);
        const refreshed = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const msgText = aitu.formatQuizzesMessage(refreshed, isGauharUser);
        const sessionKeyboard = getLearnSessionKeyboard(refreshed, 'active');
        if (messageId) {
            return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard });
        }
        return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard });
    }

    // Возврат одного квиза Learn в активные
    if (data.startsWith('unmark_lrn_')) {
        const quizId = data.replace('unmark_lrn_', '').trim();
        await aitu.unmarkQuizCompleted(chatId, quizId);
        await answerCallbackQuery(cq.id, '↩️ Квиз возвращен в активные!', false);
        const refreshed = await aitu.getUpcomingQuizzesForUser(chatId);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        if (refreshed.completedCount > 0) {
            const msgText = aitu.formatQuizzesMessage(refreshed, isGauharUser, true);
            const buttons = [];
            buttons.push([{ text: `↩️ Вернуть ВСЕ в активные (${refreshed.completedCount})`, callback_data: 'unmark_all_lrn' }]);
            for (const q of refreshed.completedQuizzes.slice(0, 15)) {
                const shortTitle = q.title.length > 25 ? q.title.slice(0, 22) + '...' : q.title;
                const qId = q.shortId || q.id || q.blockId;
                buttons.push([{
                    text: `↩️ Вернуть: ${shortTitle}`,
                    callback_data: `unmark_lrn_${String(qId).slice(0, 45)}`
                }]);
            }
            buttons.push([{ text: '◀️ Назад к активным квизам', callback_data: 'user_quizzes_refresh' }]);
            if (messageId) {
                return editMessageText(chatId, messageId, msgText, { reply_markup: { inline_keyboard: buttons } });
            }
            return sendMessage(chatId, msgText, { reply_markup: { inline_keyboard: buttons } });
        } else {
            const msgText = aitu.formatQuizzesMessage(refreshed, isGauharUser);
            const sessionKeyboard = getLearnSessionKeyboard(refreshed, 'active');
            if (messageId) {
                return editMessageText(chatId, messageId, msgText, { reply_markup: sessionKeyboard });
            }
            return sendMessage(chatId, msgText, { reply_markup: sessionKeyboard });
        }
    }

    // Отметка всего (и LMS, и Learn)
    if (data === 'mark_all_everything') {
        let totalCount = 0;
        const [lmsRes, aituRes] = await Promise.all([
            lms.getUpcomingDeadlinesForUser(chatId),
            aitu.getUpcomingQuizzesForUser(chatId)
        ]);
        const activeLms = (lmsRes && lmsRes.activeAcademicEvents)
            ? lmsRes.activeAcademicEvents
            : (lmsRes?.academicEvents ? lmsRes.academicEvents.filter(e => !e.isCompleted) : []);
        const lmsIds = activeLms.map(e => e.id).filter(Boolean);
        if (lmsIds.length > 0) {
            await lms.markAllLmsEventsCompleted(chatId, lmsIds);
            totalCount += lmsIds.length;
        }
        const activeLearn = (aituRes && aituRes.activeQuizzes)
            ? aituRes.activeQuizzes
            : (aituRes?.quizzes ? aituRes.quizzes.filter(q => !q.isPast && !q.isCompleted) : []);
        const aituIds = activeLearn.map(q => q.shortId || q.id || q.blockId).filter(Boolean);
        if (aituIds.length > 0) {
            await aitu.markAllQuizzesCompleted(chatId, aituIds);
            totalCount += aituIds.length;
        }
        await answerCallbackQuery(cq.id, `🎉 Все задачи (${totalCount}) отмечены как сданные!`, false);
        const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(chatId);
        const finishMsg = isGauharUser
            ? `🎉 <b>Гаухар, вообще всё сдано!</b> 🧠✨\n\nВсе активные лабы LMS и квизы Learn отмечены как сданные. Бот отключил все сигналы тревоги 🔕\n\nМожешь спокойно отдыхать!`
            : `🎉 <b>Все задания LMS и квизы Learn отмечены как сданные!</b>\n\nБот отключил по ним утренние дайджесты и экстренные напоминания 🔕`;
        const buttons = [
            [{ text: '◀️ В главное меню', callback_data: 'user_main_menu' }]
        ];
        if (messageId) {
            return editMessageText(chatId, messageId, finishMsg, { reply_markup: { inline_keyboard: buttons } });
        }
        return sendMessage(chatId, finishMsg, { reply_markup: { inline_keyboard: buttons } });
    }

    if (data.startsWith('add_final_')) {
        const parts = data.split('_');
        const rm = parts[2];
        const re = parts[3];
        session.step = 'total_final';
        session.data = { rm, re };
        return sendMessage(chatId, `📝 Введи полученную или ожидаемую оценку за <b>Файнал (экзамен)</b> от 0 до 100:\n<i>Например:</i> <code>85</code>`, { reply_markup: getCancelKeyboard() });
    }
}

// Вспомогательные функции подключения LMS и Learn

function extractLmsCalendarOrCookie(input) {
    if (!input || typeof input !== 'string') return null;
    const str = input.trim();

    // 1. Прямая ссылка на экспорт календаря Moodle LMS (https / http / webcal)
    // Например: https://lms.astanait.edu.kz/calendar/export_execute.php?userid=18258&authtoken=0d3c12c531aeec350de2ca7cc064e882f761b418&preset_what=all&preset_time=recentupcoming
    const calMatch = str.match(/(?:https?:\/\/|webcal:\/\/)[^\s<>"]*lms\.astanait\.edu\.kz\/calendar\/export_execute\.php[^\s<>"]*/i) ||
        str.match(/(?:https?:\/\/|webcal:\/\/)?[^\s<>"]*lms\.astanait\.edu\.kz\/[^?\s<>"]*export_execute\.php\?[^\s<>"]*(?:authtoken|userid)=[^\s<>"]*/i);
    if (calMatch) {
        let url = calMatch[0];
        if (url.startsWith('webcal://')) {
            url = 'https://' + url.slice(9);
        } else if (!url.startsWith('http://') && !url.startsWith('https://')) {
            url = 'https://' + url;
        }
        if (typeof lms.isAllowedLmsUrl === 'function' && !lms.isAllowedLmsUrl(url)) {
            return null;
        }
        return url;
    }

    // 2. Кука MoodleSession (MoodleSession=... или moodlesession: ...)
    if ((str.startsWith('[') && str.endsWith(']')) || (str.startsWith('{') && str.endsWith('}'))) {
        try {
            const parsed = JSON.parse(str);
            if (Array.isArray(parsed)) {
                const item = parsed.find(c => c && typeof c.name === 'string' && c.name.toLowerCase() === 'moodlesession');
                if (item && item.value) {
                    let v = String(item.value).replace(/^["']+|["']+$/g, '').trim();
                    if (/^[a-zA-Z0-9_\-]{16,128}$/.test(v)) return v;
                }
            }
        } catch { }
    }

    const moodleMatch = str.match(/(?:moodlesession)\s*[:=]\s*["']?([a-zA-Z0-9_\-]+)["']?/i);
    if (moodleMatch && moodleMatch[1]) {
        return moodleMatch[1];
    }

    return null;
}

/**
 * Извлечение и санитайзинг cookie sessionid для AITU Learn
 * Поддерживает:
 * - Прямой ввод токена со спецсимволами (пайпы ||, двоеточия, точки, base64, тильды, проценты)
 * - Форматы: sessionid=..., sessionid: ..., Cookie: sessionid=...
 * - Значения в одинарных или двойных кавычках: "..."
 * - JSON-экспорт из расширения Cookie-Editor (массив объектов или объект)
 * - Отсечение хвостовых атрибутов cookies (; Path=/...)
 * - Проверка на отсутствие пробелов, CRLF (\r, \n), точек с запятой (;) и опасных символов (<, >)
 */
function parseAndSanitizeSessionId(input) {
    if (!input || typeof input !== 'string') return null;
    let str = input.trim();

    // 1. Проверяем JSON-экспорт из расширения Cookie-Editor
    if ((str.startsWith('[') && str.endsWith(']')) || (str.startsWith('{') && str.endsWith('}'))) {
        try {
            const parsed = JSON.parse(str);
            if (Array.isArray(parsed)) {
                const item = parsed.find(c => c && typeof c.name === 'string' && c.name.toLowerCase() === 'sessionid');
                if (item && item.value) {
                    str = String(item.value).trim();
                }
            } else if (parsed && typeof parsed === 'object') {
                if (parsed.name && String(parsed.name).toLowerCase() === 'sessionid' && parsed.value) {
                    str = String(parsed.value).trim();
                } else if (parsed.sessionid) {
                    str = String(parsed.sessionid).trim();
                }
            }
        } catch {
            // Не является валидным JSON, продолжаем как обычный текст
        }
    }

    // 2. Извлечение значения из формата sessionid=... или sessionid: ... или Cookie: sessionid=...
    const headerMatch = str.match(/(?:^|;\s*|\b)sessionid\s*[:=]\s*([^;]+)/i);
    if (headerMatch && headerMatch[1]) {
        str = headerMatch[1].trim();
    } else {
        // Удаляем ведущий префикс sessionid= или sessionid: если остался
        str = str.replace(/^(?:sessionid\s*[:=]\s*)/i, '').trim();
    }

    // 3. Снятие обрамляющих одинарных и двойных кавычек
    str = str.replace(/^["']+|["']+$/g, '').trim();

    // 4. Отрезаем хвостовые параметры cookie, если они попали в строку (например ; Path=/...)
    if (str.includes(';')) {
        str = str.split(';')[0].trim();
    }

    // 5. Повторное снятие кавычек на случай sessionid="value";
    str = str.replace(/^["']+|["']+$/g, '').trim();

    // 6. Валидация по безопасности и длине
    // Запрещаем пробелы, табуляции, переводы строк (\r, \n) и опасные разделители (;, <, >)
    // Разрешаем буквы, цифры и безопасные символы токенов/подписей/base64/pipes:
    // a-zA-Z0-9 _ - . : | = + / ~ % @ $ ! ^
    if (!/^[a-zA-Z0-9_\-.:|=+/~%@$!^]{16,4096}$/.test(str)) {
        return null;
    }

    return str;
}

function extractLearnSessionId(input) {
    if (!input || typeof input !== 'string') return null;
    const str = input.trim();

    // 1. Если это JSON от Cookie-Editor
    if ((str.startsWith('[') && str.endsWith(']')) || (str.startsWith('{') && str.endsWith('}'))) {
        const clean = parseAndSanitizeSessionId(str);
        if (clean) return clean;
    }

    // 2. Явное указание sessionid=... или sessionid: ...
    if (/(?:^|;\s*|\b)sessionid\s*[:=]/i.test(str)) {
        return parseAndSanitizeSessionId(str);
    }

    return null;
}

/**
 * Извлечение ID студента из текста сообщения, на которое отвечает администратор
 */
function extractTargetIdFromReply(replyText) {
    if (!replyText || typeof replyText !== 'string') return null;
    const match = replyText.match(/\(ID:\s*(?:<code>)?(-?\d{4,16})(?:<\/code>)?\)/i) ||
        replyText.match(/\/reply\s+(-?\d{4,16})/i) ||
        replyText.match(/ID:\s*(?:<code>)?(-?\d{4,16})(?:<\/code>)?/i);
    return match ? match[1] : null;
}

async function executeSetLms(chatId, val, isGauharUser) {
    let cleanVal = String(val).trim();
    if (cleanVal.startsWith('webcal://')) {
        cleanVal = 'https://' + cleanVal.slice(9);
    }

    const isUrl = /^(?:https?:\/\/|webcal:\/\/|\/\/|[a-zA-Z0-9-]+\.[a-zA-Z]{2,}(?:\/|\?|#|$))/i.test(cleanVal);
    if (isUrl) {
        if (!cleanVal.startsWith('http://') && !cleanVal.startsWith('https://')) {
            cleanVal = 'https://' + cleanVal.replace(/^\/\//, '');
        }
        if (typeof lms.isAllowedLmsUrl === 'function' && !lms.isAllowedLmsUrl(cleanVal)) {
            return sendMessage(chatId, '⚠️ <b>Недопустимая ссылка на календарь:</b>\nРазрешены только официальные ссылки экспорта календаря на домене <code>lms.astanait.edu.kz</code>.', {
                reply_markup: getMainKeyboard(chatId)
            });
        }
    } else {
        // Если это не URL, проверяем формат cookie MoodleSession
        let cleanCookie = cleanVal.replace(/^MoodleSession\s*[:=]\s*/i, '').replace(/^["']+|["']+$/g, '').trim();
        if (!/^[a-zA-Z0-9_\-]{16,128}$/.test(cleanCookie)) {
            return sendMessage(chatId, '⚠️ <b>Некорректный формат:</b>\nОтправьте официальную ссылку экспорта календаря (<code>https://lms.astanait.edu.kz/calendar/export_execute.php?...</code>) или актуальное значение <code>MoodleSession</code> из браузера.', {
                reply_markup: getMainKeyboard(chatId)
            });
        }
    }

    const limitCheck = await lms.canUserSubscribe(chatId);
    if (!limitCheck.allowed) {
        return sendMessage(chatId, limitCheck.message, { reply_markup: getMainKeyboard(chatId) });
    }

    await sendMessage(chatId, isUrl
        ? '⏳ <i>Проверяю ссылку календаря lms.astanait.edu.kz...</i>'
        : '⏳ <i>Проверяю подключение к lms.astanait.edu.kz и генерирую вечный токен...</i>');
    const testRes = await lms.getUpcomingDeadlines(cleanVal, true);
    if (testRes.isStale) {
        return sendMessage(chatId, '⚠️ <b>Не удалось подтвердить подключение к LMS. Попробуйте позже.</b>\n\n' +
            lms.formatLmsDeadlinesMessage(testRes, isGauharUser), {
            reply_markup: getMainKeyboard(chatId),
            disable_web_page_preview: true
        });
    }
    if (testRes.ok) {
        await lms.saveUserLmsSession(chatId, testRes.calendarUrl || cleanVal);
        let sourceHost = 'lms.astanait.edu.kz';
        try {
            const targetUrl = testRes.calendarUrl || (cleanVal.startsWith('http') ? cleanVal : null);
            if (targetUrl) {
                sourceHost = new URL(targetUrl).hostname.toLowerCase();
            }
        } catch {
            sourceHost = 'lms.astanait.edu.kz';
        }

        const successNote = isGauharUser
            ? `🎉 <b>Гаухар, Moodle LMS успешно подключен!</b> 🧠✨\n` +
            `🌐 <b>Источник:</b> <code>${sourceHost}</code>\n` +
            `Найдено активных дедлайнов: <b>${testRes.quizzesCount}</b>\n\n` +
            `✅ ${isUrl ? 'Подключён вечный токен' : 'Сгенерирован вечный токен'}: куки больше обновлять не нужно! Бот будет присылать напоминания каждое утро в 08:00 и за 1 час до дедлайна лично тебе.\n\n`
            : `🎉 <b>Moodle LMS успешно подключен!</b>\n` +
            `🌐 <b>Источник:</b> <code>${sourceHost}</code>\n` +
            `Найдено активных дедлайнов: <b>${testRes.quizzesCount}</b>\n\n` +
            `✅ ${isUrl ? 'Подключён вечный токен календаря' : 'Сгенерирован вечный токен календаря'}: сессия не истечет через 20 минут. Напоминания включены!\n\n`;

        return sendMessage(chatId, successNote + lms.formatLmsDeadlinesMessage(testRes, isGauharUser), {
            reply_markup: getMainKeyboard(chatId),
            disable_web_page_preview: true
        });
    } else {
        const advice = testRes.retryLater ? '' : '\n\nУбедитесь, что скопировали корректную ссылку на экспорт календаря или актуальное значение <code>MoodleSession</code> из lms.astanait.edu.kz.';
        return sendMessage(chatId, '⚠️ <b>Ошибка подключения к LMS:</b> ' + esc(testRes.error) + advice, {
            reply_markup: getMainKeyboard(chatId)
        });
    }
}

async function executeSetLearnCookie(chatId, cookieVal, isGauharUser) {
    const limitCheck = await aitu.canUserSubscribe(chatId);
    if (!limitCheck.allowed) {
        return sendMessage(chatId, limitCheck.message, { reply_markup: getMainKeyboard(chatId) });
    }

    const cleanSid = parseAndSanitizeSessionId(cookieVal);
    if (!cleanSid) {
        return sendMessage(chatId, '⚠️ <b>Некорректный формат sessionid:</b>\nЗначение должно содержать актуальный токен сессии (длина от 16 символов без пробелов и точек с запятой).\n\nВы можете скопировать значение строки <code>sessionid</code> из браузера или отправить JSON из расширения <b>Cookie-Editor</b>.\nНапишите <code>/cookie</code> для пошаговой инструкции.', {
            reply_markup: getMainKeyboard(chatId)
        });
    }

    await sendMessage(chatId, '⏳ <i>Проверяю подключение к learn.astanait.edu.kz...</i>');
    const testRes = await aitu.getUpcomingQuizzes(cleanSid);
    if (testRes.ok) {
        await aitu.saveUserSession(chatId, cleanSid);
        const successNote = isGauharUser
            ? `🎉 <b>Гаухар, сессия успешно подключена!</b> 🧠✨\nНайдено дедлайнов: <b>${testRes.quizzes.length}</b>\n\n` +
            `✅ Теперь бот каждое утро в 08:00 и за 1 час до каждого дедлайна будет присылать персональные сигналы тревоги лично тебе, чтобы ты ничего не пропустила!\n\n`
            : `🎉 <b>Успешно подключено к AITU!</b>\nНайдено дедлайнов: <b>${testRes.quizzes.length}</b>\n\n` +
            `✅ Теперь бот каждое утро в 08:00 и экстренно за 1 час до дедлайна будет присылать персональные напоминания лично тебе!\n\n`;

        return sendMessage(chatId, successNote + aitu.formatQuizzesMessage(testRes, isGauharUser, false, 'week'), {
            reply_markup: getMainKeyboard(chatId),
            disable_web_page_preview: true
        });
    } else {
        return sendMessage(chatId, '⚠️ <b>Ошибка проверки сессии:</b> ' + esc(testRes.error) + '\n\nУбедитесь, что вы скопировали актуальный <code>sessionid</code> из браузера после входа в learn.astanait.edu.kz.', {
            reply_markup: getMainKeyboard(chatId)
        });
    }
}

// Обработка входящих текстовых сообщений

async function handleMessage(msg) {
    if (!msg || !msg.text) return;

    const chatId = msg.chat.id;
    const chatType = msg.chat?.type;
    const isGroup = chatType === 'group' || chatType === 'supergroup';
    const senderId = msg.from?.id ? String(msg.from.id) : String(chatId);
    const sessionKey = isGroup ? `${chatId}:${senderId}` : String(chatId);

    // Group-aware local sendMessage: automatically attaches reply_to_message_id in groups
    async function sendMessage(targetChatId, textToSend, options = {}) {
        const mergedOpts = { ...options };
        if (isGroup && targetChatId === chatId && msg.message_id && !mergedOpts.reply_to_message_id) {
            mergedOpts.reply_to_message_id = msg.message_id;
        }
        return rawSendMessage(targetChatId, textToSend, mergedOpts);
    }

    function clearSession(id = sessionKey) {
        userSessions.delete(String(id === chatId ? sessionKey : id));
    }

    let isAddressedToBot = !isGroup;
    let isReplyToBot = false;
    let isMentioned = false;
    let botInfo = null;
    let botUserLower = '';

    let text = String(msg.text).trim().slice(0, 4096);

    if (process.env.MYDU_SCHEDULE_TEST_ENABLED === 'true') {
        const reply = handleMyDuScheduleCommand(text, chatType === 'private' ? chatId : null);
        if (reply !== null) {
            return reply ? sendMessage(chatId, reply.text, reply.options) : undefined;
        }
    }

    if (isGroup) {
        botInfo = await getBotInfo();
        botUserLower = (botInfo.username || '').toLowerCase();
        const botId = botInfo.id ? String(botInfo.id) : null;

        // 1. Reply to our bot's message
        if (msg.reply_to_message && msg.reply_to_message.from) {
            const rFrom = msg.reply_to_message.from;
            if (
                (botId && String(rFrom.id) === botId) ||
                (botUserLower && rFrom.username && rFrom.username.toLowerCase() === botUserLower) ||
                (rFrom.is_bot && !botUserLower)
            ) {
                isReplyToBot = true;
                isAddressedToBot = true;
            }
        }

        // 2. Mention / Tag in message
        if (!isAddressedToBot && botUserLower) {
            const tagRegex = new RegExp(`@${botUserLower}\\b`, 'i');
            if (tagRegex.test(text)) {
                isMentioned = true;
                isAddressedToBot = true;
            }
        }
        if (!isAddressedToBot && Array.isArray(msg.entities)) {
            for (const ent of msg.entities) {
                if (ent.type === 'mention') {
                    const mention = text.substring(ent.offset, ent.offset + ent.length).replace(/^@/, '').toLowerCase();
                    if (mention === botUserLower || (!botUserLower && (mention.includes('grademaster') || mention.includes('aitu')))) {
                        isMentioned = true;
                        isAddressedToBot = true;
                        break;
                    }
                }
            }
        }

        // 3. Slash command in group
        if (!isAddressedToBot && text.startsWith('/')) {
            const firstToken = text.split(/\s+/)[0];
            if (firstToken.includes('@')) {
                const targetBot = firstToken.split('@')[1].toLowerCase();
                if (targetBot === botUserLower || (!botUserLower && (targetBot.includes('grademaster') || targetBot.includes('aitu')))) {
                    isAddressedToBot = true;
                }
            } else {
                // General command without @ in group (e.g. /help, /calc, /total, /gpa, /att)
                isAddressedToBot = true;
            }
        }

        // In groups, silently ignore messages not addressed to the bot
        if (!isAddressedToBot) {
            return;
        }
    }

    if (!isGroup) {
        recordBotUser(chatId).catch(() => { });
    }
    if (msg.from?.id) {
        recordBotUser(msg.from.id).catch(() => { });
    }

    const anonId = statsEngine.anonymizeUserId(msg.from?.id || chatId);
    await statsEngine.recordVisit({ anonId, platform: 'bot' }).catch(() => { });

    if (isGroup) {

        // Strip bot username mention from text
        if (botUserLower) {
            text = text.replace(new RegExp(`@${botUserLower}\\b`, 'gi'), '').trim();
        } else {
            text = text.replace(/^@\w+bot\b\s*/i, '').trim();
        }

        // Strip bot username from slash commands: /calc@aitugrademaster_bot -> /calc
        if (text.startsWith('/')) {
            text = text.replace(/^(\/[a-zA-Z0-9_]+)@\w+bot/i, '$1').trim();
        }

        // Block personal/admin commands in group chats and delete messages containing secrets
        const groupCmd = text.split(/\s+/)[0].toLowerCase();
        if (/^\/(set_cookie|set_lms|sync_lms)$/.test(groupCmd)) {
            if (msg.message_id) {
                await apiCall('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => { });
            }
            return sendMessage(chatId, '🔒 Подключение личных сессий доступно только в личном чате с ботом.');
        }
        if (/^\/(cookie|del_lms|logout|lms|quizzes|aitu|all_deadlines|all_quizzes|courses|done|admin|stats|broadcast|reply)$/.test(groupCmd)) {
            return sendMessage(chatId, '🔒 Эта команда доступна только в личном чате с ботом.');
        }

        // If the user only tagged the bot with no other text
        if (!text) {
            const botTag = botInfo.username ? `@${botInfo.username}` : 'бота';
            return sendMessage(chatId, `👋 <b>На связи GradeMaster!</b>\n\n` +
                `Я помогу быстро посчитать оценки прямо в чате группы:\n\n` +
                `• <b>Нужный балл на экзамене:</b> <code>${botTag} 25 25</code>\n` +
                `• <b>Итоговая оценка:</b> <code>${botTag} 85 90 70</code>\n` +
                `• <b>GPA за триместр:</b> <code>/gpa 90 3, 85 4</code>\n` +
                `• <b>Лимит пропусков:</b> <code>/att 3</code>\n` +
                `• <b>Все команды:</b> <code>/help</code>`);
        }
    }

    const userName = msg.from?.username ? `@${msg.from.username}` : `${msg.from?.first_name || ''} ${msg.from?.last_name || ''}`.trim();
    const session = getSession(sessionKey);
    const isGauharUser = typeof aitu.isGauhar === 'function' && aitu.isGauhar(msg.from?.id || chatId);

    // Быстрый ответ администратора свайпом (Reply) на сообщение-уведомление от студента
    if (isAdmin(chatId) && msg.reply_to_message && msg.reply_to_message.text) {
        const targetId = extractTargetIdFromReply(msg.reply_to_message.text);
        if (targetId && !text.startsWith('/')) {
            try {
                await sendMessage(targetId, `<b>Ответ от администратора GradeMaster:</b>\n\n${esc(text)}\n\n<i>Вы можете написать сюда в ответ, чтобы продолжить диалог.</i>`);
                return sendMessage(chatId, `✅ <b>Ответ успешно доставлен студенту</b> (ID: <code>${targetId}</code>)!`);
            } catch (err) {
                return sendMessage(chatId, `❌ Ошибка отправки ответа студенту: ${esc(err.message)}`);
            }
        }
    }

    // 0. Автоматическое обнаружение ссылки календаря Moodle LMS или MoodleSession (даже если отправлена напрямую без команды)
    const autoLms = extractLmsCalendarOrCookie(text);
    if (autoLms) {
        clearSession(chatId);
        return executeSetLms(chatId, autoLms, isGauharUser);
    }

    // 0.1. Автоматическое обнаружение cookie AITU Learn sessionid=... (даже если отправлена без команды)
    const autoLearn = extractLearnSessionId(text);
    if (autoLearn) {
        clearSession(chatId);
        return executeSetLearnCookie(chatId, autoLearn, isGauharUser);
    }

    // Обработка кнопки "Отмена / Главное меню" и любых вариантов отмены
    const isCancelText =
        text === 'Отмена / Главное меню' ||
        text === '❌ Отмена / Главное меню' ||
        text === 'Отмена' ||
        text === 'отмена' ||
        text === '/cancel' ||
        text === '/menu' ||
        text === '/stop' ||
        text === 'Главное меню' ||
        text === 'главное меню' ||
        text === 'Назад' ||
        text === 'назад' ||
        /^(?:❌\s*)?отмена(?:\s*\/\s*главное\s*меню)?$/i.test(text) ||
        /^(?:главное\s*меню|\/cancel|\/menu|\/stop|назад|меню)$/i.test(text);

    if (isCancelText) {
        clearSession(chatId);
        return sendMessage(chatId, '🏠 Действие отменено. Вы вернулись в главное меню.', { reply_markup: getMainKeyboard(chatId) });
    }

    // Приветствия и стандартные обращения (не пересылать админу и не вешать кулдаун)
    const isGreeting = /^(?:привет|приветик|салам|салам\s*алейкум|ассалаумағалейкум|здравствуй|здравствуйте|хай|hello|hi|добрый\s*(?:день|вечер|утро)|йоу|ку)(?![а-яёa-z0-9])/i.test(text);
    if (isGreeting) {
        const greetingText = isGauharUser
            ? `👋 <b>Привет, Гаухар!</b> Рады тебя видеть 🧠⚡️\n\nТы точно помнишь, какой калькулятор тебе нужен, или подсказать? 😉\nВыбирай кнопки внизу или пиши <code>/help</code>!`
            : `👋 <b>Привет!</b> Что считаем — шансы на стипендию или сколько пар осталось до отчисления?\n\nВыбирай нужный калькулятор на клавиатуре внизу или пиши <code>/help</code>:`;
        return sendMessage(chatId, greetingText, { reply_markup: getMainKeyboard(chatId) });
    }

    // Благодарности
    const isGratitude = /^(?:спасибо|благодарю|рахмет|спасиб|спасибочки|thx|thanks|thank\s*you)(?![а-яёa-z0-9])/i.test(text);
    if (isGratitude) {
        return sendMessage(chatId, 'Пожалуйста. Главное — на экзамене не облажайся 🎓', { reply_markup: getMainKeyboard(chatId) });
    }

    // 1. /start
    if (text === '/start' || text.startsWith('/start ')) {
        clearSession(chatId);

        let welcome;
        if (isGauharUser) {
            welcome = `👋 <b>О, Гаухар (@goshoch), привет!</b> 🧠⚡️\n\n` +
                `Режим <i>«Не дать Гаухар всё забыть»</i> успешно активирован!\n` +
                `Ты точно помнишь, зачем сюда зашла, или тебе уже пора напомнить про дедлайны? 😉\n\n` +
                `Этот бот посчитает твои оценки, пропуски и не даст проспать сдачу лаб:\n` +
                `🚀 <b>Итоговая оценка</b> — расчет РегТерма и шансы на стипендию\n` +
                `📊 <b>Калькулятор GPA</b> — средний балл за триместр\n` +
                `📈 <b>Кумулятивный GPA</b> — общий балл за всё время учебы\n` +
                `📋 <b>Посещаемость</b> — чтобы случайно не уйти на летник\n` +
                `🔄 <b>Конвертер баллов</b> — перевод % в букву и GPA\n` +
                `⏰ <b>Дедлайны Learn & LMS</b> — экстренный сигнал за 1 час до закрытия приёма!\n\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `🍪 <b>Гаухар, подключи дедлайны прямо сейчас, пока не забыла:</b>\n` +
                `• Квизы Learn: <code>/set_cookie ТВОЙ_SESSIONID</code>\n` +
                `• Лабы LMS: <code>/set_lms ТВОЙ_MOODLESESSION</code>\n` +
                `📖 <i>Если забыла, где брать куки — пиши <code>/cookie</code> (там гайд для забывчивых)!</i>\n` +
                `━━━━━━━━━━━━━━━━━━━━\n\n` +
                `👇 <i>Выбирай нужный калькулятор на кнопках ниже:</i>`;
        } else {
            welcome = `<b>GradeMaster Bot</b> — калькулятор выживания в AITU.\n\n` +
                `Можно просто написать <code>80 85</code> (РегМид и РегЭнд) без команд, или использовать:\n\n` +
                `• <b>Итоговая оценка:</b> <code>/calc 80 85</code>\n` +
                `• <b>Трекер стипендии:</b> <code>/tracker</code>\n` +
                `• <b>GPA триместра:</b> <code>/gpa 90 3, B+ 4</code>\n` +
                `• <b>Посещаемость:</b> <code>/att 3</code>\n` +
                `• <b>Дедлайны LMS и квизы:</b> <code>/lms</code> • <code>/quizzes</code> (<code>/cookie</code>)\n` +
                `• <b>Все команды:</b> <code>/help</code> • <b>Поддержка:</b> <code>/support</code>\n\n` +
                `Выбирай нужный калькулятор на клавиатуре ниже 👇`;
        }

        return sendMessage(chatId, welcome, {
            reply_markup: getMainKeyboard(chatId),
            disable_web_page_preview: true
        });
    }

    // 1.5. Квизы AITU (/quizzes, /aitu) - Персональные квизы для каждого студента
    if (text === '📝 Квизы AITU' || text === '📝 Мои квизы AITU' || text === '/quizzes' || text === '/aitu' || text === 'Квизы AITU' || text === 'Квизы' || text === 'Мои квизы') {
        const userSid = await aitu.getUserSession(chatId);

        if (!userSid) {
            const setupMsg = isGauharUser
                ? `📝 <b>Персональные квизы learn.astanait.edu.kz для Гаухар</b> 🧠\n\n` +
                `Подключи автоматические напоминания лично для себя, чтобы ничего не забыть:\n` +
                `• 🎯 Бот проверяет твои личные курсы и присылает твои дедлайны.\n` +
                `• ☀️ Каждое утро в 08:00 — сводка квизов на ближайшие 3 дня.\n` +
                `• 🚨 За 1 час до конца дедлайна — громкое экстренное оповещение с сиреной и кнопкой сдачи!\n\n` +
                `👉 <b>Как подключить за 1 минуту:</b>\n` +
                `1. Войди на <a href="https://learn.astanait.edu.kz">learn.astanait.edu.kz</a> через браузер на компьютере.\n` +
                `2. Нажми <b>F12</b> ➔ вкладка <b>Application (Приложение)</b> ➔ <b>Cookies</b> ➔ скопируй значение <code>sessionid</code>.\n` +
                `3. Отправь боту команду сюда в чат:\n` +
                `<code>/set_cookie ТВОЙ_SESSION_ID</code>\n\n` +
                `🔒 <i>Твоя сессия хранится изолированно и доступна только тебе.</i>`
                : `📝 <b>Персональные квизы learn.astanait.edu.kz</b>\n\n` +
                `Вы можете подключить автоматические напоминания лично для себя:\n` +
                `• 🎯 Бот проверяет только ваши личные курсы и присылает ваши дедлайны.\n` +
                `• ☀️ Каждое утро в 08:00 — сводка квизов на ближайшие 3 дня.\n` +
                `• 🚨 За 1 час до конца дедлайна — громкое экстренное оповещение со звуком и кнопкой сдачи!\n\n` +
                `👉 <b>Как подключить за 1 минуту:</b>\n` +
                `1. Войдите на <a href="https://learn.astanait.edu.kz">learn.astanait.edu.kz</a> через браузер на компьютере.\n` +
                `2. Нажмите <b>F12</b> (Инструменты разработчика) ➔ вкладка <b>Application (Приложение)</b> ➔ <b>Cookies</b> ➔ скопируйте значение <code>sessionid</code>.\n` +
                `3. Отправьте боту команду в этот чат:\n` +
                `<code>/set_cookie ВАШ_SESSION_ID</code>\n\n` +
                `🔒 <i>100% изоляция: ваша сессия доступна только вам и хранится в защищенном виде.</i>`;

            return sendMessage(chatId, setupMsg, {
                reply_markup: getMainKeyboard(chatId),
                disable_web_page_preview: true
            });
        }

        const checkingText = isGauharUser
            ? '⏳ <i>Сверяю дедлайны для Гаухар... Спойлер: ты наверняка забыла минимум про один 🔍</i>'
            : '⏳ <i>Проверяю ваши квизы и дедлайны на learn.astanait.edu.kz...</i>';
        await sendMessage(chatId, checkingText);
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const msgText = aitu.formatQuizzesMessage(result, isGauharUser, false, 'week');
        const sessionKeyboard = getLearnSessionKeyboard(result, 'week');
        return sendMessage(chatId, msgText, {
            reply_markup: sessionKeyboard,
            disable_web_page_preview: true
        });
    }

    // 1.5.1. /all_quizzes, /all_learn (Квизы Learn на весь семестр)
    if (text === '/all_quizzes' || text === '/all_learn') {
        const userSid = await aitu.getUserSession(chatId);
        if (!userSid) {
            return sendMessage(chatId, '⚠️ Сессия не найдена. Отправьте команду /set_cookie ВАШ_SESSION_ID.');
        }
        await sendMessage(chatId, '⏳ <i>Загружаю квизы Learn на весь семестр...</i>');
        const result = await aitu.getUpcomingQuizzesForUser(chatId);
        const msgText = aitu.formatQuizzesMessage(result, isGauharUser, false, 'all');
        const sessionKeyboard = getLearnSessionKeyboard(result, 'all');
        return sendMessage(chatId, msgText, {
            reply_markup: sessionKeyboard,
            disable_web_page_preview: true
        });
    }

    // 1.6. /cookie, /cookies, /cookie_guide, /гайд, /куки, /phone, /mobile (Руководство по подключению куки)
    if (
        text === '/cookie' || text === '/cookies' || text === '/cookie_guide' ||
        text === '/гайд' || text === '/куки' || text === '/инструкция_куки' ||
        text === '/phone' || text === '/mobile' || text === '/телефон' || text === '/смартфон' ||
        text === '🍪 Инструкция по кукам' || text === 'Инструкция по кукам' ||
        text.toLowerCase().includes('как подключить куки') ||
        text.toLowerCase().includes('как добавить куки') ||
        text.toLowerCase().includes('где взять куки') ||
        text.toLowerCase().includes('где взять sessionid') ||
        text.toLowerCase().includes('где взять moodlesession') ||
        text.toLowerCase().includes('как с телефона') ||
        text.toLowerCase().includes('как подключить с телефона') ||
        text.toLowerCase().includes('гайд с телефона') ||
        text.toLowerCase().includes('гайд как с телефона')
    ) {
        const guide = getCookieGuideText(isGauharUser);
        return sendMessage(chatId, guide, {
            reply_markup: getMainKeyboard(chatId),
            disable_web_page_preview: true
        });
    }

    // 1.6.1. /set_cookie <sessionid> (Персональное подключение сессии AITU)
    if (text.startsWith('/set_cookie') || text.startsWith('/cookie ')) {
        const cookieVal = text.replace(/^\/(?:set_cookie|cookie)\s*/, '').trim();
        if (!cookieVal) {
            const guide = getCookieGuideText(isGauharUser);
            return sendMessage(chatId, guide, {
                reply_markup: getMainKeyboard(chatId),
                disable_web_page_preview: true
            });
        }
        return executeSetLearnCookie(chatId, cookieVal, isGauharUser);
    }

    // 1.6.1. /logout или /del_cookie (Отключение персональной сессии)
    if (text === '/logout' || text === '/del_cookie' || text === '/disconnect') {
        await aitu.deleteUserSession(chatId);
        const logoutNote = isGauharUser
            ? '🚪 <b>Гаухар, твоя сессия отключена.</b>\nАвтоматические напоминания остановлены. Теперь вся надежда только на твою память! 😅'
            : '🚪 <b>Ваша сессия отключена.</b>\nАвтоматические напоминания по квизам остановлены, сессия удалена.';
        return sendMessage(chatId, logoutNote, {
            reply_markup: getMainKeyboard(chatId)
        });
    }

    // 1.7. /lms, /deadlines, /дедлайны или кнопка "📚 Дедлайны LMS"
    if (text === '/lms' || text === '/deadlines' || text === '/дедлайны' || text === '📚 Дедлайны LMS' || text === 'Дедлайны LMS') {
        const userLms = await lms.getUserLmsSession(chatId);
        if (!userLms) {
            const setupMsg = lms.formatLmsDeadlinesMessage({ ok: false, notConfigured: true }, isGauharUser);
            return sendMessage(chatId, setupMsg, {
                reply_markup: getMainKeyboard(chatId),
                disable_web_page_preview: true
            });
        }

        const checkingText = isGauharUser
            ? '⏳ <i>Сверяю дедлайны LMS для Гаухар... Главное ничего не забыть! 🔍</i>'
            : '⏳ <i>Загружаю актуальные дедлайны из Moodle LMS (lms.astanait.edu.kz)...</i>';
        await sendMessage(chatId, checkingText);
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const msgText = lms.formatLmsDeadlinesMessage(result, isGauharUser, false, 'week');
        const sessionKeyboard = getLmsSessionKeyboard(result, 'week');
        return sendMessage(chatId, msgText, {
            reply_markup: sessionKeyboard,
            disable_web_page_preview: true
        });
    }

    // 1.7.1. /all_deadlines, /all_lms, /весь_семестр (Дедлайны LMS на весь семестр)
    if (text === '/all_deadlines' || text === '/all_lms' || text === '/весь_семестр') {
        const userLms = await lms.getUserLmsSession(chatId);
        if (!userLms) {
            const setupMsg = lms.formatLmsDeadlinesMessage({ ok: false, notConfigured: true }, isGauharUser);
            return sendMessage(chatId, setupMsg, {
                reply_markup: getMainKeyboard(chatId),
                disable_web_page_preview: true
            });
        }
        await sendMessage(chatId, '⏳ <i>Загружаю дедлайны LMS на весь семестр...</i>');
        const result = await lms.getUpcomingDeadlinesForUser(chatId);
        const msgText = lms.formatLmsDeadlinesMessage(result, isGauharUser, false, 'all');
        const sessionKeyboard = getLmsSessionKeyboard(result, 'all');
        return sendMessage(chatId, msgText, {
            reply_markup: sessionKeyboard,
            disable_web_page_preview: true
        });
    }

    // 1.7.2. /courses, /предметы, /курсы (Интерактивная фильтрация по предметам)
    if (text === '/courses' || text === '/предметы' || text === '/курсы') {
        const hasLms = Boolean(await lms.getUserLmsSession(chatId));
        const hasAitu = Boolean(await aitu.getUserSession(chatId));
        if (!hasLms && !hasAitu) {
            return sendMessage(chatId, 'ℹ️ У вас пока не подключены ни LMS, ни AITU Learn.\nПодключите их через команду <code>/cookie</code>, чтобы фильтровать дедлайны по предметам!', {
                reply_markup: getMainKeyboard(chatId)
            });
        }
        const buttons = [];
        if (hasLms) {
            buttons.push([{ text: '📚 Предметы Moodle LMS', callback_data: 'lms_courses_menu' }]);
        }
        if (hasAitu) {
            buttons.push([{ text: '📝 Предметы AITU Learn', callback_data: 'learn_courses_menu' }]);
        }
        return sendMessage(chatId, '🔍 <b>Выберите платформу для просмотра предметов:</b>', {
            reply_markup: { inline_keyboard: buttons }
        });
    }

    // 1.8. /set_lms <MoodleSession или Calendar URL>
    if (text.startsWith('/set_lms') || text.startsWith('/lms_cookie')) {
        const val = text.replace(/^\/(?:set_lms|lms_cookie)/, '').trim();
        if (!val) {
            const guide = getCookieGuideText(isGauharUser);
            return sendMessage(chatId, guide, {
                reply_markup: getMainKeyboard(chatId),
                disable_web_page_preview: true
            });
        }
        return executeSetLms(chatId, val, isGauharUser);
    }

    // 1.9. /del_lms или /logout_lms (Отключение сессии LMS)
    if (text === '/del_lms' || text === '/logout_lms' || text === '/lms_logout') {
        await lms.deleteUserLmsSession(chatId);
        const logoutNote = isGauharUser
            ? '🚪 <b>Гаухар, напоминания LMS отключены.</b>\nАвтоматические сигналы по заданиям остановлены. Не забудь сдать лабы! 😅'
            : '🚪 <b>Сессия Moodle LMS отключена.</b>\nАвтоматические напоминания о дедлайнах заданий остановлены.';
        return sendMessage(chatId, logoutNote, {
            reply_markup: getMainKeyboard(chatId)
        });
    }

    // 1.9.0. Удаление/сброс старой кнопки «Расписание» и связанных команд
    if (
        text === '📅 Расписание' ||
        text === 'Расписание' ||
        text === '/schedule' ||
        text === '/today' ||
        text === '/пары' ||
        text === '/расписание' ||
        text === '/del_schedule' ||
        text === '/tomorrow' ||
        text === '/завтра' ||
        text === '/week_schedule' ||
        text.startsWith('/set_group')
    ) {
        clearSession(chatId);
        return sendMessage(chatId, '🗑 <b>Кнопка расписания удалена.</b>\n\nФункционал расписания отключён, ваша клавиатура обновлена.', {
            reply_markup: getMainKeyboard(chatId)
        });
    }

    // 1.9.1. /done, /сдал, /сдано (Отметка сданных заданий и квизов)
    const lowerText = text.toLowerCase();
    const isDoneCmd = lowerText === '/done' || lowerText === '/сдал' || lowerText === '/сдано' || lowerText === '/completed' || text === '✅ Отметить сданное';
    const isDoneAllCmd = lowerText === '/done all' || lowerText === '/done все' || lowerText === '/done всё' ||
        lowerText === '/сдал все' || lowerText === '/сдал всё' ||
        lowerText === '/сдано все' || lowerText === '/сдано всё' ||
        lowerText === '/completed all';

    if (isDoneCmd || isDoneAllCmd) {
        const hasLms = Boolean(await lms.getUserLmsSession(chatId));
        const hasAitu = Boolean(await aitu.getUserSession(chatId));

        if (!hasLms && !hasAitu) {
            return sendMessage(chatId, 'ℹ️ У вас пока не подключены ни LMS, ни AITU Learn.\n\nПодключите их:\n• <code>/set_lms ВАША_КУКА_ИЛИ_ССЫЛКА</code> — для домашних заданий LMS\n• <code>/set_cookie ВАШ_SESSION_ID</code> — для квизов Learn\n\nИли напишите <code>/cookie</code> для инструкции.', {
                reply_markup: getMainKeyboard(chatId)
            });
        }

        if (isDoneAllCmd) {
            if (hasLms && hasAitu) {
                const buttons = [
                    [{ text: '📝 Сдать ВСЕ квизы Learn', callback_data: 'mark_all_lrn' }],
                    [{ text: '📚 Сдать ВСЕ задания LMS', callback_data: 'mark_all_lms' }],
                    [{ text: '✨ Сдать абсолютно ВСЁ', callback_data: 'mark_all_everything' }]
                ];
                return sendMessage(chatId, isGauharUser
                    ? '🎯 <b>Гаухар, сдаем всё разом!</b> ⚡️\nЧто именно отметить как сданное?'
                    : '🎯 <b>Отметить всё как сданное:</b>\nВыберите сервис для массовой отметки:', {
                    reply_markup: { inline_keyboard: buttons }
                });
            } else if (hasLms) {
                const lmsRes = await lms.getUpcomingDeadlinesForUser(chatId);
                const activeEvents = (lmsRes && lmsRes.activeAcademicEvents)
                    ? lmsRes.activeAcademicEvents
                    : (lmsRes?.academicEvents ? lmsRes.academicEvents.filter(e => !e.isCompleted) : []);
                if (activeEvents.length === 0) {
                    return sendMessage(chatId, '🎉 У вас нет активных заданий в LMS — все уже сданы!', {
                        reply_markup: getMainKeyboard(chatId)
                    });
                }
                const ids = activeEvents.map(e => e.id).filter(Boolean);
                await lms.markAllLmsEventsCompleted(chatId, ids);
                return sendMessage(chatId, `🎉 Отлично! Все задания Moodle LMS (${ids.length} шт.) отмечены как сданные.\nНапоминания по ним отключены 🔕`, {
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '📦 Показать сданные LMS', callback_data: 'lms_show_completed' }],
                            [{ text: '📚 К дедлайнам LMS', callback_data: 'user_lms_refresh' }]
                        ]
                    }
                });
            } else {
                const aituRes = await aitu.getUpcomingQuizzesForUser(chatId);
                const active = (aituRes && aituRes.activeQuizzes)
                    ? aituRes.activeQuizzes
                    : (aituRes?.quizzes ? aituRes.quizzes.filter(q => !q.isPast && !q.isCompleted) : []);
                if (active.length === 0) {
                    return sendMessage(chatId, '🎉 У вас нет активных квизов в Learn — все уже сданы!', {
                        reply_markup: getMainKeyboard(chatId)
                    });
                }
                const ids = active.map(q => q.shortId || q.id || q.blockId).filter(Boolean);
                await aitu.markAllQuizzesCompleted(chatId, ids);
                return sendMessage(chatId, `🎉 Отлично! Все квизы AITU Learn (${ids.length} шт.) отмечены как сданные.\nНапоминания по ним отключены 🔕`, {
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '📦 Показать сданные квизы', callback_data: 'learn_show_completed' }],
                            [{ text: '📝 К квизам Learn', callback_data: 'user_quizzes_refresh' }]
                        ]
                    }
                });
            }
        }

        const buttons = [];
        if (hasLms) {
            buttons.push([{ text: '📚 Отметить задания Moodle LMS', callback_data: 'lms_mark_menu' }]);
        }
        if (hasAitu) {
            buttons.push([{ text: '📝 Отметить квизы AITU Learn', callback_data: 'learn_mark_menu' }]);
        }

        const promptText = isGauharUser
            ? `🎯 <b>Гаухар, отмечаем сданное!</b> 🎓\nВыбери сервис, где ты уже сдала задания, чтобы бот не доставал тебя напоминаниями по ним:`
            : `🎯 <b>Управление сданными заданиями:</b>\nВыберите сервис, в котором хотите отметить сданные работы, чтобы исключить их из напоминаний:`;

        return sendMessage(chatId, promptText, {
            reply_markup: { inline_keyboard: buttons }
        });
    }

    // 1.7. /test_reminder (Тестирование ежедневного напоминания Cron)
    if (text === '/test_reminder' || text === '/cron') {
        if (!isAdmin(chatId)) {
            return sendMessage(chatId, 'Доступ запрещен.');
        }
        await sendMessage(chatId, '⏳ Запускаю тестовую проверку напоминаний по квизам...');
        const result = await aitu.getUpcomingQuizzes();
        if (!result.ok) {
            return sendMessage(chatId, '❌ Ошибка: ' + esc(result.error));
        }
        const urgent = result.quizzes.filter(q => !q.isPast && q.diffDays <= 3);
        if (urgent.length === 0) {
            return sendMessage(chatId, 'ℹ️ В ближайшие 3 дня срочных дедлайнов нет. Всего активных квизов в семестре: <b>' + result.quizzes.length + '</b>.');
        }
        let alertMsg = '🔔 <b>Тестовое напоминание о квизах AITU:</b>\n\n';
        for (const item of urgent) {
            const dateObj = new Date(item.dueDate);
            const astanaTime = new Intl.DateTimeFormat('ru-RU', {
                timeZone: 'Asia/Almaty',
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit'
            }).format(dateObj);
            alertMsg += '📚 <b>' + esc(item.courseName) + '</b>\n📝 <a href="' + esc(item.link) + '">' + esc(item.title) + '</a>\n⏰ Дедлайн: <b>' + astanaTime + '</b> (осталось ' + item.diffDays + ' дн.)\n\n';
        }
        return sendMessage(chatId, alertMsg, { disable_web_page_preview: true });
    }

    // 1.8. /test_1h (Тестирование экстренного оповещения за 1 час)
    if (text === '/test_1h' || text === '/urgent') {
        if (!isAdmin(chatId)) {
            return sendMessage(chatId, 'Доступ запрещен.');
        }
        await sendMessage(chatId, '⏳ Генерирую тестовое оповещение за 1 час до дедлайна...');
        const result = await aitu.getUpcomingQuizzes();
        let targetQuiz = null;
        if (result.ok && result.quizzes && result.quizzes.length > 0) {
            targetQuiz = result.quizzes.find(q => !q.isPast) || result.quizzes[0];
        }
        if (!targetQuiz) {
            targetQuiz = {
                courseName: 'Philosophy',
                title: 'Quiz 2. Epistemological Paradigms',
                link: 'https://learn.astanait.edu.kz/courses/course-v1:AITU+PHIL01+26-27_C1_Y3/course/',
                dueDate: new Date(Date.now() + 48 * 60 * 1000).toISOString(),
                diffMinutes: 48,
                diffHours: 0.8,
                diffDays: 0,
                isCriticalHour: true
            };
        }
        const { text: alertText, replyMarkup } = aitu.formatCriticalHourAlert(targetQuiz);
        return sendMessage(chatId, alertText, {
            reply_markup: replyMarkup,
            disable_notification: false
        });
    }

    // 2. /help или "Инструкция"
    if (text === '/help' || text === 'Инструкция' || text === '❓ Понятная инструкция') {
        return sendMessage(chatId, getFoolproofHelpText(isGauharUser), {
            reply_markup: getCalculatorsInlineKeyboard()
        });
    }

    // 2.0.2. Компактные меню категорий ("🧮 Калькуляторы ▾" и "⚙️ Прочее ▾")
    if (text === '🧮 Калькуляторы ▾' || text === 'Калькуляторы') {
        return sendMessage(chatId, '🧮 <b>Выберите калькулятор:</b>', {
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '📋 Посещаемость', callback_data: 'wiz_att' },
                        { text: '🎓 Трекер стипендии', callback_data: 'wiz_tracker' }
                    ],
                    [
                        { text: '📈 Кумулятивный GPA', callback_data: 'wiz_cgpa' },
                        { text: '🔄 Конвертер GPA', callback_data: 'wiz_conv' }
                    ],
                    [
                        { text: '📚 Предметные шаблоны', callback_data: 'wiz_templates' }
                    ]
                ]
            }
        });
    }

    if (text === '⚙️ Прочее ▾' || text === 'Прочее') {
        return sendMessage(chatId, '⚙️ <b>Дополнительно:</b>', {
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '🌐 Открыть сайт', url: WEBAPP_URL },
                        { text: '☕ Поддержать', callback_data: 'wiz_support' }
                    ],
                    [
                        { text: '🍪 Дедлайны / Куки', callback_data: 'wiz_cookie_guide' },
                        { text: '💬 Обратная связь', callback_data: 'wiz_feed' }
                    ],
                    [
                        { text: '❓ Инструкция', callback_data: 'wiz_help' }
                    ]
                ]
            }
        });
    }

    // 2.0.5. /support или /donate (Tip Jar — добровольная поддержка)
    if (text === '/support' || text === '/donate') {
        await statsEngine.recordFinancialEvent({ finAction: 'support_view', platform: 'bot' }).catch(() => { });
        const supportReply = getBotSupportResponse();
        return sendMessage(chatId, supportReply.text, {
            ...(supportReply.reply_markup ? { reply_markup: supportReply.reply_markup } : {}),
            disable_web_page_preview: true
        });
    }

    // 2.1. Секретный тест памяти (Пасхалка для Гаухар)
    if (text === '/memory' || text === '/память' || text === '/ктоя' || text === '/whoami') {
        if (isGauharUser) {
            const memoryQuiz = `🧠 <b>Экспресс-тест памяти для Гаухар:</b>\n\n` +
                `1. Ты выключила утюг? 🤔\n` +
                `2. Ты закрыла входную дверь? 🔑\n` +
                `3. Ты сдала все квизы на learn.astanait.edu.kz? 📚\n\n` +
                `<i>(Спойлер: насчёт третьего пункта мы сильно сомневаемся, бегом проверять по кнопке «📝 Мои квизы AITU»!)</i> ⚡️`;
            return sendMessage(chatId, memoryQuiz, { reply_markup: getMainKeyboard(chatId) });
        } else {
            return sendMessage(chatId, `🧠 <b>Проверка памяти:</b>\n\nВаш Chat ID: <code>${chatId}</code>\nСессия AITU: <b>${(await aitu.getUserSession(chatId)) ? 'Подключена ✅' : 'Не подключена ❌'}</b>\n\nВсе системы работают штатно!`, { reply_markup: getMainKeyboard(chatId) });
        }
    }

    // 3. /admin или "Панель Администратора" (только для админа)
    if (text === '/admin' || text === 'Панель Администратора' || text === '⚙️ Панель Администратора') {
        if (!isAdmin(chatId)) {
            return sendMessage(chatId, 'Команда не найдена. Напишите <code>/help</code> для просмотра доступных функций.', { reply_markup: getMainKeyboard(chatId) });
        }
        return handleAdminPanel(chatId);
    }

    // 3.1. /stats (только для админа)
    if (text === '/stats' || text === '📊 Статистика') {
        if (!isAdmin(chatId)) {
            return sendMessage(chatId, 'Команда не найдена. Напишите <code>/help</code> для просмотра доступных функций.', { reply_markup: getMainKeyboard(chatId) });
        }
        const statsMsg = await statsEngine.formatStatsTelegram();
        return sendMessage(chatId, statsMsg, { reply_markup: getMainKeyboard(chatId) });
    }

    // 4. /id
    if (text === '/id') {
        return sendMessage(chatId, `Ваш Telegram Chat ID: <code>${chatId}</code>\nИмя: <b>${esc(userName)}</b>\nПрава: <b>${isAdmin(chatId) ? 'Администратор' : 'Студент'}</b>`);
    }

    // 5. /broadcast <текст> (только для админа)
    if (text.startsWith('/broadcast')) {
        if (!isAdmin(chatId)) {
            return sendMessage(chatId, 'Доступ запрещен.');
        }
        const broadcastText = text.replace('/broadcast', '').trim();
        if (!broadcastText) {
            return sendMessage(chatId, 'Введите текст для рассылки: <code>/broadcast Внимание! ...</code>');
        }

        const allUsers = await getAllBotUsers();
        const formattedBody = formatBroadcastContent(broadcastText);
        let sent = 0;
        let failed = 0;
        let blocked = 0;
        for (let i = 0; i < allUsers.length; i++) {
            const user = allUsers[i];
            try {
                await sendMessage(user, `<b>Объявление от GradeMaster:</b>\n\n${formattedBody}`);
                sent++;
            } catch (err) {
                failed++;
                const errMsg = (err && err.message) ? err.message.toLowerCase() : '';
                if (errMsg.includes('blocked') || errMsg.includes('deactivated') || errMsg.includes('chat not found')) {
                    blocked++;
                    await removeBotUser(user).catch(() => { });
                }
            }
            if (i < allUsers.length - 1) {
                await new Promise(r => setTimeout(r, 35));
            }
        }
        let report = `<b>Рассылка завершена!</b>\n` +
            `👥 Всего адресатов: <b>${allUsers.length}</b>\n` +
            `✅ Успешно отправлено: <b>${sent}</b>\n` +
            `⚠️ Ошибок: <b>${failed}</b>`;
        if (blocked > 0) {
            report += `\n🚫 Заблокировали бота (удалены из базы): <b>${blocked}</b>`;
        }
        return sendMessage(chatId, report);
    }

    // 6. /reply <chat_id> <текст> (только для админа)
    if (text.startsWith('/reply')) {
        if (!isAdmin(chatId)) {
            return sendMessage(chatId, 'Доступ запрещен.');
        }
        const parts = text.split(/\s+/);
        if (parts.length < 3) {
            return sendMessage(chatId, '<b>Формат команды:</b> <code>/reply &lt;chat_id&gt; &lt;текст ответа&gt;</code>\n<i>Пример:</i> <code>/reply 123456789 Ваш вопрос решен!</code>');
        }
        const targetId = parts[1];
        if (!/^-?\d{4,16}$/.test(targetId)) {
            return sendMessage(chatId, '❌ <b>Ошибка:</b> некорректный ID пользователя. ID должен состоять только из цифр (например, <code>8123089212</code>).');
        }
        const replyBody = parts.slice(2).join(' ');

        try {
            await sendMessage(targetId, `<b>Ответ от администратора GradeMaster:</b>\n\n${esc(replyBody)}\n\n<i>Вы можете написать сюда в ответ, чтобы продолжить диалог.</i>`);
            return sendMessage(chatId, `Ответ успешно доставлен студенту (ID: <code>${targetId}</code>)!`);
        } catch (err) {
            return sendMessage(chatId, `Ошибка отправки: ${esc(err.message)}`);
        }
    }

    // 7. Кнопки главного меню (Запуск мастеров)
    if (text === 'Итоговая оценка' || text === '🚀 Итоговая оценка') {
        session.step = 'total_regmid';
        session.data = {};
        return sendMessage(chatId, `<b>Калькулятор итоговой оценки (Шаг 1 из 2):</b>\n\nВведи твой балл за <b>РегМид</b> (число от 0 до 100).\n<i>Например:</i> <code>85</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (text === 'Калькулятор GPA' || text === '📊 Калькулятор GPA') {
        session.step = 'gpa_input';
        session.data = {};
        return sendMessage(chatId, `<b>Калькулятор GPA за триместр:</b>\n\nОтправь оценки и кредиты предметов через запятую.\n<b>Формат:</b> <code>Оценка Кредиты</code>\n\n<i>Пример:</i> <code>90 3, 85 4, 95 2</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (text === 'Кумулятивный GPA' || text === '📈 Кумулятивный GPA') {
        session.step = 'cgpa_input';
        session.data = {};
        return sendMessage(chatId, `<b>Кумулятивный GPA:</b>\n\nОтправь GPA и количество кредитов за каждый триместр через запятую.\n<b>Формат:</b> <code>GPA Кредиты</code>\n\n<i>Пример:</i> <code>3.5 15, 3.8 20, 3.2 18</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (text === 'Посещаемость' || text === '📋 Посещаемость') {
        session.step = 'att_lessons';
        session.data = {};
        return sendMessage(chatId, `<b>Калькулятор посещаемости (Шаг 1 из 2):</b>\n\nСколько пар в неделю по предмету?\n<i>Введи число от 1 до 20 (например: <code>3</code>)</i>`, { reply_markup: getCancelKeyboard() });
    }

    if (text === 'Конвертер GPA' || text === '🔄 Конвертер GPA') {
        session.step = 'conv_input';
        session.data = {};
        return sendMessage(chatId, `<b>Конвертер оценок в GPA:</b>\n\nВведи процентную оценку (число от 0 до 100).\n<i>Например:</i> <code>87</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (text === 'Отзыв / Поддержка' || text === '💬 Отзыв / Поддержка') {
        session.step = 'feed_input';
        session.data = {};
        const feedPrompt = isGauharUser
            ? `💬 <b>Служба поддержки и отзывов:</b>\n\nГаухар, ты точно хотела написать разработчику или случайно забыла, куда нажимала? 😉 Пиши свой вопрос или идею — создатель бота всё равно прочитает первым! 🫡`
            : `<b>Служба поддержки и обратной связи:</b>\n\nНапишите ваше сообщение, вопрос или предложение. Администратор прочитает его и сможет ответить вам прямо здесь!`;
        return sendMessage(chatId, feedPrompt, { reply_markup: getCancelKeyboard() });
    }

    // 8. Обработка быстрых команд одной строкой (/calc, /gpa, /cgpa, /att, /convert)
    if (text === '/calc' || text.startsWith('/calc ')) {
        const parts = text.split(/\s+/).slice(1);
        if (parts.length < 2) {
            return sendMessage(chatId, '❌ <b>Недостаточно данных.</b>\n<i>Формат:</i> <code>/calc РегМид РегЭнд [Файнал]</code>\n<i>Пример:</i> <code>/calc 80 85</code> или <code>/calc 80 85 90</code>');
        }
        const res = calculateGradeReport(parts[0], parts[1], parts[2], isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'total', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (text === '/gpa' || text.startsWith('/gpa ')) {
        const raw = text.replace(/^\/gpa\s*/i, '');
        const res = calculateGPAReport(raw, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'gpa', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (/^\/(?:cgpa|cumulative|totalgpa|cum)(?:\s|$)/i.test(text)) {
        const raw = text.replace(/^(\/cgpa|\/cumulative|\/totalgpa|\/cum)\s*/i, '');
        const res = calculateCumulativeGPAReport(raw, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'cumulative', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (text === '/att' || text.startsWith('/att ')) {
        const parts = text.split(/\s+/).slice(1);
        if (parts.length === 0) {
            return sendMessage(chatId, '❌ <b>Укажите количество пар в неделю.</b>\n<i>Пример:</i> <code>/att 3</code> или <code>/att 3 2</code>');
        }
        const res = calculateAttendanceReport(parts[0], parts[1], isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'attendance', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (/^\/(?:convert|conv)(?:\s|$)/i.test(text)) {
        const parts = text.split(/\s+/).slice(1);
        if (parts.length === 0) {
            return sendMessage(chatId, '❌ <b>Укажите балл для конвертации.</b>\n<i>Пример:</i> <code>/convert 87</code>');
        }
        const res = convertGradeReport(parts[0]);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'convert', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (/^\/sync_lms(?:\s|$)/i.test(text) || /^\/(?:tracker|stipend)\s+sync/i.test(text)) {
        const rawArg = text.replace(/^\/sync_lms\s*/i, '').replace(/^\/(?:tracker|stipend)\s+sync\s*/i, '').trim();
        // Only an explicit MoodleSession works here: /set_lms stores a calendar export URL,
        // which cannot open the grade report.
        const targetSession = rawArg;

        if (!targetSession) {
            return sendMessage(chatId, `🔄 <b>Автономная синхронизация оценок из Moodle LMS:</b>\n\nДля прямого скачивания журнала оценок нужна сессия <code>MoodleSession</code>:\n\n1. Открой <a href="https://lms.astanait.edu.kz">lms.astanait.edu.kz</a> в браузере.\n2. Скопируй cookie <code>MoodleSession</code>.\n3. Отправь команду:\n<code>/sync_lms ВАША_КУКА</code>\n\n<i>Также ты можешь просто переслать сообщение с оценками из LMS-бота прямо сюда!</i>`, { reply_markup: getMainKeyboard(chatId) });
        }

        await sendMessage(chatId, '⏳ <i>Подключаюсь к Moodle LMS и скачиваю табели по всем курсам...</i>');
        const gradesResult = await lmsGrades.fetchMoodleStudentGrades(targetSession);

        if (!gradesResult.ok) {
            const advice = gradesResult.retryLater ? '' : '\n\nПопробуй обновить куку: <code>/sync_lms ВАША_НОВАЯ_КУКА</code>';
            return sendMessage(chatId, `⚠️ <b>Ошибка получения оценок из LMS:</b>\n${esc(gradesResult.error || 'Не удалось загрузить журнал.')}${advice}`, { reply_markup: getMainKeyboard(chatId) });
        }

        let synthesizedText = '';
        gradesResult.courses.forEach(c => {
            synthesizedText += `${c.name || 'Subject'}\n`;
            if (c.teacher) synthesizedText += `Teacher: ${c.teacher}\n`;
            synthesizedText += `Register Midterm -> ${(c.regmid || 0).toFixed(2)}\n`;
            synthesizedText += `Register Endterm -> ${(c.regend || 0).toFixed(2)}\n`;
            synthesizedText += `Register Term -> ${(c.regterm || 0).toFixed(2)}\n`;
            synthesizedText += `Register Final -> ${c.regfinal !== null ? c.regfinal.toFixed(2) : '0.00'}\n\n`;
        });

        const studentGreeting = gradesResult.studentName ? `👤 Студент: <b>${esc(gradesResult.studentName)}</b>\n\n` : '';
        const report = calculateTrackerReport(synthesizedText, isGauharUser);
        if (!isReportValidationError(report)) {
            await statsEngine.recordCalculation({ calcType: 'tracker_lms_sync', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, `🔄 <b>Синхронизировано из Moodle LMS!</b>\n${studentGreeting}${report}`, { reply_markup: getMainKeyboard(chatId) });
    }

    if (text === 'Трекер стипендии') {
        session.step = 'tracker_input';
        return sendMessage(chatId, `🎓 <b>Трекер предметов и шансов на стипендию:</b>\n\nОтправь список предметов с баллами за РегМид и РегЭнд (по одному на строку):\n<code>Матанализ 80 85\nАлгоритмы 75 80\nАнглийский 90 95</code>\n\n<i>Формат:</i> <code>[Название] РегМид РегЭнд [Файнал]</code>`, { reply_markup: getCancelKeyboard() });
    }

    if (text === 'Шаблоны' || /^\/(?:templates|шаблоны)(?:\s|$)/i.test(text)) {
        const raw = text === 'Шаблоны' ? '' : text.replace(/^\/(?:templates|шаблоны)\s*/i, '').trim();
        if (!raw) {
            session.step = 'template_input';
            return sendMessage(chatId, `📚 <b>Предметные шаблоны (произвольные веса):</b>\n\nОтправь пары <code>Вес:Балл</code> (сумма весов = 100%):\n` +
                `• <b>Стандарт (30/30/40):</b> <code>30:85, 30:90, 40:80</code>\n` +
                `• <b>Лабы 40% (40/20/40):</b> <code>Лабы 40:95, Квизы 20:80, Файнал 40:75</code>\n` +
                `• <b>Квизы 40% (20/40/40):</b> <code>20:90, 40:85, 40:80</code>`, { reply_markup: getCancelKeyboard() });
        }
        const res = calculateTemplateReport(raw);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'other', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (/^\/(?:tracker|stipend)(?:\s|$)/i.test(text)) {
        const raw = text.replace(/^\/(?:tracker|stipend)\s*/i, '');
        if (!raw.trim()) {
            return sendMessage(chatId, `📊 <b>Трекер предметов и шансов на стипендию:</b>\n\nОтправь список предметов с баллами за РегМид и РегЭнд:\n<code>/tracker\nМатанализ 80 85\nАлгоритмы 75 80\nАнглийский 90 95\nФизика 70 65</code>\n\n<i>Формат:</i> <code>[Название] РегМид РегЭнд [Файнал]</code>\n\nБот мгновенно рассчитает шансы на обычную (70+) и повышенную (90+) стипендию и покажет критический экзамен! 🎯`, { reply_markup: getMainKeyboard(chatId) });
        }
        const res = calculateTrackerReport(raw, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'tracker', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    // 9. Пошаговые сценарии (Interactive Wizard Steps)
    if (session.step === 'tracker_input') {
        clearSession(sessionKey);
        const res = calculateTrackerReport(text, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'tracker', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (session.step === 'template_input') {
        clearSession(sessionKey);
        const res = calculateTemplateReport(text);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'other', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (session.step === 'total_regmid') {
        const val = parseFloat(text);
        if (isNaN(val) || val < 0 || val > 100) {
            return sendMessage(chatId, '❌ Введи число от 0 до 100 за РегМид. Например: <code>85</code>');
        }
        session.data.rm = val;
        session.step = 'total_regend';
        return sendMessage(chatId, `✅ <b>РегМид: ${val}</b>\n\n<b>Шаг 2 из 2:</b> Теперь введи балл за <b>РегЭнд</b> (от 0 до 100):\n<i>Например:</i> <code>80</code>`);
    }

    if (session.step === 'total_regend') {
        const val = parseFloat(text);
        if (isNaN(val) || val < 0 || val > 100) {
            return sendMessage(chatId, '❌ Введи число от 0 до 100 за РегЭнд. Например: <code>80</code>');
        }
        const rm = session.data.rm;
        const re = val;
        clearSession(chatId);

        const forecast = calculateGradeReport(rm, re, null, isGauharUser);
        if (!isReportValidationError(forecast)) {
            await statsEngine.recordCalculation({ calcType: 'total', platform: 'bot' }).catch(() => { });
        }
        const inlineKeyboard = {
            inline_keyboard: [
                [{ text: '📝 Я уже сдал экзамен — ввести Файнал', callback_data: `add_final_${rm}_${re}` }],
                [{ text: '🔄 Рассчитать другой предмет', callback_data: 'wiz_total' }]
            ]
        };
        return sendMessage(chatId, forecast, {
            reply_markup: inlineKeyboard
        });
    }

    if (session.step === 'total_final') {
        const val = parseFloat(text);
        if (isNaN(val) || val < 0 || val > 100) {
            return sendMessage(chatId, '❌ Введи число от 0 до 100 за Файнал. Например: <code>90</code>');
        }
        const rm = session.data.rm;
        const re = session.data.re;
        clearSession(chatId);

        const res = calculateGradeReport(rm, re, val, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'total', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (session.step === 'gpa_input') {
        clearSession(chatId);
        const res = calculateGPAReport(text, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'gpa', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (session.step === 'cgpa_input') {
        clearSession(chatId);
        const res = calculateCumulativeGPAReport(text, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'cumulative', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (session.step === 'att_lessons') {
        const trimmedLessons = text.trim();
        const lessons = trimmedLessons === '' ? NaN : Number(trimmedLessons);
        if (!Number.isFinite(lessons) || lessons < 1 || lessons > 20 || !Number.isInteger(lessons)) {
            return sendMessage(chatId, '❌ Введи целое число от 1 до 20 (количество занятий в неделю). Например: <code>3</code> или <code>4</code>');
        }
        session.data.lessons = lessons;
        session.step = 'att_missed';
        return sendMessage(chatId, `✅ <b>Занятий в неделю: ${lessons}</b>\n\n<b>Шаг 2 из 2:</b> Сколько занятий уже <b>пропущено</b>?\n<i>(Если ещё не пропускал, введи <code>0</code>)</i>`);
    }

    if (session.step === 'att_missed') {
        const trimmedMissed = text.trim();
        const missed = trimmedMissed === '' ? NaN : Number(trimmedMissed);
        if (!Number.isFinite(missed) || missed < 0 || missed > 200 || !Number.isInteger(missed)) {
            return sendMessage(chatId, '❌ Введите целое число от 0 до 200 (например: <code>0</code> или <code>2</code>)');
        }
        const lessons = session.data.lessons;
        clearSession(chatId);

        const res = calculateAttendanceReport(lessons, missed, isGauharUser);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'attendance', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (session.step === 'conv_input') {
        clearSession(chatId);
        const res = convertGradeReport(text);
        if (!isReportValidationError(res)) {
            await statsEngine.recordCalculation({ calcType: 'convert', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, res, { reply_markup: getMainKeyboard(chatId) });
    }

    if (session.step === 'feed_input') {
        const rl = checkRateLimit(chatId);
        if (!rl.allowed) {
            clearSession(chatId);
            return sendMessage(chatId, rl.message, { reply_markup: getMainKeyboard(chatId) });
        }
        recordRateLimit(chatId);
        clearSession(chatId);
        const targetAdmin = getPrimaryAdminId();
        if (targetAdmin && String(chatId) !== String(targetAdmin)) {
            try {
                const secAnalysis = analyzeMessageSecurity(text);
                let secWarningBlock = '';
                if (secAnalysis.warnings.length > 0) {
                    secWarningBlock = `\n\n🛡️ <b>Безопасность:</b>\n` + secAnalysis.warnings.join('\n');
                }
                const notify = `📨 <b>Новое обращение от студента:</b>\n\n` +
                    `👤 <b>От:</b> ${esc(userName)} (ID: <code>${chatId}</code>)\n` +
                    `💬 <b>Текст:</b>\n${esc(text)}` +
                    secWarningBlock + `\n\n` +
                    `<i>💡 Чтобы ответить:</i> просто ответьте на это сообщение (Reply) или <code>/reply ${chatId} Ваш ответ</code>`;
                await sendMessage(targetAdmin, notify, { disable_web_page_preview: true });
            } catch (e) {
                console.error('Failed to notify admin:', e);
            }
        }
        return sendMessage(chatId, `✅ <b>Спасибо! Ваше обращение передано администратору.</b>\nМы ответим вам в этом диалоге.`, { reply_markup: getMainKeyboard(chatId) });
    }

    // 9.5. Парсинг естественного языка для академических вопросов (Top-6)
    const nlpReport = parseNaturalLanguageAcademicQuery(text, isGauharUser);
    if (nlpReport) {
        const rl = checkRateLimit(chatId);
        if (!rl.allowed) {
            return sendMessage(chatId, rl.message, { reply_markup: getMainKeyboard(chatId) });
        }
        recordRateLimit(chatId);
        await statsEngine.recordCalculation({ calcType: 'total', platform: 'bot' }).catch(() => { });
        return sendMessage(chatId, nlpReport, { reply_markup: getMainKeyboard(chatId) });
    }

    // 9.6. Автоматическое распознавание выгрузки оценок LMS/бота (Register Midterm / Register Endterm)
    if (/Register\s*Midterm/i.test(text) && /Register\s*Endterm/i.test(text)) {
        const trackerRes = calculateTrackerReport(text, isGauharUser);
        if (!isReportValidationError(trackerRes)) {
            await statsEngine.recordCalculation({ calcType: 'tracker', platform: 'bot' }).catch(() => { });
        }
        return sendMessage(chatId, `💡 <i>Распознана выгрузка дисциплины из LMS:</i>\n\n${trackerRes}`, { reply_markup: getMainKeyboard(chatId) });
    }

    // 10. Попытка автоматического распознавания чисел (если пользователь просто отправил числа)
    const numTokens = text.split(/[\s,]+/).filter(Boolean).map(Number);
    if (numTokens.length >= 2 && numTokens.every(n => !isNaN(n) && n >= 0 && n <= 100)) {
        if (numTokens.length === 2) {
            const res = calculateGradeReport(numTokens[0], numTokens[1], null, isGauharUser);
            if (!isReportValidationError(res)) {
                await statsEngine.recordCalculation({ calcType: 'total', platform: 'bot' }).catch(() => { });
            }
            return sendMessage(chatId, `💡 <i>Распознан расчёт РегМид = ${numTokens[0]}, РегЭнд = ${numTokens[1]}:</i>\n\n${res}`, { reply_markup: getMainKeyboard(chatId) });
        }
        if (numTokens.length === 3) {
            const res = calculateGradeReport(numTokens[0], numTokens[1], numTokens[2], isGauharUser);
            if (!isReportValidationError(res)) {
                await statsEngine.recordCalculation({ calcType: 'total', platform: 'bot' }).catch(() => { });
            }
            return sendMessage(chatId, `💡 <i>Распознан итоговый расчёт РегМид = ${numTokens[0]}, РегЭнд = ${numTokens[1]}, Файнал = ${numTokens[2]}:</i>\n\n${res}`, { reply_markup: getMainKeyboard(chatId) });
        }
    }

    // 10.5. Неизвестная слэш-команда (опечатка студента)
    if (text.startsWith('/')) {
        const cmdName = text.split(/\s+/)[0];
        return sendMessage(chatId, `❓ Неизвестная команда <code>${esc(cmdName)}</code>.\n\nНапишите <code>/help</code> для списка доступных команд или выберите калькулятор на клавиатуре внизу.`, { reply_markup: getMainKeyboard(chatId) });
    }

    // 10.6. Случайные знаки или короткий шум (не создавать тикет админу и не тратить лимит студента)
    if (text.length < 3 || /^[!?. ,;:\-_+=@#$%^&*()]+$/.test(text)) {
        return sendMessage(chatId, `❓ Не удалось распознать сообщение.\n\nНажмите <b>«Инструкция»</b> или напишите <code>/help</code>, чтобы посмотреть возможности бота.`, { reply_markup: getMainKeyboard(chatId) });
    }

    // 10.7. Проверка на фишинг и вредоносные ссылки BotFather
    const secAnalysis = analyzeMessageSecurity(text);
    if (secAnalysis.isBotFatherLink || secAnalysis.warnings.length > 0) {
        const targetAdmin = getPrimaryAdminId();
        if (targetAdmin && String(chatId) !== String(targetAdmin)) {
            const secWarningBlock = '\n\n🛡️ <b>Безопасность:</b>\n' + secAnalysis.warnings.join('\n');
            const notify = `📨 <b>Сообщение от студента:</b>\n\n` +
                `👤 <b>От:</b> ${esc(userName)} (ID: <code>${chatId}</code>)\n` +
                `💬 <b>Текст:</b>\n${esc(text)}` +
                secWarningBlock + `\n\n` +
                `<i>💡 Чтобы ответить:</i> просто ответьте на это сообщение (Reply) или <code>/reply ${chatId} Ваш ответ</code>`;
            await sendMessage(targetAdmin, notify, { disable_web_page_preview: true }).catch(() => { });
        }
        if (secAnalysis.isBotFatherLink) {
            return sendMessage(chatId, `ℹ️ <b>Обратите внимание:</b> ссылки на <b>@BotFather</b> не требуются для работы бота GradeMaster.\n\n` +
                `• Для квизов AITU Learn: отправьте <code>/cookie</code>\n` +
                `• Для дедлайнов Moodle LMS: отправьте <code>/set_lms</code>\n` +
                `• Для списка калькуляторов: нажмите кнопки в меню ниже или <code>/help</code>`, { reply_markup: getMainKeyboard(chatId), disable_web_page_preview: true });
        }
    }

    // 11. Нераспознанное сообщение — не спамим админа расчётами, пишем что команда неизвестна
    return sendMessage(chatId, `❓ Неизвестная команда или некорректный запрос.\n\nНажмите <b>«Инструкция»</b> или напишите <code>/help</code>, чтобы посмотреть список команд.`, { reply_markup: getMainKeyboard(chatId) });
}

// Vercel serverless handler

module.exports = async function handler(req, res) {
    if (!protectApi(req, res, { methods: ['GET', 'POST'], maxBytes: 262144 })) return;

    if (req.method === 'GET') {
        const query = req.query || {};
        const urlObj = req.url ? new URL(req.url, 'http://localhost') : null;
        const setupParam = query.setup || query.action || (urlObj ? urlObj.searchParams.get('setup') || urlObj.searchParams.get('action') : null);

        if (setupParam === '1' || setupParam === 'setWebhook') {
            if (process.env.BOT_POLLING === 'true') {
                return res.status(409).json({ ok: false, error: 'Polling mode active; webhook setup disabled' });
            }
            const secret = (process.env.TELEGRAM_SECRET_TOKEN || '').trim();
            if (!secret) {
                return res.status(503).json({ ok: false, error: 'TELEGRAM_SECRET_TOKEN is not configured' });
            }
            const headers = req.headers || {};
            const authorization = headers['authorization'];
            const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ')
                ? authorization.slice('Bearer '.length)
                : null;
            if (!safeCompare(headers['x-telegram-bot-api-secret-token'], secret) && !safeCompare(bearer, secret)) {
                return res.status(401).json({
                    ok: false,
                    error: 'Unauthorized: TELEGRAM_SECRET_TOKEN обязателен для настройки Webhook'
                });
            }
            if (!getBotToken()) {
                return res.status(500).json({
                    ok: false,
                    error: 'TELEGRAM_BOT_TOKEN не задан в переменных окружения Vercel'
                });
            }
            try {
                const webhookUrl = `${WEBAPP_URL}/api/bot`;
                const payload = { url: webhookUrl, secret_token: secret };
                const setRes = await apiCall('setWebhook', payload);
                const me = await apiCall('getMe').catch(() => ({}));
                return res.status(200).json({
                    ok: true,
                    message: '✅ Webhook успешно привязан к Vercel!',
                    bot: me.username ? `@${me.username}` : undefined,
                    webhook_url: webhookUrl,
                    telegram_response: setRes
                });
            } catch (err) {
                return res.status(500).json({
                    ok: false,
                    error: `Ошибка привязки Webhook: ${err.message}`
                });
            }
        }

        return res.status(200).json({
            status: 'ok',
            service: 'GradeMaster Telegram Webhook',
            time: new Date().toISOString()
        });
    }

    if (process.env.BOT_POLLING === 'true') {
        return res.status(403).json({ error: 'Webhook disabled: bot runs in long-polling mode' });
    }

    // Проверка секретного токена вебхука Telegram (timing-safe); всегда fail-closed без секрета
    const secretToken = (process.env.TELEGRAM_SECRET_TOKEN || '').trim();
    if (!secretToken) {
        return res.status(503).json({ error: 'TELEGRAM_SECRET_TOKEN is not configured' });
    }
    const headerToken = req.headers ? req.headers['x-telegram-bot-api-secret-token'] : null;
    if (!headerToken || !safeCompare(headerToken, secretToken)) {
        console.warn('Unauthorized webhook request: secret token mismatch');
        return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
        const update = req.body;
        if (update && update.update_id !== undefined) {
            const claim = await claimTelegramUpdate(update);
            if (claim === 'duplicate') return res.status(200).json({ ok: true, duplicate: true });
            if (claim === 'conflict') return res.status(409).json({ ok: false, error: 'Update conflict' });
            if (claim === 'unavailable') return res.status(503).json({ ok: false, error: 'Replay storage unavailable' });
            if (claim === 'invalid') return res.status(400).json({ ok: false, error: 'Invalid update' });
        }
        if (update) {
            if (update.message) {
                await handleMessage(update.message);
            } else if (update.callback_query) {
                await handleCallbackQuery(update.callback_query);
            }
        }
        return res.status(200).json({ ok: true });
    } catch (error) {
        console.error('Webhook processing error:', error);
        return res.status(200).json({ ok: false, error: error.message });
    }
};

// 5.5. Предметный шаблон (произвольные веса компонентов)
function calculateTemplateReport(inputStr) {
    const items = String(inputStr || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
    if (items.length === 0) {
        return '❌ <b>Ошибка:</b> Укажите пары <code>Вес:Балл</code>. Пример: <code>30:85, 30:90, 40:80</code>';
    }

    let totalWeight = 0;
    let totalScore = 0;
    const rows = [];

    for (let i = 0; i < items.length; i++) {
        const match = items[i].match(/^(.*?)\s*(-?\d+(?:[.,]\d+)?)\s*[:=]\s*(-?\d+(?:[.,]\d+)?)$/);
        if (!match) {
            return `❌ <b>Ошибка в элементе #${i + 1} («${esc(items[i])}»):</b>\nОжидается формат <code>Вес:Балл</code> (например, <code>30:85</code> или <code>Лабы 40:95</code>).`;
        }
        const label = match[1].trim() || `Компонент ${i + 1}`;
        const weight = Number(match[2].replace(',', '.'));
        const score = Number(match[3].replace(',', '.'));
        if (!Number.isFinite(weight) || weight <= 0 || weight > 100) {
            return `❌ <b>Ошибка в «${esc(label)}»:</b> Вес должен быть от 1 до 100%.`;
        }
        if (!Number.isFinite(score) || score < 0 || score > 100) {
            return `❌ <b>Ошибка в «${esc(label)}»:</b> Балл должен быть от 0 до 100.`;
        }
        totalWeight += weight;
        const contrib = (score * weight) / 100;
        totalScore += contrib;
        rows.push({ label, weight, score, contrib });
    }

    if (Math.abs(totalWeight - 100) > 0.01) {
        return `❌ <b>Ошибка:</b> Сумма весов равна <b>${totalWeight.toFixed(1)}%</b>, а должна быть ровно <b>100%</b>.`;
    }

    const info = percentageToGradeInfo(totalScore);
    let msg = `📚 <b>Расчёт по предметному шаблону:</b>\n\n`;
    rows.forEach(r => {
        msg += `• <b>${esc(r.label)}</b> (${r.weight}%): <code>${r.score}</code> → <b>+${r.contrib.toFixed(2)}</b>\n`;
    });
    let tmplVerdict = '';
    if (totalScore >= 90) {
        tmplVerdict = pickEvil('tmpl_high', [
            '🏆 <i>Идеальный расклад по шаблону. Преподаватель явно не ожидал такого сопротивления.</i>',
            '🏆 <i>90+ по весам — красиво разложил предмет по полочкам.</i>',
            '🏆 <i>С такими цифрами можно спокойно закрывать вкладку и идти отдыхать.</i>'
        ]);
    } else if (totalScore >= 70) {
        tmplVerdict = pickEvil('tmpl_good', [
            '✅ <i>Бодрый результат: и предмет закрыт, и стипендия не обиделась.</i>',
            '✅ <i>Рабочий балл без лишней драмы. Нормальный полёт.</i>',
            '✅ <i>Уверенно выше порога — веса сыграли в твою пользу.</i>'
        ]);
    } else if (totalScore >= 50) {
        tmplVerdict = pickEvil('tmpl_pass', [
            '⚠️ <i>Прошёл по нижней кромке. Без стипендии, зато без летнего ретейка.</i>',
            '⚠️ <i>Сдано, и ладно. Главное — больше так близко к 50 не подлетать.</i>',
            '⚠️ <i>На тоненького, но зачёт есть зачёт.</i>'
        ]);
    } else {
        tmplVerdict = pickEvil('tmpl_fail', [
            '❌ <i>Ниже 50% — шаблон сошёлся, а вот курс нет. Пора планировать ретейк.</i>',
            '❌ <i>Веса не врут: до проходного не хватило, готовься к пересдаче.</i>',
            '❌ <i>Увы, провал. В следующий раз начинай собирать баллы чуть раньше дедлайна.</i>'
        ]);
    }

    msg += `\n🎯 <b>Итоговый балл:</b> <code>${totalScore.toFixed(2)}%</code>\n` +
        `🔤 <b>Оценка:</b> <b>${info.letter}</b> (ECTS: <b>${info.ects}</b>, GPA: <b>${info.gpa.toFixed(2)}</b>)\n\n${tmplVerdict}`;
    return msg;
}

module.exports.percentageToGradeInfo = percentageToGradeInfo;
module.exports.calculateTemplateReport = calculateTemplateReport;
module.exports.calculateGradeReport = calculateGradeReport;
module.exports.calculateGPAReport = calculateGPAReport;
module.exports.calculateTrackerReport = calculateTrackerReport;
module.exports.calculateCumulativeGPAReport = calculateCumulativeGPAReport;
module.exports.calculateAttendanceReport = calculateAttendanceReport;
module.exports.convertGradeReport = convertGradeReport;
module.exports.isAdmin = isAdmin;
module.exports.getMainKeyboard = getMainKeyboard;
module.exports.getFoolproofHelpText = getFoolproofHelpText;
module.exports.statsEngine = statsEngine;
module.exports.anonymizeUserId = statsEngine.anonymizeUserId;
module.exports.getCookieGuideText = getCookieGuideText;
module.exports.getLmsSessionKeyboard = getLmsSessionKeyboard;
module.exports.getLearnSessionKeyboard = getLearnSessionKeyboard;
module.exports.parseNaturalLanguageAcademicQuery = parseNaturalLanguageAcademicQuery;
module.exports.analyzeMessageSecurity = analyzeMessageSecurity;
module.exports.extractTargetIdFromReply = extractTargetIdFromReply;
module.exports.checkRateLimit = checkRateLimit;
module.exports.recordRateLimit = recordRateLimit;
module.exports._userRateLimits = userRateLimits;
module.exports._userCourseListMemory = userCourseListMemory;
module.exports.extractLmsCalendarOrCookie = extractLmsCalendarOrCookie;
module.exports.extractLearnSessionId = extractLearnSessionId;
module.exports.parseAndSanitizeSessionId = parseAndSanitizeSessionId;
module.exports.executeSetLms = executeSetLms;
module.exports.executeSetLearnCookie = executeSetLearnCookie;
module.exports.recordBotUser = recordBotUser;
module.exports.removeBotUser = removeBotUser;
module.exports.getAllBotUsers = getAllBotUsers;
module.exports.activeUsers = activeUsers;
module.exports.buildLmsMarkMenu = buildLmsMarkMenu;
module.exports.buildLearnMarkMenu = buildLearnMarkMenu;
module.exports.formatBroadcastContent = formatBroadcastContent;
module.exports.sendMessage = sendMessage;
module.exports.rawSendMessage = rawSendMessage;
module.exports.handleMessage = handleMessage;
module.exports.getBotInfo = getBotInfo;
module.exports._setBotInfoForTesting = _setBotInfoForTesting;
module.exports.startPolling = startPolling;
module.exports.stopPolling = stopPolling;

// Long polling (VPS): getUpdates instead of the webhook. Updates of one chat run
// in order; different chats run concurrently, so a slow or hung handler never
// stalls polling for everyone else.

let polling = null;

function getUpdateChatId(update) {
    return update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? update.callback_query?.from?.id;
}

function dispatchUpdate(state, update) {
    const key = String(getUpdateChatId(update) ?? `update:${update.update_id}`);
    const previous = state.chats.get(key) || Promise.resolve();
    const next = previous
        .then(() => {
            if (update.message) return handleMessage(update.message);
            if (update.callback_query) return handleCallbackQuery(update.callback_query);
            return undefined;
        })
        .catch(err => console.error('Update handling error:', err));
    state.chats.set(key, next);
    next.then(() => {
        if (state.chats.get(key) === next) state.chats.delete(key);
    });
}

async function pollUpdates(state) {
    const { signal } = state.controller;
    const configuredTimeout = Number(process.env.TELEGRAM_POLL_TIMEOUT_SECONDS);
    const pollTimeout = Number.isInteger(configuredTimeout) && configuredTimeout >= 1 && configuredTimeout <= 30
        ? configuredTimeout
        : 30;
    let offset = 0;
    let backoff = 1000;
    let webhookRemoved = false;
    let conflicts = 0;

    while (!state.stop) {
        try {
            if (!webhookRemoved) {
                await callTelegram('deleteWebhook', { drop_pending_updates: false }, { signal });
                webhookRemoved = true;
                if (!state.announced) {
                    state.announced = true;
                    console.log('🤖 Long polling started (webhook removed)');
                }
            }
            const updates = await callTelegram('getUpdates', {
                offset,
                timeout: pollTimeout,
                allowed_updates: ['message', 'callback_query']
            }, { timeoutMs: (pollTimeout + 10) * 1000, signal });
            backoff = 1000;
            conflicts = 0;
            for (const update of updates || []) {
                offset = Math.max(offset, update.update_id + 1);
                dispatchUpdate(state, update);
            }
        } catch (err) {
            if (state.stop) break;
            if (err instanceof TelegramError && err.code === 401) {
                console.error('❌ Invalid TELEGRAM_BOT_TOKEN (401) — polling stopped');
                process.exit(1);
            }
            if (err instanceof TelegramError && err.code === 409) {
                console.warn('⚠️ 409 Conflict: another getUpdates consumer or webhook is active');
                webhookRemoved = false;
                conflicts += 1;
                if (conflicts > 1) await delay(30000, undefined, { signal }).catch(() => { });
                continue;
            }
            console.error(`Polling error: ${err.message}`);
            await delay(backoff, undefined, { signal }).catch(() => { });
            backoff = Math.min(backoff * 2, 60000);
        }
    }
}

function startPolling() {
    if (polling) return polling.done;
    const state = { stop: false, announced: false, controller: new AbortController(), chats: new Map(), done: null };
    polling = state;
    state.done = pollUpdates(state);
    return state.done;
}

/** Stops polling and waits (up to 15 s) for updates that are already being handled. */
async function stopPolling() {
    if (!polling) return;
    const state = polling;
    state.stop = true;
    state.controller.abort();
    await state.done;
    await Promise.race([
        Promise.allSettled([...state.chats.values()]),
        delay(15000, undefined, { ref: false })
    ]);
    polling = null;
}

if (require.main === module) startPolling();

