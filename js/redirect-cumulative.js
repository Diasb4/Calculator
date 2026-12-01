(function () {
    try {
        if (typeof window !== 'undefined' && window.location && (window.location.protocol === 'http:' || window.location.protocol === 'https:') && typeof window.location.replace === 'function') {
            window.location.replace('CumulativeGPA.html' + (window.location.search || '') + (window.location.hash || ''));
        }
    } catch (_) { /* Redirect skipped in non-browser environment */ }
})();
