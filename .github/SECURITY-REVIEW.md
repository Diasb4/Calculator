# GradeMaster: проверка безопасности, 2 декабря 2026

Проверены локальный код, доступная история Git, зависимости, CI и одноразовые
контейнеры Redis. Изменения на Vercel/VPS не выпускались. Владелец подтвердил,
что локальных копий production-логов и конфигурации нет: их содержимое и фактическое
состояние production не проверены. Тесты не отправляли настоящие сообщения
Telegram, запросы учебным порталам или платежи.

## Требует действий владельца

| Приоритет | Находка | Что сделать |
| --- | --- | --- |
| Критический | В публичной истории Git один токен Telegram встречается в двух файлах коммита `059646939b23d220d891f7af8c06ea61cd39f338`: `api/bot/config.js:6`, `api/bot/index.js:5`. Действительность токена не проверялась. | Считать скомпрометированным, отозвать через BotFather, заменить в действующих окружениях и проверить бота. Затем отдельно согласовать очистку истории/refs и копий. Удаление строки из текущего файла не отзывает токен. |
| Высокий | Игнорируемый Git файл `backup_kv.json`: 935 записей, включая 288 значений сессий без префикса шифрования `enc:v1:`. | Создать отдельный backup key и его защищённую копию вне компьютера, зашифровать дамп, проверить расшифровку. Ограничить доступ к исходнику и его копиям. Исходный файл в этой работе не изменялся и не удалялся. |
| Высокий | Новые ACL и идентификатор окружения ещё не применены на VPS. | Подготовить Redis по разделу ниже, сохранив volume. Штатный CD обновляет только `bot`. Без подготовки новая версия откажется работать с native Redis. |

Значения секретов в отчёт не включены. Проверка истории CI сейчас **должна
завершаться ошибкой** на найденном токене. Настоящая находка не добавлена в
исключения. `.gitleaksignore` содержит три проверенных ложных срабатывания на
ключах локализации и тестовом значении. После ротации очистку истории или узкое
исключение для отозванного токена нужно решать отдельно, с подтверждением отзыва.

## Восемь направлений проверки

| Направление | Реализовано и проверено | Граница проверки |
| --- | --- | --- |
| SSRF | Календарь: HTTPS, allowlist хостов, точный `/calendar/export_execute.php`, запрет credentials/нестандартного порта/fragment. Socket lookup проверяет все DNS-ответы IPv4/IPv6 и передаёт проверенный адрес прямо соединению; mixed public/private ответ отклоняется. Redirect запрещён, тело ограничено 2 MiB после распаковки, есть timeout. Тест подтверждает отказ до TCP-подключения к loopback. | Остальные интеграции используют фиксированные серверные URL. Egress firewall на VPS не проверен. `LMS_ALLOWED_HOST` — доверенная настройка оператора. |
| IDOR | Личные callback сверяют отправителя с chat ID до чтения данных. Персональные сессии, оценки и отметки недоступны в группах; слой хранения отказывает для отрицательных chat ID. Проверены поддельный callback к чужому чату и сохранность чужих данных. | Старые секреты в сообщениях групп и уже сделанных копиях нужно отзывать на стороне портала. |
| Секреты/логи | Gitleaks 8.30.1: все доступные refs/reflog и 16 недостижимых коммитов; отдельно рабочая папка, включая игнорируемый дамп. Вывод только метаданных. Убрано логирование сырых ошибок и тел ответов Upstash; исключения выводятся как ограниченные коды. CI запрещает tracked env/дампы/ключи/`.redis`/`.gmbak`. | Найдены две проблемы выше. Удалённые refs, чужие клоны, provider logs, GitHub/Vercel secrets и VPS env недоступны. |
| Redis | Раздельные application/backup/restore/maintenance ACL с независимыми паролями, ключи `gm:*`, default разрешён только PING. Приложение не может ACL/CONFIG/FLUSH/SCAN и не может менять `__gm_environment`. Native Redis проверяет stage в env и серверный marker до команд. Production и dev имеют отдельные Compose-проекты, тома и credentials; dev порт только loopback. | Применение на VPS ожидается. Для Upstash REST server-side marker пока не проверяется: production/preview/dev должны иметь отдельные базы и токены; фактическая изоляция не подтверждена. |
| Replay | Telegram update_id резервируется атомарным Lua перед действиями, с hash payload и namespace токена, TTL 7 дней; общий механизм для webhook/polling. Административные cron/setup HTTP дополнительно требуют HMAC, timestamp и одноразовый nonce в Redis. Проверены повторы рассылки, изменённый payload, подпись метода/URL/body и отказ без storage. | At-most-once в пределах TTL: сбой после резервирования может оставить действие невыполненным или частично выполненным; нужна ручная сверка. Это не транзакция с Telegram и не глобальная очередь. |
| Supply chain | `npm ci --ignore-scripts`, lockfile/integrity, npm audit; Python QA lock с SHA256 и pip-audit; внешние Actions на commit SHA; Node/Redis образы на digest. Dependabot и CI запрет mutable Actions. | Известные advisories не покрывают новые уязвимости. ОС VPS и все системные пакеты образа этим аудитом не покрыты. |
| Disaster Recovery | AES-256-GCM всего файла с независимым ключом; неверный ключ/изменение ciphertext не создают plaintext output. Реальный drill удаляет только тестовый source volume и восстанавливает все 5 типов Redis, шифрование сессий, TTL и replay receipts. Отдельно проверены AOF restart и physical RDB restore в свежий том. Исправлены RESP3 zset/hash и оживление истёкших TTL. | Только синтетические данные. Расписание production backup, offsite-хранение, оповещения и восстановление реальной копии не подтверждены. SCAN export не является транзакционным снимком при параллельной записи. |
| Security regression | `tests/security-deep.test.cjs`, существующие security/HTTP тесты, CI guard, E2E и настоящий Redis drill запускаются в CI. Отдельные jobs для истории секретов и Python lock. | Branch protection/required checks в GitHub владелец должен проверить отдельно. |

