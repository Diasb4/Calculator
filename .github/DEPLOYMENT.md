# GradeMaster: CI и деплой бота на VPS (P2)

Состояние на 1 декабря 2026 года: подготовлены CI, ограниченный SSH-диспетчер,
деплой по SHA и откат по сохранённому Docker Image ID. Реальные настройки GitHub
и VPS не изменялись. Автодеплой выключен по умолчанию. Сайт продолжает выпускаться
через Vercel своим процессом.

Документ и скрипты P2 лежат в `.github/`: локальные `docs/` и `scripts/` остаются
исключёнными из Git, как выбрал владелец проекта.

Изменения безопасности от 2 декабря и условия их применения описаны в
[SECURITY-REVIEW.md](SECURITY-REVIEW.md). В частности, приватные HTTP-методы
требуют секреты во всех средах, cron/setup дополнительно требуют HMAC/nonce.
ACL, отдельные Redis credentials, server marker и перенос Redis в отдельную сеть
нужно применить отдельно: штатный deploy обновляет только бот. Найден исторический
Telegram token: до его отзыва и обработки находки job проверки истории намеренно
красный; успешный CI/готовность к production сейчас не заявляются.

## Что согласовать с владельцем VPS (P2.1)

| Решение | Предложение | Подтверждение владельца |
|---|---|---|
| Способ доставки | A: GitHub Actions → restricted SSH → локальная сборка | Не получено |
| Альтернатива | B: pull-агент/systemd timer на VPS с проверкой подписанных образов/релизов | Отдельная реализация после выбора |
| Ветка | `main`, только её текущий полный SHA после успешного CI | Не получено |
| Рабочий каталог | `/opt/grademaster`; root управляет checkout и `.git` | Не получено |
| Состояние и worktrees | `/var/lib/grademaster-deploy`, root-only | Не получено |
| Compose project | `grademaster`, совпадает с существующим стеком | Проверить на VPS |
| Первый запуск и испытание отката | В согласованное окно, сначала staging | Дата/ответственный не назначены |
| Дополнительное место | Текущий, предыдущий и собираемый образы + исходники релизов | Проверить `df` / `docker system df` |

Вариант B позволяет обойтись без входящего SSH-ключа GitHub. Он потребует отдельного
root-owned агента, доверенного ключа проверки подписи и политики выбора релизов.
В текущем изменении реализован вариант A; подпись и pull-агент не заявлены готовыми.

Порты для бота/Redis наружу не публикуются. SSH использует существующий порт VPS.
Если есть reverse proxy, владелец сохраняет его локальные настройки. `.env` остаётся
на VPS. Завершение polling ограничено существующим `stop_grace_period: 30s`.

## CI (P2.3)

`.github/workflows/ci.yml` работает на push в `main`, pull request и вручную:

1. Node.js 22, `npm ci --ignore-scripts`, `npm audit --audit-level=moderate`.
2. `npm run check`: синтаксис JS и проверка отслеживаемых файлов на дампы,
   runtime `.env`, приватные ключи и распознаваемые Telegram/GitHub токены. Вывод содержит пути, без значений секретов.
   Отдельный job `security-secrets` проверяет доступную историю Gitleaks без вывода значений.
   Внешние Actions обязаны использовать commit SHA, а runtime `.redis` и `.gmbak` запрещены в Git.
3. `bash -n` для shell-скриптов; `npm test`, E2E и `npm run test:security:redis`
   (ACL, разделение окружений, replay и реальное восстановление в свежие тома).
   Для новых событий поддержки также запускается `npm run test:financial:redis`
   на свежем изолированном Redis, включая Lua-дедупликацию, сбой/повтор и снимки.
4. `npm run test:deploy`: временные локальные Git-репозитории и имитация Docker,
   без сети и реальных ключей/баз данных.
5. Compose config с пустым `.env.example`.
6. `docker build --pull` и `.github/scripts/check-image.sh`: процесс без root, отсутствие
   приватных файлов в образе и HTTP `/health` в контейнере без внешней сети.
7. `npm run test:deploy:docker`: реальный Compose-цикл на одноразовом проекте
   с фикстурным HTTP-приложением и отдельным контейнером хранения тестового файла.
   Проверяются обновление, ручной откат, автооткат и сохранение контейнера/тома.
   Это не испытание реального Redis или Telegram; runtime-сеть фикстур отключена.

