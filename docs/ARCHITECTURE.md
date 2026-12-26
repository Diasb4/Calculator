# Архитектура GradeMaster

GradeMaster построен по двухконтурной схеме: **веб-сайт (PWA)** отдаётся с Vercel Edge CDN, а **Telegram-бот, крон и единая база Redis** работают в Docker на VPS.

```mermaid
flowchart TD
    Browser["Веб-браузер (PWA)"] --> VercelStatic["Vercel CDN (HTML / CSS / JS / sw.js)"]
    Browser -->|POST /api/stats| VercelStats["Vercel: api/stats.js"]
    Browser -->|GET /api/support| VercelSupport["Vercel: api/support.js"]
    Browser -->|POST /api/telegram| VercelFeedback["Vercel: api/telegram.js"]

    VercelStats -->|HTTPS Bearer + event_id| VpsIngest["VPS: /api/analytics/events"]
    VpsIngest -->|Atomic Lua EVAL| Redis[("VPS Redis 7.4 (AOF)")]

    TGUser["Студент в Telegram"] <-->|Long Polling| VpsBot["VPS: server.js + api/bot/index.js"]
    VpsCron["VPS In-Process Cron (15 мин)"] --> VpsBot
    VpsBot <--> Redis
    VpsCron <--> Redis

    VpsBot -->|Запрос оценок| LMS["lms.astanait.edu.kz"]
```

## Основные компоненты

### 1. Веб-приложение (Frontend / PWA)

- **Стек:** чистый HTML5, CSS3 (CSS-переменные, светлая/тёмная тема), Vanilla ES6+ JS без сборщиков и тяжёлых фреймворков.
- **Страницы:** `index.html` + `main/` (`TotalCalculator.html`, `ScholarshipTracker.html`, `CalculatorGPA.html`, `CumulativeGPA.html`, `TargetGPA.html`, `AttendanceCalculator.html`, `GradeConverter.html`, `templated_calculator.html`, `Support.html`, `Feedback.html`).
- **Офлайн и кэш:** Service Worker (`sw.js`) с политикой Network-First для HTML/CSS/JS и Cache-First для SVG-иконок.
- **Безопасность:** строгий CSP без inline `<script>` и `on*=` (единый источник заголовков — `vercel.json`, переиспользуется в `server.js`).

### 2. Серверная часть и API (`server.js`, `api/`)

- `server.js` — автономный HTTP-сервер для VPS/локального запуска: отдаёт публичные файлы сайта, маршрутизирует `/api/*`, запускает Telegram long polling (`BOT_POLLING=true`) и фоновый крон (`ENABLE_BACKGROUND_CRON=true`).
- `api/bot/index.js` — обработчик команд, визардов, NLP-парсера, инлайн-меню, админ-панели (`/admin`) и вебхук-контроллер.
- `api/bot/lms_grades.js` загружает оценки по команде в личном чате. `api/bot/lms-network.js` ограничивает частоту запросов.
- `api/cron.js` сохраняет ежедневные снимки статистики (`gm:snapshot:YYYY-MM-DD`) и отправляет утренний отчёт администраторам.
- `api/stats.js` + `api/_lib/analytics-relay.js` + `api/analytics/events.js` — релей веб-аналитики и финансовой телеметрии с Vercel на VPS.
- `api/stats/engine.js` — общий слой доступа к Redis (TCP через `redis` или Upstash REST) с In-Memory fallback для локальной разработки и тестов.
- `api/support.js` + `api/_lib/support.js` — публичная конфигурация Tip Jar (Kaspi Pay).
- `api/_lib/security.js`, `api/_lib/replay.js`, `api/_lib/util.js` — единая защита границ (`protectApi`), replay-защита (`claimTelegramUpdate`), `safeCompare`.

### 3. Хранилище (Redis)

- **Ключи аналитики:** `gm:dau:<YYYY-MM-DD>`, `gm:dau:bot:<date>`, `gm:dau:web:<date>`, `gm:users:all`, `gm:calcs:*`, `gm:evt:<event_id>` (7-дневная дедупликация), `gm:snapshot:<date>` (без TTL).
- **Финансовая телеметрия (изолирована):** `gm:fin:*` (`views`, `selects`, `clicks`, платформы и суммы).
- `gm:all_users` хранит адресатов рассылки бота. `gm:alert:admin_stats:*` предотвращает повторную отправку утренних отчётов.
- При [обновлении](DEPLOYMENT.md#обновление-бота) модуль `api/_lib/retired-keys.js` удаляет устаревшие данные. Скрипты резервного копирования используют тот же список исключений.
