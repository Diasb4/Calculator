# Развёртывание (Docker, Vercel, Redis и CI/CD)

## 1. Переменные окружения

Полный шаблон — в [`.env.example`](../.env.example).

| Переменная | Где задаётся | Назначение |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | VPS, Vercel (Feedback) | Токен бота от `@BotFather` |
| `ADMIN_CHAT_ID` | VPS | ID администраторов через запятую (`/admin`, `/stats`, `/broadcast`) |
| `TELEGRAM_CHAT_ID` | Vercel | Чат для заявок обратной связи (`api/telegram.js`) |
| `REDIS_URL`, `REDIS_ACL_FILE` | VPS | Подключение приложения к Redis и путь к файлу ACL |
| `REDIS_MIGRATION_ENV_FILE` | VPS | Необязательный путь к файлу отдельной роли для очистки Redis |
| `CRON_SECRET` | VPS, Vercel | Bearer-секрет для `/api/cron` и `GET /api/stats` |
| `ANALYTICS_BACKEND_URL` | **Только Vercel** | Полный HTTPS URL приёмника VPS (`https://<host>/api/analytics/events`) |
| `ANALYTICS_BACKEND_TOKEN` | **Только Vercel** | Bearer-токен отправителя релея |
| `ANALYTICS_INGEST_TOKEN` | **Только VPS** | Bearer-токен приёмника (совпадает с `ANALYTICS_BACKEND_TOKEN`) |
| `TIP_JAR_ENABLED` / `TIP_JAR_URL` / `TIP_JAR_RECIPIENT` | Vercel (и опц. VPS) | Включение страницы `/support` и публичная ссылка `https://pay.kaspi.kz/pay/...` |
| `TIP_JAR_BOT_ENABLED` | VPS | Показ ссылки на `/support` в ответе `/support` бота |
| `WEBAPP_URL` | VPS, Vercel | Публичный HTTPS-домен сайта (по умолчанию `https://calculator-not-404.vercel.app`) |

## 2. Запуск бота и Redis на VPS (Docker)

Docker Compose запускает бота и Redis с AOF без публикации портов наружу. Одноразовый контейнер `cleanup` выполняет миграцию перед стартом бота. Для нативного Redis нужны настроенный ACL и ключ `__gm_environment` со значением `production`.

```bash
git clone https://github.com/Diasb4/Calculator.git /opt/grademaster
cd /opt/grademaster
cp .env.example .env && chmod 600 .env
# Заполнить секреты в .env
docker compose up -d --build
docker compose logs -f bot
```

Для приёма веб-аналитики с Vercel опубликуйте порт контейнера на `127.0.0.1` через локальный `docker-compose.override.yml` (например, `127.0.0.1:3010:3000`) и проксируйте его через HTTPS reverse proxy (Nginx / Caddy / Cloudflare Tunnel). Подробнее — в [docs/analytics-relay.md](analytics-relay.md).

### Обновление бота

На VPS выполните из каталога проекта

```bash
git pull --ff-only
docker compose up -d --build
docker compose logs cleanup bot
```

При запуске обновлённого кода миграция удаляет списки подписчиков, сессии, отметки о сдаче и ключи уведомлений о заданиях Moodle и квизах Learn. Она сохраняет общую аудиторию бота, расписание, статистику, платежную аналитику и ключи защиты от повторных запросов. Старые файлы резервных копий не меняются. Скрипты экспорта и импорта пропускают удалённые ключи.

Для полного обхода нужны права `SCAN`, `DEL`, `EXISTS` и `SET`. Если роль приложения ограничена, Compose берёт `REDIS_URL` и `KV_ENVIRONMENT=production` для одноразового контейнера из `.redis/production/restore.env`. Другой путь задаётся через `REDIS_MIGRATION_ENV_FILE`. Адрес сервера и номер БД должны совпадать с подключением бота. Секреты этой роли остаются в контейнере очистки.

