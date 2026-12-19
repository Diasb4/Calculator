const { setTimeout: delay } = require('node:timers/promises');

const REQUEST_INTERVAL_MS = 1000;
const COOLDOWN_MS = 15 * 60 * 1000;
const MAX_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MAX_PENDING_REQUESTS = 24;
const hosts = new Map();

function lmsRequestError(err) {
    if (err?.code === 'LMS_PAUSED') {
        const status = [403, 429, 503].includes(err.status) ? `LMS ответил с кодом HTTP ${err.status}. ` : '';
        return `${status}Запросы к LMS временно приостановлены после ошибок доступа. Попробуйте позже.`;
    }
    if (err?.code === 'LMS_BUSY') return 'Очередь запросов к LMS занята. Попробуйте позже.';
    return null;
}

function pauseRequests(state, response) {
    state.backoff = Math.min(state.backoff * 2 || COOLDOWN_MS, MAX_COOLDOWN_MS);
    const retryAfter = response?.headers?.get?.('retry-after');
    const seconds = Number(retryAfter);
    const retryAt = retryAfter && Number.isFinite(seconds)
        ? Date.now() + seconds * 1000
        : Date.parse(retryAfter);
    const validRetryAt = Number.isFinite(retryAt) && retryAt <= 8.64e15 ? retryAt : 0;
    state.pausedUntil = Math.max(Date.now() + state.backoff, validRetryAt);
    console.warn('LMS requests paused until', new Date(state.pausedUntil).toISOString());
}

function assertAvailable(state) {
    if (state.pausedUntil > Date.now()) {
        throw Object.assign(new Error('LMS requests temporarily paused'), { code: 'LMS_PAUSED' });
    }
}

// Serialize requests per LMS host and check the pause again after waiting in the queue.
async function fetchLms(url, options, timeoutMs) {
    const hostname = new URL(url).hostname;
    if (!hosts.has(hostname)) {
        hosts.set(hostname, { tail: Promise.resolve(), pending: 0, nextRequestAt: 0, pausedUntil: 0, failures: 0, backoff: 0 });
    }
    const state = hosts.get(hostname);
    assertAvailable(state);
    if (state.pending >= MAX_PENDING_REQUESTS) {
        throw Object.assign(new Error('LMS request queue is full'), { code: 'LMS_BUSY' });
    }

    state.pending++;
    const request = state.tail.then(async () => {
        assertAvailable(state);
        const waitMs = state.nextRequestAt - Date.now();
        if (waitMs > 0) await delay(waitMs);
        assertAvailable(state);
        state.nextRequestAt = Date.now() + REQUEST_INTERVAL_MS;

        let response;
        try {
            response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
        } catch (err) {
            state.failures++;
            if (state.backoff || state.failures >= 3) pauseRequests(state);
            throw err;
        }

        if ([403, 429, 503].includes(response.status)) {
            pauseRequests(state, response);
            response.body?.cancel?.()?.catch(() => {});
            throw Object.assign(new Error('LMS access error'), { code: 'LMS_PAUSED', status: response.status });
        } else if (response.status >= 500) {
            state.failures++;
            if (state.backoff || state.failures >= 3) pauseRequests(state, response);
        } else {
            state.failures = 0;
            state.backoff = 0;
            state.pausedUntil = 0;
        }
        return response;
    });
    state.tail = request.catch(() => {}).finally(() => { state.pending--; });
    return request;
}

module.exports = { fetchLms, lmsRequestError };
