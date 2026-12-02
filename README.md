# 🎓 GradeMaster

[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-blue.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Web App](https://img.shields.io/badge/web-GradeMaster%20PWA-indigo.svg)](https://calculator-not-404.vercel.app)
[![Telegram Bot](https://img.shields.io/badge/telegram-%40aitugrademaster__bot-26A5E4?logo=telegram)](https://t.me/aitugrademaster_bot)

> **Free forever. Supported by community.**

**GradeMaster** — бесплатная академическая экосистема для студентов **Astana IT University (AITU)**: быстрый веб-калькулятор (PWA) и Telegram-бот [@aitugrademaster_bot](https://t.me/aitugrademaster_bot) с контролем дедлайнов Moodle LMS и AITU Learn.

<!-- Сюда можно добавить баннер с Грейди и актуальные скриншоты интерфейса -->

🌐 **Сайт:** https://calculator-not-404.vercel.app
🤖 **Telegram-бот:** https://t.me/aitugrademaster_bot
☕ **Поддержать проект:** https://calculator-not-404.vercel.app/support

---

## 🧰 8 инструментов GradeMaster

| # | Инструмент | Что делает | Сайт | Бот |
| - | --- | --- | :---: | :---: |
| 1 | **Итоговая оценка** | Формула AITU `30 / 30 / 40`, прогноз файнала на проход и стипендию, 3 режима, URL-шаринг | ✅ | `/calc` |
| 2 | **Трекер стипендии** | Мультипредметный расчёт шансов на обычную (`70+`) и повышенную (`90+`) стипендию | ✅ | `/tracker` |
| 3 | **GPA триместра** | Средневзвешенный GPA по кредитам (ввод процентов `0–100` и букв `A`–`F`, `FX`) | ✅ | `/gpa` |
| 4 | **Кумулятивный GPA** | Общий GPA за несколько триместров с учётом разных кредитов | ✅ | `/cgpa` |
| 5 | **Целевой GPA** *(Beta)* | Обратный расчёт: какой средний GPA нужен за оставшиеся кредиты + таблица прогнозов | ✅ | — |
| 6 | **Посещаемость** | Расчёт лимита пропусков `30%` за 10-недельный триместр и индикатор риска | ✅ | `/att` |
| 7 | **Конвертер оценок** | Мгновенный перевод `% ↔ буква ↔ ECTS ↔ 4.00 GPA` | ✅ | `/convert` |
| 8 | **Предметные шаблоны** | Расчёт итогового балла по произвольным весам (лабы, квизы, экзамены) | ✅ | `/templates` |

Плюс в Telegram-боте работают **напоминания о дедлайнах Moodle LMS** (`/lms`), **квизах AITU Learn** (`/quizzes`) и экстренные алерты за 1 час до закрытия сдачи.

---

## ⚡ Быстрый старт

Требуется **Node.js 22+**. Сборка фронтенда не нужна — чистый HTML5, CSS3 и Vanilla JS.

```bash
git clone https://github.com/Diasb4/Calculator.git
cd Calculator
npm ci
cp .env.example .env
npm start
```

Сайт и API откроются на `http://localhost:3000`. Проверка качества и автотесты:

```bash
npm run check   # синтаксис JS и проверка секретов
npm test        # Все автотесты Node.js (node:test + LinkeDOM)
```

---

## 📚 Документация

Вся подробная документация разнесена по темам в папке `docs/`:

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — архитектура сайта (Vercel), бота (VPS Docker), Redis и релея аналитики
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — развёртывание Docker, Vercel, Redis, переменных окружения и CI/CD
- [docs/ACADEMIC_RULES.md](docs/ACADEMIC_RULES.md) — академические формулы, пороги и шкала оценивания AITU
- [docs/BOT_COMMANDS.md](docs/BOT_COMMANDS.md) — команды Telegram-бота, NLP-ввод и интеграции LMS / Learn
- [docs/TESTING.md](docs/TESTING.md) — тестирование, проверки безопасности и контроль качества
- [docs/PRIVACY.md](docs/PRIVACY.md) — приватность, шифрование сессий и анонимная телеметрия
- [docs/LOCALIZATION.md](docs/LOCALIZATION.md) — переводы интерфейса (`RU` / `KK` / `EN`)
- [docs/analytics-relay.md](docs/analytics-relay.md) — контракт релея аналитики Vercel → VPS
- [docs/roadmap.md](docs/roadmap.md) — дорожная карта развития (Comeback Roadmap)

---

## 🤝 Участие и поддержка

- Нашли баг или хотите помочь кодом — читайте [CONTRIBUTING.md](CONTRIBUTING.md) или пишите в Telegram [@Qrudos](https://t.me/Qrudos).
- Сообщить об уязвимости — [SECURITY.md](SECURITY.md).
- История обновлений — [CHANGELOG.md](CHANGELOG.md).
- Лицензия — [MIT](LICENSE).

**Free forever. Supported by community.** ❤️
