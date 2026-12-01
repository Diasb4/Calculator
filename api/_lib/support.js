// Public configuration only. No bank credentials or payment processing in GradeMaster.
function kaspiPaymentUrl(raw) {
    if (typeof raw !== 'string' || raw.length > 2048) return null;
    try {
        const url = new URL(raw.trim());
        if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port) return null;
        if (url.hostname !== 'kaspi.kz' && !url.hostname.endsWith('.kaspi.kz')) return null;
        if (!url.pathname || url.pathname === '/') return null;
        return url.href;
    } catch { return null; }
}

function getSupportConfig() {
    const paymentUrl = kaspiPaymentUrl(process.env.TIP_JAR_URL);
    const enabled = process.env.TIP_JAR_ENABLED === 'true' && Boolean(paymentUrl);
    return {
        enabled,
        provider: 'Kaspi Pay',
        paymentUrl: enabled ? paymentUrl : null,
        // Kaspi's public payment-link guide instructs the buyer to enter the amount.
        // Do not invent undocumented query parameters to prefill or confirm payments.
        amountMode: 'manual',
        recipient: enabled ? String(process.env.TIP_JAR_RECIPIENT || '').trim().slice(0, 120) : ''
    };
}

function getSupportPageUrl() {
    try {
        const url = new URL(process.env.WEBAPP_URL || 'https://calculator-not-404.vercel.app');
        if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
        url.pathname = '/support';
        url.search = '';
        url.hash = '';
        return url.href;
    } catch { return null; }
}

function canLinkSupportFromBot() {
    // Vercel and the VPS have separate environments. Never infer website payment
    // state from the bot's local flag; every support-page link needs explicit review.
    return process.env.TIP_JAR_BOT_ENABLED === 'true';
}

function getBotSupportResponse() {
    const config = getSupportConfig();
    const pageUrl = canLinkSupportFromBot() ? getSupportPageUrl() : null;
    return {
        text: '<b>Поддержать GradeMaster</b>\n\n' +
            'Free Forever — Supported by Community.\n\n' +
            'Все калькуляторы, интеграции и бот остаются бесплатными. Поддержка добровольная: без подписок, платных функций и привилегий.\n\n' +
            'Можно выбрать 200 / 500 (рекомендуемая) / 1 000 ₸ или другую комфортную сумму. ' +
            'Сумму и получателя нужно подтвердить в Kaspi.kz.\n\n' +
            (config.enabled && pageUrl ? 'Подробнее — на странице поддержки.' : 'Поддержка через Kaspi Pay пока недоступна. Пользуйтесь всеми функциями бесплатно.'),
        ...(pageUrl ? { reply_markup: { inline_keyboard: [[{ text: config.enabled ? 'Поддержать проект' : 'О проекте и поддержке', url: pageUrl }]] } } : {})
    };
}

module.exports = { kaspiPaymentUrl, getSupportConfig, getSupportPageUrl, canLinkSupportFromBot, getBotSupportResponse };
