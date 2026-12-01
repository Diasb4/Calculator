(function () {
    'use strict';
    function initSupport() {
        const custom = document.getElementById('support-custom');
        const payment = document.getElementById('support-pay');
        if (!custom || !payment) return;
        const buttons = Array.from(document.querySelectorAll('[data-amount]'));
        const status = document.getElementById('support-status');
        const error = document.getElementById('support-amount-error');
        const selection = document.getElementById('support-selection');
        const recipient = document.getElementById('support-recipient');
        let preset = 500;
        let config = null;
        let failed = false;
        function text(key, params) { return typeof getTranslation === 'function' ? getTranslation(key, params) : key; }
        function track(action, amount) { if (typeof window.trackFinancialEvent === 'function') window.trackFinancialEvent(action, amount); }
        function amount() {
            const raw = String(custom.value || '').trim();
            const value = raw ? Number(raw) : preset;
            return Number.isFinite(value) && value > 0 && value <= 1000000 && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001 ? value : null;
        }
        function validUrl(value) {
            try {
                const url = new URL(value);
                return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
                    (url.hostname === 'kaspi.kz' || url.hostname.endsWith('.kaspi.kz')) && url.pathname !== '/' ? url.href : null;
            } catch (_) { return null; }
        }
        function render() {
            const value = amount();
            const locale = document.documentElement.lang === 'kk' ? 'kk-KZ' : document.documentElement.lang === 'en' ? 'en-US' : 'ru-RU';
            const formatted = value === null ? '' : new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
            buttons.forEach(button => button.setAttribute('aria-pressed', String(!String(custom.value || '').trim() && Number(button.dataset.amount) === preset)));
            error.textContent = value === null ? text('support_invalid_amount') : '';
            custom.setAttribute('aria-invalid', String(value === null));
            selection.textContent = value === null ? '' : text('support_selected_amount', { amount: formatted });
            const url = config?.enabled === true && navigator.onLine !== false ? validUrl(config.paymentUrl) : null;
            const enabled = Boolean(url && value !== null);
            payment.setAttribute('aria-disabled', String(!enabled));
            if (enabled) { payment.href = url; payment.removeAttribute('tabindex'); }
            else { payment.removeAttribute('href'); payment.setAttribute('tabindex', '-1'); }
            const key = failed || navigator.onLine === false ? 'support_unavailable' : config?.enabled === true && url ? 'support_ready' : 'support_pending';
            status.dataset.translate = key;
            status.textContent = text(key);
            recipient.hidden = !url || !config?.recipient;
            recipient.textContent = recipient.hidden ? '' : text('support_recipient', { name: config.recipient });
        }
        buttons.forEach(button => button.addEventListener('click', () => {
            preset = Number(button.dataset.amount);
            custom.value = '';
            render();
            track('tip_select', preset);
        }));
        custom.addEventListener('input', render);
        custom.addEventListener('change', () => { const value = amount(); if (value !== null) track('tip_select', value); });
        payment.addEventListener('click', event => {
            render();
            if (payment.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
            track('tip_click', amount());
        });
        window.addEventListener('languageChanged', render);
        window.addEventListener('offline', render);
        async function loadConfig() {
            config = null;
            failed = false;
            render();
            try {
                const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined;
                const response = await fetch('/api/support', { cache: 'no-store', signal: signal });
                if (!response.ok) throw new Error('Unavailable');
                config = await response.json();
            } catch (_) { failed = true; }
            render();
        }
        window.addEventListener('online', loadConfig);
        track('support_view');
        loadConfig();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initSupport, { once: true });
    else initSupport();
})();
