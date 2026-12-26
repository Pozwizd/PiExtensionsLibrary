# Agent Page + Network & Control Extension (Chrome MV3)

Chrome MV3 extension для управляемого доступа pi-агента к вкладкам, окнам, сети и DOM браузера. Каждый browser profile получает устойчивый `browserId` и может одновременно подключаться к общему локальному loopback router (Bridge Protocol v5).

## Возможности

### On-demand page inspection (`read-only`+)

- accessibility-style outline видимого DOM и open Shadow DOM с `@eN`-ссылками на интерактивные элементы (кнопки, ссылки, поля ввода, `select`, `summary`, `[role="treeitem"]`);
- устойчивый browser identity и редактируемый label профиля;
- список читаемых вкладок и чтение выбранной вкладки по `tabId`;
- короткоживущие текстовые snapshots с ownership и отдельной quota для каждого pi client;
- headings, text, links, controls, tables, tree items и ARIA landmarks;
- inventory изображений и получение выбранного PNG/JPEG/WebP/GIF с SSRF-проверкой;
- PNG screenshot видимой области активной вкладки (с диагностикой `SCREENSHOT_READBACK_FAILED` / `SCREENSHOT_CAPTURE_FAILED`);
- sanitization чувствительных URL parameters;
- лимиты по DOM nodes, времени, строкам и размеру.

### Explicit network inspection (`read-only`+)

После отдельного запуска capture через popup или `manage_browser_network`:

- Chrome DevTools Protocol `Network` events выбранной или активной вкладки;
- HTTP method, URL, request/response headers;
- request body и текстовый response body;
- associated request cookies и blocked response cookies;
- status, MIME, charset, protocol, endpoint, timing, cache, service worker и TLS metadata;
- Server-Sent Events, WebSocket handshake и frames, initiator stack;
- автоматическое определение JSON/GraphQL/form/multipart/XML/text/SSE/binary формата.

Capture хранится только в памяти. По умолчанию сохраняется до 500 exchanges и до 512 KiB на request/response body. Запись автоматически прекращается через 10 минут, при закрытии вкладки или смене origin. Capture закрепляется за `clientId` запустившей pi-сессии, поэтому параллельная сессия не может прочитать или остановить чужую запись.

### Tab, Window & DOM Control (`tab-control` / `full-control`)

- Tier 1 (`tab-control`): открытие/закрытие/навигация/перезагрузка/активация вкладок и окон, визуальная группировка `Pi · <id>`, multi-session `tab-leases` (`409 TAB_LOCKED_BY_OTHER_SESSION`), защита чужих и закреплённых вкладок (`TAB_CLOSE_PROTECTED`), опциональная стабилизация `settleMs`;
- Tier 2 (`full-control`): `INTERACT_PAGE` (`click`, `fill`, `select`, `press_key`, `scroll` с автопоиском скроллируемого SPA-контейнера и `wait`) по `@eN`-ссылкам или CSS-селекторам, с блокировкой паролей и секретных полей по умолчанию (`SENSITIVE_FIELD_BLOCKED`).

## Установка

1. Выполните `/browser setup` в Pi — команда автоматически запустит bridge, создаст pairing-токен и синхронизирует файлы расширения в постоянный каталог `~/.pi/agent/chrome-network-inspector/extension`.
2. Откройте `chrome://extensions`.
3. Включите **Developer mode**.
4. Нажмите **Load unpacked** и выберите `~/.pi/agent/chrome-network-inspector/extension` (или эту папку при ручной разработке).
5. Откройте popup расширения, задайте профилю понятное имя, вставьте **Pairing Token** (из вывода `/browser setup` или `~/.pi/agent/chrome-network-inspector/bridge-token`) и выберите режим доступа (`read-only`, `tab-control` или `full-control`).
6. Повторите установку и pairing в остальных профилях Chrome/Edge/Chromium, которые должны появляться в `/browser`.

