// api/quizzes.js
// REST API эндпоинт для отображения квизов AITU на сайте GradeMaster

const aitu = require('./bot/aitu.js');
const { safeCompare, safeErrorLabel } = require('./_lib/util.js');
const { protectApi } = require('./_lib/security.js');

module.exports = async function handler(req, res) {
    if (!protectApi(req, res, { methods: ['GET'] })) return;

    const secret = (process.env.CRON_SECRET || '').trim();
    if (!secret) {
        return res.status(503).json({ ok: false, error: 'Quizzes secret is not configured' });
    }
    if (secret) {
        const authHeader = req.headers ? (req.headers['authorization'] || req.headers['Authorization']) : null;
        if (typeof authHeader !== 'string' || !safeCompare(authHeader, `Bearer ${secret}`)) {
            return res.status(401).json({ ok: false, error: 'Unauthorized' });
        }
    }

    try {
        const result = await aitu.getUpcomingQuizzes();
        return res.status(200).json(result);
    } catch (err) {
        console.error('API /api/quizzes error:', safeErrorLabel(err));
        return res.status(500).json({ ok: false, error: 'Failed to fetch quizzes' });
    }
};
