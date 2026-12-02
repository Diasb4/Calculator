document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('a[data-navigation]').forEach(link => {
        link.addEventListener('click', () => trackNavigation(link.dataset.navigation));
    });
});

// Функции для отслеживания в Google Analytics
function trackNavigation(page) {
    if (typeof gtag !== 'undefined') {
        gtag('event', 'navigation', {
            'event_category': 'navigation',
            'event_label': page,
            'value': 1
        });
    }
}

// Функция для отслеживания пасхалок
function trackEasterEgg() {
    if (typeof gtag !== 'undefined') {
        gtag('event', 'easter_egg', {
            'event_category': 'engagement',
            'event_label': 'main_page_secret',
            'value': 1
        });
    }
}