Actions закреплены полными SHA; permissions ограничены чтением. PR-проверка
не получает ключ VPS. В существующем тесте недельной выборки зафиксирована дата:
результат CI больше не зависит от текущей календарной недели.

## Ограниченный доступ на VPS (P2.2)

Эти шаги выполняет владелец сервера после проверки изменений. Здесь они не запускались.
Нужны Linux, Bash, Git, `flock` (util-linux), Docker Engine и Docker Compose v2.
Требования Compose не ниже используемого `env_file.required` (v2.24.0); команды
`--pull never`, `--no-build` и `--no-deps` должны поддерживаться установленной версией.

У `gm-deploy` нет членства в группе `docker`, root shell или права записи в приложение,
его `.git`, конфиг деплоя, установленные скрипты и их родительские каталоги. Доступ
к Docker выдаётся только через проверяющие аргументы root-owned скрипты и sudo.

Из проверенного checkout владелец устанавливает доверенные скрипты отдельно от кода,
который обновляется. Они не переустанавливаются автоматически из нового релиза:

```bash
sudo useradd --create-home --shell /bin/bash gm-deploy
sudo passwd --lock gm-deploy
sudo install -d -o root -g root -m 0755 /usr/local/lib/grademaster
sudo install -o root -g root -m 0755 .github/scripts/deploy-common.sh .github/scripts/deploy-vps.sh .github/scripts/rollback-vps.sh /usr/local/lib/grademaster/
sudo install -o root -g root -m 0755 .github/scripts/deploy-dispatch.sh /usr/local/bin/gm-deploy-dispatch
sudo install -d -o root -g root -m 0700 /var/lib/grademaster-deploy
sudo chown root:root /home/gm-deploy
sudo chmod 0755 /home/gm-deploy
sudo install -d -o root -g root -m 0755 /home/gm-deploy/.ssh
```

Владелец также обеспечивает root-only запись в `/opt/grademaster` и `.git`,
права `0600` для `.env`. Существующий checkout, его HEAD, Compose-файл и override
должны соответствовать реально работающему контейнеру до первого запуска CD.
При первой попытке обновления скрипт проверяет чистоту отслеживаемых файлов и
здоровье текущего контейнера, сохраняет его точный Image ID и снимок конфигурации.
Один лишь Git HEAD не доказывает, из какого исходного кода был собран старый контейнер;
это должен подтвердить владелец при вводе в эксплуатацию.

`/etc/grademaster-deploy.conf` (root:root, `0600`; shell-конфиг, только для владельца):

```bash
APP_DIR=/opt/grademaster
STATE_DIR=/var/lib/grademaster-deploy
PROJECT=grademaster
HEALTH_TIMEOUT=60
```

Путь приложения не передаётся из GitHub (`VPS_APP_DIR` не нужен): SSH-клиент не может
выбрать другой каталог. Приложение и `.git` не должны быть доступны на запись
пользователю `gm-deploy` или контейнеру. Все локальные bind mounts в
`docker-compose.override.yml` задаются абсолютными путями: код релиза собирается
и запускается из отдельного worktree. Другие override-файлы и `COMPOSE_FILE`
не подхватываются автоматически.

Через `sudo visudo -f /etc/sudoers.d/grademaster-deploy`:

```sudoers
Defaults:gm-deploy env_reset
Defaults:gm-deploy secure_path="/usr/sbin:/usr/bin:/sbin:/bin"
gm-deploy ALL=(root) NOPASSWD: /usr/local/lib/grademaster/deploy-vps.sh *, /usr/local/lib/grademaster/rollback-vps.sh
```

Не добавлять `SETENV`, shell-команды или произвольный `docker`. Скрипты повторно
проверяют число и формат аргументов. Sudo должен очищать окружение пользователя;
не сохранять `BASH_ENV`, `GIT_*`, `DOCKER_*`, `COMPOSE_*`, `APP_DIR` и `STATE_DIR`.
Проверить файл через `visudo -cf /etc/sudoers.d/grademaster-deploy`.

Отдельный Ed25519-ключ предназначен только для CD. В root-owned файле
`/home/gm-deploy/.ssh/authorized_keys` (`0644`) строка выглядит так:

```text
restrict,command="/usr/local/bin/gm-deploy-dispatch",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 <PUBLIC_KEY> grademaster-actions
```

Дополнительное ограничение аккаунта в sshd (владелец проверяет `sshd -t` перед reload):

```text
Match User gm-deploy
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    ForceCommand /usr/local/bin/gm-deploy-dispatch
    DisableForwarding yes
    PermitTTY no
    PermitUserRC no
```

