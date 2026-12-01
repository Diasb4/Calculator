const FIN_ACTION_BUCKETS = Object.freeze({ support_view: 'views', tip_select: 'selects', tip_click: 'clicks' });
const FIN_AMOUNT_BUCKETS = Object.freeze(['200', '500', '1000', 'custom', 'unspecified']);

function normalizeFinancialFields(event) {
    if (!event || !Object.hasOwn(FIN_ACTION_BUCKETS, event.finAction)) return null;
    if (event.amount !== undefined) {
        if (typeof event.amount !== 'number' || !Number.isFinite(event.amount) || event.amount < 0 || event.amount > 1000000) return null;
        if (Math.abs(Math.round(event.amount * 100) - event.amount * 100) > 0.000001) return null;
    }
    return {
        finAction: event.finAction,
        ...(event.finAction !== 'support_view' && event.amount !== undefined ? { amount: Number(event.amount.toFixed(2)) } : {})
    };
}

function financialAmountBucket(amount) {
    if (amount === undefined || amount === 0) return 'unspecified';
    const value = String(amount);
    return FIN_AMOUNT_BUCKETS.includes(value) ? value : 'custom';
}

module.exports = { FIN_ACTION_BUCKETS, FIN_AMOUNT_BUCKETS, normalizeFinancialFields, financialAmountBucket };
