// Снимки статистики и утренний отчёт администраторам.
const statsEngine = require('./stats/engine.js');
const { safeCompare, safeErrorLabel, getAdminChatIds, BoundedSet } = require('./_lib/util.js');
const { protectApi } = require('./_lib/security.js');
const { protectAdminReplay } = require('./_lib/replay.js');
const { sendText } = require('./_lib/telegram.js');
const { ensureRetiredKeysRemoved } = require('./_lib/retired-keys.js');

const sentReports = new BoundedSet(1000);

async function sendAdminReport(adminId, today, text) {
    const key = `gm:alert:admin_stats:${adminId}:${today}`;
    if (sentReports.has(key) || await statsEngine.kvCommand(['GET', key])) return false;

    try {
        await sendText(adminId, text);
    } catch (error) {
        console.warn('Admin report delivery failed:', safeErrorLabel(error));
        if (!error.deliveredChunks) return false;
    }
    sentReports.add(key);
    await statsEngine.kvCommand(['SET', key, '1', 'EX', 3 * 86400]);
    return true;
}

async function runCron({ now = new Date(), force = false } = {}) {
    await ensureRetiredKeysRemoved();
    const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' });
    const yesterday = new Date(now.getTime() - 86400000);
    try {
        await statsEngine.saveDailySnapshot(dateFormat.format(yesterday));
    } catch (err) {
        console.warn('Daily snapshot warning in cron:', safeErrorLabel(err));
    }

    const astanaHour = Number(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Almaty',
        hour: 'numeric',
        hourCycle: 'h23'
    }).format(now));

    const isMorningWindow = astanaHour >= 8 && astanaHour <= 11;
    const adminChatIds = getAdminChatIds();
    let dailySent = 0;
    if (adminChatIds.length && (isMorningWindow || force)) {
        const todayStr = dateFormat.format(now);
        try {
            const stats = await statsEngine.getStatsSummary();
            if (stats && (stats.dauYesterday > 0 || stats.calcsYesterday > 0)) {
                const morningNote = `☀️ <b>Доброе утро! GradeMaster:</b>\n\n` +
                    `📊 <i>Вчера сервисом воспользовались <b>${stats.dauYesterday}</b> студентов (сделано <b>${stats.calcsYesterday}</b> расчётов).</i>\n` +
                    `👥 <i>Всего пользователей: <b>${stats.totalUsers}</b> | Всего расчётов: <b>${stats.totalCalcs}</b>.</i>`;
                for (const adminId of adminChatIds) {
                    if (await sendAdminReport(adminId, todayStr, morningNote)) dailySent++;
                }
            }
        } catch (err) {
            console.warn('Admin morning stats warning in cron:', safeErrorLabel(err));
        }
    }

    return { ok: true, dailySent };
}

module.exports = async function handler(req, res) {
    if (!protectApi(req, res, { methods: ['GET', 'POST'] })) return;
    // Проверка CRON_SECRET (timing-safe); в production/preview без секрета — отказ
    const authHeader = req?.headers ? (req.headers['authorization'] || req.headers['Authorization']) : null;
    const secret = (process.env.CRON_SECRET || '').trim();
    if (!secret) {
        return res.status(503).json({ error: 'CRON_SECRET is not configured' });
    }
    if (typeof authHeader !== 'string' || !safeCompare(authHeader, `Bearer ${secret}`)) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    if (!await protectAdminReplay(req, res)) return;
    const result = await runCron({ force: req?.query?.force === '1' });
    return res.status(200).json(result);
};

module.exports.runCron = runCron;
