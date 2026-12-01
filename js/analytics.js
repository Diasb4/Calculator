// js/analytics.js
// Anonymous, zero-PII client telemetry for GradeMaster
(function () {
    'use strict';

    function getAnonId() {
        try {
            let id = localStorage.getItem('gm_anon_id');
            if (!id || typeof id !== 'string' || id.length < 5) {
                id = 'w_' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
                localStorage.setItem('gm_anon_id', id);
            }
            return id;
        } catch {
            return 'w_temp_' + Math.random().toString(36).slice(2, 8);
        }
    }

    function sendEvent(type, calcType, financial) {
        try {
            const anonId = getAnonId();
            const payload = JSON.stringify({
                event_id: window.crypto && window.crypto.randomUUID
                    ? window.crypto.randomUUID()
                    : 'evt_' + Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2),
                anonId: anonId,
                type: type,
                calcType: calcType,
                ...(financial || {}),
                platform: 'web'
            });

            if (navigator.sendBeacon) {
                const blob = new Blob([payload], { type: 'application/json' });
                if (navigator.sendBeacon('/api/stats', blob)) return;
            }
            if (window.fetch) {
                fetch('/api/stats', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: payload,
                    keepalive: true
                }).catch(function () {});
            }
        } catch (_) {
            // Failsafe: never break calculator functionality
        }
    }

    function getAlmatyDateStr() {
        try {
            if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
                return new Intl.DateTimeFormat('en-CA', {
                    timeZone: 'Asia/Almaty',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit'
                }).format(new Date());
            }
        } catch (_) {
            // Fallback to UTC+5 offset if Intl timeZone is unavailable
        }
        return new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }

    // Record visit once per session (Astana / Asia/Almaty calendar day)
    try {
        var todayKey = 'gm_visit_' + getAlmatyDateStr();
        if (typeof sessionStorage !== 'undefined' && sessionStorage) {
            if (!sessionStorage.getItem(todayKey)) {
                sessionStorage.setItem(todayKey, '1');
                sendEvent('visit');
            }
        }
    } catch (_) {
        // Failsafe in restricted environments
    }

    // Global helper for tracking calculations
    window.trackCalculation = function (calcType) {
        sendEvent('calc', calcType);
    };
    window.trackFinancialEvent = function (finAction, amount) {
        if (!['support_view', 'tip_select', 'tip_click'].includes(finAction)) return;
        if (amount !== undefined && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > 1000000 || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001)) return;
        sendEvent('fin', undefined, { finAction: finAction, ...(finAction !== 'support_view' && amount !== undefined ? { amount: amount } : {}) });
    };
})();