## Подготовка Redis перед выпуском

Сначала отозвать найденный токен, сохранить проверенную резервную копию и ключ
`SESSION_ENC_KEY`, выбрать окно обслуживания. Проверить Compose project и привязку
к существующему тому; другой project создаст другую базу. Не удалять volume.

Из проверенного checkout на VPS с Node.js 22+:

```bash
node .github/scripts/provision-redis.js production .redis/production
```

Команда откажется перезаписывать существующий каталог. Создаст четыре отдельных
файла `application.env`, `backup.env`, `restore.env`, `maintenance.env` (0600),
каталог 0700 и `users.acl` с хешами паролей. Сохранить только application
`REDIS_URL` и `REDIS_ACL_FILE` в приватном `.env` бота; остальные роли приложению
не передавать. Compose задаёт `KV_ENVIRONMENT=production`. Каталог ACL доступен
только владельцу/оператору Docker.

В согласованное окно, после подготовки `.env`:

```bash
docker compose build bot
docker compose up -d redis
docker compose --env-file .redis/production/maintenance.env run --rm --no-deps --volume "$PWD/.github/scripts:/app/.github/scripts:ro" bot node .github/scripts/initialize-redis.js
```

Последняя команда использует maintenance-роль и создаёт только marker, если он
отсутствует; чужой stage не перезаписывает. Bot/polling при этом не запускается.
Затем выполнить контролируемый выпуск по [DEPLOYMENT.md](DEPLOYMENT.md), проверить
native Redis `/health`, polling и команду калькулятора. Откат одного образа бота
не откатывает ACL/сетевые изменения.

Для разработки создать **другие** credentials:

```bash
node .github/scripts/provision-redis.js development .redis/development
docker compose --env-file .redis/development/application.env -f .github/redis-development.yml up -d
node --env-file=.redis/development/maintenance.env .github/scripts/initialize-redis.js
```

Development URL указывает на `127.0.0.1:6381`. Не копировать production `.env` в
разработку. На Vercel отдельно настроить Production/Preview без наследования
production Upstash token в preview.

## Подпись административных запросов

Дополнительно к `CRON_SECRET` или `TELEGRAM_SECRET_TOKEN` нужен независимый
`ADMIN_SIGNING_KEY` длиной от 32 символов. Подписывающий клиент может использовать
`signAdminRequest(req, key)` из `api/_lib/replay.js`. Сам ключ не передаётся.

Каноническая строка — 5 строк без завершающего переноса:

1. HTTP method, например `POST`.
2. Path + query, например `/api/cron?force=1`.
3. Unix timestamp в секундах.
4. Новый случайный base64url nonce длиной 22–80 символов.
5. SHA256 hex от `JSON.stringify(body ?? {})`; для GET — от `{}`.

HMAC-SHA256 hex: `x-gm-signature: v1=<hex>`; остальные заголовки:
`x-gm-timestamp`, `x-gm-nonce`. Срок: не старше 300 секунд и максимум 30 секунд
в будущем. Nonce хранится 600 секунд; повтор — 409, недоступный storage — 503 без
действий. Существующий Bearer/webhook secret тоже обязателен. Не сохранять готовые
подписанные заголовки в публичных журналах.

Обычный планировщик только с Bearer после обновления работать не будет: нужен
клиент, вычисляющий новую подпись на каждый запрос. Встроенный VPS cron вызывает
функцию внутри процесса и подписи не требует. Авторизованные чтения stats/quizzes
остаются без nonce.

