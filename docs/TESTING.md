# Тестирование и контроль качества

В проекте используется нативный тест-раннер Node.js (`node:test`) и `linkedom` для эмуляции браузерного DOM без запуска headless-браузера.

## Основные команды

```bash
npm run check          # Проверка синтаксиса всех JS-файлов и отсутствия секретов
npm test               # Все тесты из tests/*.test.cjs, включая API и Telegram-бота
npm run audit:secrets  # Сканирование истории Git через gitleaks (требуется Python)
npm audit --audit-level=moderate
```

Дополнительные интеграционные скрипты (используются в CI):
- `npm run test:financial:redis` — проверка изоляции финансовой телеметрии `gm:fin:*` на временном Redis.
- `npm run test:security:redis` — проверка ACL, replay-хранилища и восстановления Redis.
- `npm run test:deploy` / `npm run test:deploy:docker` — проверка сценариев деплоя и отката.

## Структура тестов (`tests/`)

| Файл | Что проверяет |
| --- | --- |
| `project.test.cjs` | Инициализация всех HTML-страниц (`ru`/`kk`/`en`), формулы всех калькуляторов, локализация, PWA, команды бота, парсеры LMS/Learn |
| `p1-audit.test.cjs` | Регрессии аудита P1, паритет сайта и бота (`CalculatorGPA` с буквами, `GradeConverter`, `/templates`), формула и таблица прогнозов `TargetGPA` |
| `stats.test.cjs` | Псевдонимизация HMAC-SHA256, дедупликация DAU/WAU/MAU, формат `/stats`, mock Upstash REST |
| `analytics-relay.test.cjs` | Валидация событий релея, HTTPS-ограничение, приёмник `/api/analytics/events`, атомарная дедупликация Lua `EVAL` |
| `support.test.cjs` | Страница `/support`, конфиг Kaspi Pay, `/support` и `/donate` в боте, изоляция `gm:fin:*` от счётчиков калькуляторов |
| `security.test.cjs` | SSRF allowlist, XSS-экранирование iCal, timing-safe проверка секретов, IP rate-limiting |
| `security-boundaries.test.cjs` | Fail-closed поведение API без секретов, CORS allowlist, лимиты тела `413`, изоляция групповых чатов |
| `security-deep.test.cjs` | IDOR-защита приватных колбэков, replay-защита вебхука и подписанных админ-запросов, лимиты чтения ответов |
| `hardening.test.cjs` | Шифрование `sealSecret`/`openSecret` (AES-256-GCM), `splitMessage`, retry 429 в Telegram API, изоляция статики в `server.js` |
| `telegram.test.cjs` | Обработка формы обратной связи, валидация, таймауты и безопасные коды ошибок |
| `ci-check.test.cjs` | Работа проверочного скрипта `.github/scripts/check-ci.js` |