Permission `debugger` необходим только для явно запущенной сетевой записи. Chrome показывает debugging banner до остановки записи. Permission `tabGroups` используется для группировки вкладок агента (`Pi · <id>`).

## Popup

- 4 режима доступа агента: **Выкл (`off`)**, **Чтение (`read-only`)**, **Управление вкладками (`tab-control`)** и **Полный (`full-control`)**;
- настройка политики доменов **Protected Origins / Allowlist**;
- одноразовый pairing token для защищённого bridge и состояние соединения;
- имя и короткий идентификатор browser profile (`browserId`);
- проверка чтения текущей вкладки;
- ручной локальный start/stop network capture и число записанных запросов.

Capture, запущенный из popup, принадлежит локальному UI. Для последующего анализа из pi запускайте capture инструментом `manage_browser_network`, чтобы ownership закрепился за нужной pi-сессией. Переключение в режим `off` автоматически останавливает network capture.

## Bridge protocol (Protocol v5)

Protocol v5 передаёт в `AUTH` → `HELLO` → `STATE` объект `browser` с `browserId`, `label`, `product`, `context`, `accessMode`, `capabilities` (включая `dom-interaction-v1`) и `originPolicySummary`. Bridge хранит несколько таких подключений одновременно и маршрутизирует команды только в выбранный профиль. Запросы могут содержать `tabId`, чтобы работать с закреплённой фоновой вкладкой.

Page & inspection operations:

- `GET_TABS`, `GET_TAB_TEXT` (с `@eN`-ссылками), `GET_ACTIVE_TAB_IMAGES`, `GET_ACTIVE_TAB_IMAGE`, `CAPTURE_ACTIVE_TAB` (`SCREENSHOT_READBACK_FAILED` / `SCREENSHOT_CAPTURE_FAILED`)

Network operations:

- `START_NETWORK_CAPTURE`, `GET_NETWORK_CAPTURE_STATUS`, `GET_NETWORK_REQUESTS`, `GET_NETWORK_EXCHANGE`, `STOP_NETWORK_CAPTURE`

Control & DOM operations (`tab-control` / `full-control`):

- `OPEN_TAB`, `NAVIGATE_TAB`, `RELOAD_TAB`, `GO_BACK_FORWARD`, `ACTIVATE_TAB`, `UPDATE_TAB`, `CLOSE_TAB`, `LOCK_TAB`, `UNLOCK_TAB`, `RELEASE_SESSION`
- `LIST_WINDOWS`, `OPEN_WINDOW`, `FOCUS_WINDOW`, `CLOSE_WINDOW`
- `INTERACT_PAGE`

## Безопасность

- По умолчанию после включения или миграции выбран режим `read-only`; `tab-control` и `full-control` включаются пользователем явно для каждого профиля.
- Сырой `eval`/произвольный CDP-вызов для LLM-агента не открывается; `full-control` ограничен структурированными действиями `INTERACT_PAGE` и блокирует поля паролей/секретов по умолчанию.
- Навигация ограничена `http://` и `https://` (`chrome://`, `file://`, `javascript:`, `data:` запрещены); загрузка изображений защищена SSRF-проверкой, в том числе после 30x-редиректов.
- Без sensitive-режима cookie values, authentication headers, secret-like URL/body fields и `Set-Cookie` скрываются; неподдерживаемые body fail closed и возвращают `bodyOmittedReason`.
- Binary response bodies не извлекаются.
- Bridge доступен только через loopback, проверяет pairing token, extension origin, protocol version и browser identity.
- Capture ownership, snapshots и tab leases привязаны к `clientId` конкретной pi-сессии.

## Известные ограничения

- DevTools и extension debugger могут конфликтовать за одну вкладку.
- Restricted pages (`chrome://`, `chrome-extension://` и т. п.) недоступны.
- In-memory capture теряется при перезапуске service worker/extension.
- Для запуска нужен Chrome 116+.