Диспетчер понимает только `status`, `deploy <40-символьный SHA>` и
`rollback [40-символьный SHA]`; shell, загрузка файлов и дополнительные аргументы
не разрешены. Для приватного репозитория VPS потребуется собственный read-only
GitHub deploy key для `git fetch`; ключ SSH-входа из Actions для этого не используется.

## GitHub Environment и включение CD

Администратор репозитория создаёт **production-vps**. До включения необходимо
настроить required reviewers, запрет self-review/bypass по принятой политике и
ограничить deployment branches веткой `main`. Защитить `main` обязательным CI
и ревью изменений workflows/деплой-скриптов. Доступность environment protection
зависит от плана и видимости репозитория — проверить в настройках. Если required
reviewers недоступны, автоматическую доставку не включать; оставить запуск владельцем
VPS до отдельного согласования защиты. Сам YAML эти настройки не создаёт.
См. [GitHub: environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).

Environment secrets:

| Имя | Содержимое |
|---|---|
| `VPS_HOST` | DNS-имя или IPv4 сервера |
| `VPS_PORT` | SSH-порт; при пустом значении `22` |
| `VPS_USER` | `gm-deploy` |
| `VPS_SSH_KEY` | Отдельный закрытый SSH-ключ CD |
| `VPS_KNOWN_HOSTS` | Проверенная строка host key: `host ssh-ed25519 ...`; для нестандартного порта `[host]:port ssh-ed25519 ...` |

Host key и fingerprint передаются владельцем по доверенному каналу. В workflow
нет `ssh-keyscan` и отключения проверки сервера. Токен бота, ключ шифрования сессий
и пароль Redis в GitHub не переносятся.

Порядок включения:

1. Владелец подтверждает таблицу согласования, пути, права и исходное состояние VPS.
2. Устанавливает доверенные скрипты, sudo/SSH-конфиг; администратор настраивает environment.
3. После слияния изменений дождаться успешного **CI на push в main**.
4. В **Deploy bot → Run workflow**, ветка `main`, выбрать `status`: проверить доступ
   без перезапуска (до первого деплоя статус будет `uninitialized`).
5. Выполнить `deploy` вручную и staging drill отката из следующего раздела.
6. После успешного ввода в эксплуатацию задать **repository variable**
   `VPS_DEPLOY_ENABLED=true`. Без неё автоматические запуски пропускаются.

