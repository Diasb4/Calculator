# Руководство по локализации (RU / KK / EN)

Интерфейс веб-приложения GradeMaster полностью переведён на три языка:
- **Русский (`ru`)** — язык по умолчанию;
- **Қазақша (`kk`)**;
- **English (`en`)**.

## Как устроен механизм переводов

1. **Словари:** все строки хранятся в объекте `translations` в [`js/language.js`](../js/language.js) (секции `ru`, `kk`, `en`).
2. **Контроллер:** [`js/localization.js`](../js/localization.js) применяет переводы к DOM-элементам с атрибутом `data-translate`, сохраняет выбранный язык в `localStorage` и обновляет `document.documentElement.lang` и `document.title` (`updatePageTitle()`).
3. **Событие смены языка:** при переключении диспатчится `window.dispatchEvent(new Event('languageChanged'))` — динамические экраны (таблицы результатов, `TargetGPA`, `GradeConverter`, `Support`) подписываются на него и перерисовываются без перезагрузки страницы.

## Как добавить новый перевод

1. Добавьте одинаковый ключ во все 3 секции (`ru`, `kk`, `en`) в `js/language.js`.
   - Если используются плейсхолдеры (например, `{target}`, `{required}`, `{amount}`), набор плейсхолдеров должен **полностью совпадать** во всех трёх языках (проверяется автотестом `translation placeholders match across all languages`).
2. В HTML укажите `data-translate="your_key"`:
   - Для `placeholder` добавьте `data-translate-type="placeholder"`.
   - Для `aria-label` добавьте `data-translate-type="aria-label"`.
3. В JS используйте:
   - `getTranslation('your_key', { param: value })` — для обычного текста (`textContent`, `placeholder`);
   - `translationHTML('your_key', { param: value })` — для вставки в `innerHTML` (автоматически экранирует HTML и параметры).
4. Если добавляете новую HTML-страницу, зарегистрируйте её имя файла и ключ заголовка в `updatePageTitle()` внутри `js/localization.js`.

## Проверка

```bash
npm test
```

Тесты автоматически проверяют инициализацию каждой страницы на `ru` / `kk` / `en`, наличие всех ключей `data-translate` и совпадение плейсхолдеров.