Бот проверяет миграцию при запуске, а в serverless-режиме при первом авторизованном обновлении или вызове крона. При успехе в БД появляется `gm:migrations:remove_deadlines_v1` со значением `1`. Без доступа к `SCAN` бот может очистить только данные известных чатов и подписок. Если в логах есть `Retired key cleanup incomplete`, проверьте доступ и повторите запуск с файлом роли для миграции. После сбоя повторный запуск безопасен.

Для обновлённого бота больше не нужны `SESSION_ENC_KEY`, `AITU_SESSION_ID`, `AITU_LMS_SESSION_ID`, `LMS_ALLOWED_HOST` и лимиты подписчиков. Значения из существующего `.env` удаляйте отдельно.

## 3. Деплой сайта на Vercel

1. Подключите репозиторий `Diasb4/Calculator` (Root Directory — корень репозитория).
2. В **Settings → Environment Variables (Production)** задайте `ANALYTICS_BACKEND_URL`, `ANALYTICS_BACKEND_TOKEN`, `TIP_JAR_ENABLED`, `TIP_JAR_URL`, `TIP_JAR_RECIPIENT`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
3. Не задавайте `ANALYTICS_INGEST_TOKEN` на Vercel и не включайте Vercel Cron (крон работает на VPS).
4. `vercel.json` настраивает rewrite `/support` → `/main/Support.html` и заголовки безопасности.

## 4. Локальное тестирование бота (песочница)

Чтобы проверить бота на своём ПК, не затрагивая прод на VPS:
1. Создайте тестового бота в `@BotFather`.
2. Укажите в локальном `.env`: `TELEGRAM_BOT_TOKEN=<test_token>`, `ADMIN_CHAT_ID=<your_id>`, `BOT_POLLING=true`, оставив `REDIS_URL`, `KV_REST_API_URL` и `ANALYTICS_BACKEND_URL` пустыми (In-Memory режим).
3. Запустите `npm start`.

Если локальная сеть обрывает длинные запросы к Telegram, попробуйте `TELEGRAM_POLL_TIMEOUT_SECONDS=10`.

Для прототипа расписания My DU добавьте в настройки тестового бота `MYDU_SCHEDULE_TEST_ENABLED=true` и перезапустите процесс. В Chrome откройте `chrome://extensions`, включите режим разработчика и загрузите папку `extension/mydu-schedule` как распакованное расширение. В My DU откройте нужную неделю и нажмите «Собрать неделю». Расширение по умолчанию подставляет текущую неделю по времени Астаны. Для другой недели укажите любую её дату в настройке «Выбрать другую неделю». Расширение откроет дни, в которых указано время первой пары. Проверьте собранные даты и отправьте одну скопированную команду в личный чат с тестовым ботом. Если переключатель дней не распознан, расширение добавит в черновик пары, которые уже видны на странице.

Кнопка «📅 Расписание» в личном чате открывает обзор недели с кнопками дней, «Сегодня» и «Все пары». Команда `/week_schedule` показывает подробное расписание текущей импортированной недели или недели последнего импорта. Укажите `/week_schedule ГГГГ-ММ-ДД`, чтобы открыть неделю указанной даты. Команда `/schedule` показывает сегодняшний импорт или последний сохранённый день, `/schedule ГГГГ-ММ-ДД` открывает указанную дату, а `/del_schedule` очищает расписание в памяти бота. Бот держит до 14 импортированных дат на студента до перезапуска процесса. Повторный импорт заменяет пары в датах, включённых в команду.

## 5. CI/CD (GitHub Actions)

- `.github/workflows/ci.yml` — запускается на каждый `push` в `main` и PR:
  - `npm ci --ignore-scripts`, `npm audit --audit-level=moderate`
  - `npm run check` (синтаксис JS и проверка секретов), `npm test`
  - валидация `docker-compose.yml` и тестовая сборка Docker-образа (`docker build`).