После успешного CI на `main` автоматический запуск ждёт approval environment.
Деплоится точный SHA проверенной сборки; устаревший SHA, уже вытесненный из вершины
`main`, отклоняется. Ручной `deploy` также требует успешного push-CI для этого SHA.
Старую здоровую версию возвращают отдельной операцией `rollback`.
У privileged workflow нет checkout, запуска кода PR и загрузки артефактов другого
workflow; фильтруются источник, ветка, событие push и результат CI. Это учитывает
особые риски [workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
и [рекомендации GitHub](https://docs.github.com/en/actions/reference/security/secure-use).

## Как работает обновление (P2.4)

Один `flock` на VPS и общая Actions concurrency запрещают параллельные обновления
и откаты. Новый запуск Actions не отменяет уже выполняющийся деплой.

Скрипт делает `git fetch` только `main`, готовит detached worktree по SHA и собирает
образ перед остановкой текущего бота. Хостовые `.env` и override сохраняются, основной
checkout не переключается. Для каждого релиза сохраняются Image ID, исходный
Compose и снимок локального override. В runtime manifest записан неизменяемый Image ID.

Дальше выполняется `docker compose up -d --no-deps --no-build --pull never --force-recreate bot`.
Меняется только `bot`, старый polling завершается перед запуском нового. Сервис Redis
и его том не пересоздаются. См. [Docker: compose up](https://docs.docker.com/reference/cli/docker/compose/up/).
Ожидание `healthy` ограничено 60 секундами; при ошибке Compose, healthcheck или
INT/TERM/HUP происходит попытка восстановления старого образа и его конфигурации.
Даже успешный автооткат оставляет workflow красным, чтобы сбой релиза был виден.

Файлы `current` и `previous` обновляются после успешной проверки; `pending` хранит
незавершённое переключение. При kill -9/перезагрузке новая доставка блокируется,
пока владелец не выполнит `rollback` и не проверит результат. Откат использует
сохранённый образ, без сети и повторной сборки.

## Откат и приёмка (P2.5)

Ручной запуск **Deploy bot**, `operation=rollback`, пустой `target_sha` возвращает
`previous` (при незавершённой операции — исходный SHA из `pending`). Полный SHA в
`target_sha` разрешён только для ранее успешно работавшего сохранённого релиза.
Локальные эквиваленты для владельца:

```bash
sudo /usr/local/lib/grademaster/deploy-vps.sh --status
sudo /usr/local/lib/grademaster/rollback-vps.sh
sudo /usr/local/lib/grademaster/rollback-vps.sh <FULL_PREVIOUSLY_HEALTHY_SHA>
```

Не запускать `docker compose down`, удаление томов, `system prune -a` и ручной
`compose up` из старого checkout: после ввода CD актуальная конфигурация находится
в worktree из `current`. Образы текущего и предыдущего релиза должны сохраняться.
Автоматическая очистка релизов здесь не добавлена. После отката проверить список
`current`/`previous` перед следующим обновлением; он меняется при успешных переключениях.

| Сценарий | Действие |
|---|---|
| Ошибка npm/Docker build | Рабочий контейнер ещё не остановлен; устранить причину и повторить |
| Падение нового процесса / unhealthy | Скрипт пытается восстановить старый Image ID; проверить красный workflow и `status` |
| `ROLLBACK FAILED` / `pending` | Остановить новые доставки, проверить состояние контейнера и наличие сохранённого образа; владелец выполняет `rollback` |
| Telegram `409 Conflict` | Найти второй polling/webhook-процесс, вернуть одну копию бота; при необходимости `rollback` |
| Несовместимость данных Redis | Откатить код; изменения схемы данных в этом CD не выполняются. Восстановление базы — отдельный согласованный регламент |
| Потерян сохранённый образ | Откат откажет до переключения; восстановление образа владельцем, без очистки данных Redis |

Docker `/health` проверяет HTTP-процесс и для production native Redis — доступ с
правильным server marker и PING. Он не подтверждает успешность polling,
доставки Telegram или всех операций Redis. Поэтому после обновления нужна проверка
`/stats`, одной команды калькулятора и отсутствия повторяющегося `409` в приватных
логах владельца. Не публиковать логи с пользовательскими данными.

В staging выполнить: A → успешное обновление B → ручной rollback A → повтор B →
образ с заведомо неуспешным healthcheck → автооткат B. Проверить, что ID контейнера
Redis и его данные не менялись; не публиковать значения сессий. Снять время восстановления:
цель — менее 2 минут после обнаружения сбоя, за счёт готового образа без сборки.
Это цель приёмки, а не измеренная гарантия для целевого VPS. Зафиксировать:

| Проверка | Фактический результат |
|---|---|
| Согласование владельца / дата / ответственный | Ожидается |
| Проверены пользователь, sudo, host key, approval environment | Ожидается |
| Первый живой deploy, SHA / Image ID | Ожидается |
| Ручной откат, время / SHA | Ожидается |
| Автооткат после failed health, время / SHA | Ожидается |
| Данные и контейнер Redis сохранены | Ожидается |
| Polling, `/stats`, калькулятор после отката | Ожидается |

Локальные команды проверки: `npm run check`, `npm test`,
`bash tests/deploy-vps.test.sh` (Linux/WSL),
`bash tests/deploy-vps.docker.test.sh` (Linux/WSL с Docker),
`docker build --pull -t grademaster-bot:p2-check .`,
`bash .github/scripts/check-image.sh grademaster-bot:p2-check`.
Деплой на VPS и отправка согласования владельцу в этой задаче не выполнялись.

## Результаты локальной проверки 1 декабря 2026 года

| Проверка | Результат |
|---|---|
| `npm test` | 146/146 |
| Сценарии с имитацией Docker | 13/13 |
| Реальный Docker drill на изолированной фикстуре | B → A → B → отказ C → автооткат B; контейнер хранения и тестовый файл сохранены |
| Синтаксис JS / shell и tracked-secret guard | Пройдены |
| Actions YAML / expressions | actionlint 1.7.12, без ошибок |
| Compose config с тестовым env | Пройден |
| Production Docker build / image check | Node 22.23.5, non-root, приватные файлы исключены, HTTP health пройден |

Реальный drill выявил и помог исправить права исходников worktree: Git создаёт код
с `umask 022`, чтобы он был читаем пользователем `node` в образе. Метаданные, снимки
override и указатели деплоя создаются отдельно с `umask 077`; `.env` остаётся на хосте.
