document.addEventListener('DOMContentLoaded', () => {
    const pages = new Set([
        'main/TotalCalculator.html', 'main/ScholarshipTracker.html', 'main/CalculatorGPA.html',
        'main/templated_calculator.html', 'main/CumulativeGPA.html', 'main/AttendanceCalculator.html'
    ]);
    document.querySelectorAll('[data-page]').forEach(button => {
        const target = button.dataset.page;
        if (!pages.has(target)) return;
        button.addEventListener('click', () => {
            trackNavigation(button.dataset.navigation);
            window.location.href = target;
        });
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