## Шифрование и проверка backup

`BACKUP_ENC_KEY` — независимые 32 случайных байта в canonical base64. Хранить в
приватном env-файле оператора и защищённой recovery-копии вне компьютера. Не
передавать обычному боту. Для восстановления сессий нужен также исходный
`SESSION_ENC_KEY`; backup key его не заменяет.

С подготовленным приватным env-файлом, без вывода ключа:

```bash
node --env-file=/secure/backup.env .github/scripts/backup-crypto.js encrypt backup_kv.json /secure/backups/grademaster.gmbak
node --env-file=/secure/backup.env .github/scripts/backup-crypto.js decrypt /secure/backups/grademaster.gmbak /secure/restore-check/backup.json
```

Output должен быть новым файлом. Plaintext после проверки остаётся чувствительным:
выделить защищённый каталог и убрать проверочную копию по принятому регламенту.
`shred` не гарантирует удаление с SSD, snapshots или синхронизируемых папок.

`export_kv.js` пока пишет JSON: запускать ролью backup в защищённый каталог, затем
шифровать весь файл. `import_kv.js` запускать ролью restore на **свежем изолированном
целевом экземпляре**, с правильными stage/marker. Импорт не очищает старую базу;
поверх рабочей базы могут остаться старые ключи, отсутствующие в дампе. Положительные
TTL уменьшаются на возраст дампа; TTL 0 и истёкшие записи пропускаются. Для записей
с TTL требуется `dumpedAt`. После импорта сравнивать значения/типы/TTL, подписки,
агрегаты, snapshot и шифрование сессий. Marker окружения не входит в дамп `gm:*`.

Повторяемый локальный drill: `npm run test:security:redis`. Он создаёт только
`gm-security-<random>` контейнеры/тома на loopback и убирает собственные ресурсы.
Реальную `.env` и `backup_kv.json` не читает. Логический JSON и физический RDB
шифруются и восстанавливаются на синтетических данных. Около 6 секунд локального
drill — **не RTO production**. Для production назначить периодичность, offsite
retention, контроль возраста копии и регулярный drill. AOF/RDB на том же диске
не защищают от потери VPS; RPO зависит от offsite backup.

## Результаты локальной проверки

| Проверка | Результат |
| --- | --- |
| Основной набор Node | 186/186 |
| E2E с локальными заглушками | 114/114 |
| Новые security regression cases | 12/12, входят в основной набор |
| Настоящий Redis | ACL, отказ чужому stage/credentials, concurrent financial Lua, logical restore после потери volume, aged TTL, receipts после logical/physical restore, cross-worker dedup, AOF restart и RDB restore — пройдены |
| Deployment | 13/13 сценариев; отдельный настоящий Docker drill B → A → B → отказ C → автооткат B, storage sentinel сохранён |
| Зависимости | npm audit: 0 известных уязвимостей; pip-audit: 30 закреплённых Python dependencies, 0 известных уязвимостей |
| CI/config | JS и tracked-secret guard, shell syntax, actionlint, production Compose config — пройдены |
| Docker image | Node 22.23.5, non-root, приватные файлы исключены, HTTP health/CSP/fail-closed API — пройдены |
| Браузер | 18 сочетаний языка/темы/ширины, суммы, telemetry, active/disabled/error/offline — пройдены; внешние запросы заблокированы |
| Gitleaks | История: 2 места одного настоящего токена — проверка завершилась ошибкой. Рабочая папка: чувствительный backup и 2 синтетических тестовых значения |

## Остальные ограничения

Origin можно подделать HTTP-клиентом. Rate limits в памяти сбрасываются при
рестарте и не являются распределённой DDoS-защитой. Нужны правила на входе,
лимиты расходов и мониторинг. CSP доверяет собственному JS и Google Analytics
и разрешает inline CSS. 2FA, контроль аккаунтов, обновления ОС и расследование
старых утечек остаются за владельцем инфраструктуры. Гарантии уровня
государственного ведомства или формальная сертификация здесь не заявляются.

## Первичные источники

- [OWASP: SSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).
- Сверка специальных диапазонов: [IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry/), [IANA IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry/). Сетевой фильтр консервативно исключает весь IPv6 IETF protocol block.
- [Redis: ACL](https://redis.io/docs/latest/management/security/acl/).
- [Telegram Bot API: Update](https://core.telegram.org/bots/api#update).
- [Undici: Agent](https://github.com/nodejs/undici/blob/main/docs/docs/api/Agent.md).
- [Gitleaks](https://github.com/gitleaks/gitleaks), [pip-audit](https://github.com/pypa/pip-audit).
- [OWASP: CSP](https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html), [Node HTTP timeouts](https://nodejs.org/docs/latest-v22.x/api/http.html).
