# Chrome Active Tab Inspector

Локальный инструмент Pi для чтения страниц, проверки сети и управления вкладками и окнами Chrome через Bridge Protocol v5. Он объединяет три модульных слоя, работающих как единая цепочка:

```text
pi session (TUI / pi-stage) → authenticated HTTP + clientId → auto-started browser router (v5) → browserId-routed WebSocket → selected browser profile → selected / managed tab
```

[К README](../README.md) · [Loopback Bridge](bridge/README.md) · [Расширение Chrome](extension/README.md) · [Диагностика](../docs/setup.md#что-делать-при-ошибке)

## Модульная архитектура

| Слой | Расположение | Назначение |
|---|---|---|
| Pi adapter | `index.ts`, `adapter/` | Тонкая точка входа `index.ts` делегирует работу `adapter/` (`bridge-process.ts`, `bridge-client.ts`, `session-context.ts`, `formatters.ts`, `types.ts`, `tools/`): автозапуск bridge, bearer-аутентификация, структурированные ошибки (`BridgeError`), `/browser` picker, освобождение leases при `session_shutdown` и регистрация всех инструментов pi. |
| Loopback bridge | `bridge/` | Модульный HTTP/WebSocket browser router (`server.mjs`, `app.mjs`, `auth.mjs`, `browser-registry.mjs`, `ws-gateway.mjs`, `http-router.mjs`, `routes/{status,inspection,network,control}.mjs`) для всех локальных pi-сессий. Маршрутизирует запросы по `browserId` и проверяет `clientId` и Protocol v5. |
| Chrome MV3 extension | `extension/` | Модульное расширение с общим zero-dependency ESM-контрактом `protocol/` (`constants.js`, `errors.js`, `redaction.js`, `types.d.ts`), слоями `core/`, `transport/`, `inspection/`, `injected/`, `control/`, `network/` и UI в `popup.html` / `popup.js`. |

### Структура `chrome-network-inspector/`

```text
chrome-network-inspector/
├── index.ts                  # тонкая точка входа pi extension
├── adapter/                  # bridge-process, bridge-client, session-context, formatters, types, tools/*
├── bridge/                   # loopback HTTP/WS bridge + routes/{status,inspection,network,control}.mjs
├── extension/
│   ├── protocol/             # общие ESM-константы, error codes, redaction, types.d.ts (v5)
│   ├── core/                 # settings-store, permissions-guard, tab-lock-manager, badge-status, command-dispatcher
│   ├── transport/            # bridge-client.js (WebSocket transport client: AUTH, heartbeat, reconnect)
│   ├── inspection/           # tab-resolver, snapshot-store, text-extractor, image-extractor, screenshot
│   ├── injected/             # outline-extractor.js, image-inventory.js и dom-interactor.js
│   ├── control/              # tab-controller.js (включая tabGroups Pi · <id>), window-controller.js, page-controller.js, wait-for-load.js
│   ├── network/              # capture-manager (per-tab Map<tabId, CaptureSession>), cdp-event-handler, exchange-serializer, record-store
│   ├── popup.html            # popup UI (accessMode, origin policy, locks, audit log)
│   └── popup.js              # логика popup UI
└── test/                     # unit-тесты pi adapter
```

## Возможности

### Страница и чтение вкладок

- accessibility-style представление видимого DOM и открытых Shadow DOM;
- одновременное подключение нескольких Chrome/Edge/Chromium-профилей;
- независимый выбор браузера и вкладки для каждой pi-сессии через `/browser` (работает в Pi TUI и `pi-stage` Web UI);
- список читаемых вкладок (`list_browser_tabs`) с фильтрами `windowId`, `query`, `onlyOwned` и статусом блокировок (`[owned]` / `[locked by ...]`);
- чтение текста (включая `@eN`-ссылки для интерактивных элементов, вложенные подписи `[role="treeitem"]` и последовательную дедупликацию без потери карточек), изображений и скриншота по явному `tabId` (опциональный `tabId` поддержан в `get_active_tab_images`, `get_active_tab_image`, `capture_active_tab`, а также в `get_browser_tab_text`);
- стабильная пагинация через `snapshotId` с TTL две минуты;
- текст, заголовки, ссылки, controls, таблицы, tree items, ARIA landmarks и доступные iframe;
- очистка чувствительных query parameters и ограничение размера вывода.

### Управление браузером и вкладками (Tier 1)

Доступно когда пользователь явно переключил профиль в режим **`tab-control`** (или **`full-control`**) в popup расширения (навигационные действия поддерживают `settleMs` `0..10000` для стабилизации SPA):

- **`manage_browser_tab`**:
  - `open`: открыть новую вкладку по `http:`/`https:` URL (опционально `windowId`, `active`, `pinned`, `waitForLoad`, `timeoutMs`, `group`);
  - `navigate`: перейти на URL в указанной вкладке (`tabId` + `url`);
  - `reload`, `back`, `forward`: перезагрузка (с `bypassCache`) и навигация по истории;
  - `activate`: активировать вкладку и при необходимости сфокусировать окно (`focusWindow`);
  - `update`: изменить `pinned` или `muted`;
  - `close`: закрыть вкладку (с защитой `TAB_CLOSE_PROTECTED` и диалогом подтверждения для пользовательских/закреплённых вкладок);
  - `lock`, `unlock`, `release`: явное управление lease-блокировкой вкладки или освобождение всех leases текущей сессии.
- **`manage_browser_window`**:
  - `list`: список окон браузера (с опцией `populate`);
  - `open`: открыть окно (`normal` или `popup`, URL/список URL, `focused`, `state`, `incognito`);
  - `focus`: сфокусировать окно;
  - `close`: закрыть окно (с защитой `TAB_CLOSE_PROTECTED` и диалогом подтверждения).
- **Группировка вкладок Chrome (`tabGroups`)**: вкладки, созданные агентом, автоматически группируются в визуальную группу `Pi · <id>` (если Chrome `tabGroups` доступен и не отключён параметром `group: false`).

### Сеть

Сетевая запись включается только явно и поддерживает опциональный `tabId` во всех пяти сетевых инструментах:

- HTTP method, URL, request/response headers и текстовые bodies;
- cookie metadata и причины блокировки cookies;
- JSON, GraphQL, form-urlencoded, multipart, XML, text и другие форматы;
- Server-Sent Events;
- WebSocket handshake и sent/received frames;
- initiator stack, timing, cache, Service Worker и security metadata.

По умолчанию значения cookies, `Authorization`, `Set-Cookie` и распознанные секреты скрываются. Неподдерживаемые или неразбираемые body в безопасном режиме не возвращаются (`bodyOmittedReason`). Sensitive-режим должен запрашиваться явно.

Capture ведётся **независимо по каждой вкладке** (`Map<tabId, CaptureSession>`): несколько pi-сессий могут параллельно и изолированно записывать сетевой трафик разных вкладок, тогда как одновременная запись одной и той же вкладки двумя сессиями запрещена (`NETWORK_CAPTURE_OWNED`). Каждая запись автоматически останавливается через 10 минут, при закрытии вкладки или переходе на другой origin. TTL можно задать при запуске в диапазоне от одной минуты до одного часа. Активная запись вкладки и её сохранённые exchanges принадлежат запустившей её pi-сессии: другая сессия не может прочитать, заменить или остановить их.

## Модель безопасности и изоляции (Protocol v5)

### Режимы доступа (`accessMode`)

Режим выбирается отдельно для каждого профиля. При первой установке доступ выключен.

| Режим | Поведение |
|---|---|
| `off` | Доступ агента полностью отключён (`ACCESS_DISABLED`). |
| `read-only` | Режим для чтения и результат миграции ранее включённого доступа. Разрешены только чтение вкладок, скриншоты, изображения и сетевая запись. Мутации вкладок/окон отклоняются с `CONTROL_MODE_REQUIRED`. |
| `tab-control` | Явный opt-in пользователя. Разрешает `manage_browser_tab` и `manage_browser_window` в рамках политики origins, leases, квот и guardrails. |
| `full-control` | Явный opt-in пользователя («Полный», бейдж `FULL`). Разрешает всё из `tab-control` плюс `interact_with_page` (клики, ввод текста, `select`, клавиши, прокрутка и `wait` с `@eN`-ссылками). |

### Политика Origins (Protected Origins / Allowlist)

- **Denylist / Protected Origins (по умолчанию)**: запрещает доступ/навигацию к указанным чувствительным origins (поддерживаются точные origins, например `https://bank.example.com`, wildcard-поддомены `*.corp.internal` и host/port паттерны).
- **Allowlist mode**: разрешает работу только на явно перечисленных origins; все остальные отклоняются с `ORIGIN_BLOCKED`.

### Обязательные guardrails

- **Hard scheme denylist**: навигация разрешена строго для `http:` и `https:`. Схемы `javascript:`, `data:`, `vbscript:`, `blob:`, `chrome:`, `chrome-extension:`, `chrome-search:`, `devtools:`, `edge:`, `about:`, `view-source:`, `file:` всегда блокируются (`SCHEME_BLOCKED`).
- **Защита от случайного закрытия (`TAB_CLOSE_PROTECTED`)**: без `force: true` нельзя закрыть закреплённую (`pinned`) вкладку, вкладку, не созданную текущей агентской сессией, или окно с такими вкладками. При получении `TAB_CLOSE_PROTECTED` в интерактивной сессии (Pi TUI или `pi-stage` Web UI) адаптер показывает пользователю `ctx.ui.confirm(...)` и повторяет запрос с `force: true` только после явного подтверждения.
- **SSRF-защита при загрузке изображений (`SSRF_BLOCKED`)**: `get_active_tab_image` разрешает только `http:`, `https:` и `data:image/*` и блокирует обращения к loopback/приватным адресам (`localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`, `.local`, `.internal`), за исключением same-origin ресурсов локальной инспектируемой вкладки.
- **Multi-session `TabLockManager` и `session_shutdown`**:
  - каждая pi-сессия идентифицируется по `clientId` и получает lease на созданные или заблокированные вкладки (TTL 10 минут, продление при записи);
  - другая сессия получает `TAB_LOCKED_BY_OTHER_SESSION` (409) при попытке изменить чужую вкладку;
  - при завершении pi-сессии обработчик `session_shutdown` автоматически вызывает `POST /session/release` для освобождения всех leases сессии;
  - квота агентских вкладок: до **10** активных вкладок на сессию (`AGENT_TAB_QUOTA_EXCEEDED`);
  - в режиме `full-control` поля паролей/секретов заблокированы по умолчанию (`SENSITIVE_FIELD_BLOCKED`, требуется явный `allowSensitive: true`), введённые значения (`value`) никогда не записываются в audit log, а кнопка аварийного сброса в popup мгновенно возвращает режим `read-only`;
  - rate limit мутаций: до **30 действий за 10 секунд** на `clientId` (`ACTION_RATE_LIMITED`);
  - аудит-журнал: последние **50** control-операций отображаются в popup расширения (с очисткой чувствительных параметров URL).

## Установка

### 1. Установить зависимости

Из корня `PiExtensionsLibrary`:

```bash
npm install --ignore-scripts --no-package-lock
```

Bridge вручную запускать не требуется. Pi adapter поднимает его как локальный фоновый процесс при старте сессии (и повторяет попытку при первом browser-tool вызове) и повторно использует уже работающий экземпляр. Ручной режим остаётся доступен:

```bash
npm start --prefix chrome-network-inspector/bridge
```

Автозапуск можно отключить через `CHROME_AGENT_BRIDGE_AUTOSTART=0`. Интегрированный режим использует фиксированные loopback-порты `17373`/`17374`. Переменные портов bridge предназначены только для отдельной диагностики: для полноценной смены портов необходимо также изменить URL в Chrome extension, а нестандартный `CHROME_AGENT_BRIDGE_URL` отключает автозапуск adapter.

### 2. Загрузить Chrome extension

1. Открыть `chrome://extensions`.
2. Включить **Developer mode**.
3. Нажать **Load unpacked**.
4. Выбрать каталог `chrome-network-inspector/extension` внутри клона.
5. Перезагрузить расширение после обновления файлов.
6. В popup задать различимое имя профиля, например `Chrome — Работа` или `Edge — Тестовый`.

Для каждого браузерного профиля расширение загружается и pairing выполняется отдельно. Несколько окон одного профиля считаются одним браузерным контекстом; вкладки различаются по `windowId` и `tabId`.

Permission `debugger` используется только во время явно запущенной сетевой записи. Chrome показывает системную debugging-плашку до остановки записи. Permission `tabGroups` используется для визуальной группировки вкладок агента (`Pi · <id>`).

### 3. Подключить pi package

Добавить корень `PiExtensionsLibrary` в `.pi/settings.json` проекта:

```json
{
  "packages": [
    "C:/dev/PiExtensionsLibrary"
  ]
}
```

После изменения package выполнить `/reload` или перезапустить pi.

### 4. Выполнить одноразовый pairing

1. Вызвать `get_agent_access_status` — это автоматически запустит bridge и создаст токен.
2. Открыть файл:

```text
~/.pi/agent/chrome-network-inspector/bridge-token
```

3. Вставить токен в popup Chrome extension и нажать **Сохранить pairing token**.
4. Выбрать режим доступа: `read-only` (по умолчанию для безопасного чтения/сети), `tab-control` (управление вкладками и окнами) или `full-control` / «Полный» (взаимодействие со страницей). При необходимости настроить Protected Origins / Allowlist.

Токен не передаётся модели и сохраняется в `chrome.storage.local`. Повторять pairing после обычного перезапуска не нужно. Один токен может подключить несколько локальных браузерных профилей, каждому из которых расширение выдаёт отдельный устойчивый `browserId`. Bridge ожидает authenticated-подключение до 10 секунд. Если Chromium успел усыпить MV3 service worker после потери bridge, достаточно открыть popup нужного профиля один раз и повторить tool-вызов.

## Выбор браузера и вкладки

В Pi TUI **и в `pi-stage` Web UI** выполните:

```text
/browser
```

Pi покажет подключённые browser profiles (через терминальный picker в TUI или модальный веб-диалог `select` в `pi-stage`), затем список их вкладок. Первый пункт списка вкладок — **следовать активной вкладке**; выбор конкретной вкладки закрепляет её за текущей pi-сессией. Выбор сохраняется в session entries и восстанавливается при resume. В footer/статусе отображается текущий browser context.

Если подключён ровно один разрешённый профиль, browser tools выбирают его автоматически. При нескольких профилях первый browser-tool вызов открывает такое же двухступенчатое меню. Отключение выбранного профиля не приводит к молчаливому переключению на другой — необходимо снова выполнить `/browser`.

В неинтерактивном headless/print-режиме (`ctx.hasUI === false`) получите `browserId` через `get_agent_access_status`, затем вызовите `select_browser_context` либо команду `/browser <browserId> [tabId]`. Отсутствие `tabId` означает следование активной вкладке выбранного профиля.

Screenshot выбранной фоновой вкладки технически невозможен через `captureVisibleTab`: перед screenshot её нужно активировать (например через `manage_browser_tab` с `action: "activate"` в режиме `tab-control`) либо выбрать режим следования активной вкладке. Текст, изображения и network capture могут работать с явно выбранной фоновой вкладкой.

## Инструменты pi (11 компактных инструментов)

### Контекст и чтение
- `get_agent_access_status` — состояние bridge (Protocol v5), список профилей с `accessMode`, `capabilities`, `originPolicySummary`, выбранный контекст и `clientId`.
- `select_browser_context` — программный выбор `browserId` и опционального `tabId`.
- `list_browser_tabs` — список читаемых вкладок (фильтры `windowId`, `query`, `onlyOwned`, статус locks).
- `get_browser_tab_text` — чтение текста активной/выбранной или указанной по `tabId` вкладки со стабильной snapshot-пагинацией и `@eN`-ссылками на интерактивные элементы (`tabId` опционален).
- `get_active_tab_images` — список изображений вкладки (поддерживает опциональный `tabId`).
- `get_active_tab_image` — получение выбранного изображения с SSRF-проверкой (поддерживает опциональный `tabId`).
- `capture_active_tab` — PNG-скриншот видимой области вкладки (поддерживает опциональный `tabId`).

### Сеть
- `manage_browser_network` — управление и инспекция per-tab сетевого захвата (`action`: `start`, `status`, `requests`, `exchange`, `stop`; все действия поддерживают опциональный `tabId`).

### Управление браузером, вкладками и страницей (`tab-control` / `full-control`)
- `manage_browser_tab` (`tab-control` / `full-control`) — `open`, `navigate`, `reload`, `back`, `forward`, `activate`, `update`, `close`, `lock`, `unlock`, `release` (с опциональным `settleMs` для SPA).
- `interact_with_page` (`full-control`) — `click`, `fill`, `select`, `press_key`, `scroll`, `wait` по `@eN`-ссылке из `get_browser_tab_text` или CSS-селектору (`frameId`, `settleMs`, защита паролей/секретов по умолчанию).
- `manage_browser_window` — `list` доступен в режиме чтения. Для `open`, `focus` и `close` нужен `tab-control` или `full-control`.

## Чтение страницы и пагинация

В режиме **Только чтение** укажите профиль и вкладку через `/browser`. Вызовите `get_browser_tab_text` с `tabId` из `list_browser_tabs` или используйте текущий выбор. Вы получите структурированный текст, а интерактивные элементы могут иметь ссылки вида `@e1`. Если ответ содержит `nextOffset`, продолжите чтение с тем же `snapshotId` и передайте `nextOffset` в поле `offset`. При истечении снимка вызовите инструмент заново без `snapshotId`.

## Проверка сетевого запроса

Используйте отдельную вкладку с тестовой версией своего приложения и один и тот же `tabId` во всех вызовах. Для этих шагов достаточно **Только чтение**.

Готовые файлы для локальной проверки и примеры параметров инструментов есть в [практических сценариях](../docs/workflows.md#поднять-тестовую-страницу).

1. Запустить capture через `manage_browser_network` с `action: "start"`.
2. Выполнить действие вручную в Chrome, например нажать кнопку обновления списка в тестовом приложении.
3. Получить список через `manage_browser_network` с `action: "requests"`. Сузьте список по URL через `urlContains` или по методу через `method`.
4. Просмотреть выбранный `req-N` через `manage_browser_network` с `action: "exchange"` и `id` из предыдущего ответа. Для проверки одних метаданных передайте `includeBodies: false`.
5. Остановить capture через `manage_browser_network` с `action: "stop"`.

## Проверка формы

1. Откройте тестовую страницу формы с фиктивными данными. Выберите вкладку и включите **Полный** режим в её профиле.
2. Прочитайте страницу через `get_browser_tab_text`. Выберите нужное поле по свежей ссылке `@eN`. Попросите Pi выполнить `interact_with_page` с `action: "fill"`, явным `tabId`, ссылкой `ref` и тестовым `value`.
3. Перечитайте страницу перед следующим действием. Ввод, клик, выбор значения и отправка клавиши могут изменить DOM и инвалидировать снимок. Если действие возвращает `STALE_ELEMENT_REF` или `SNAPSHOT_EXPIRED`, получите новый снимок.
4. Для SPA используйте `wait` с проверкой видимого текста или селектора, если интерфейс обновляется асинхронно. После проверки верните профиль в **Только чтение** через popup.

## Проверки и тесты

```bash
npm run test:bridge
npm run test:extension
npm run test:adapter
```

## Хранение и ограничения

- Capture хранится только в памяти Chrome service worker в разрезе вкладок (`Map<tabId, CaptureSession>`) и имеет абсолютный TTL; несколько pi-сессий могут параллельно записывать разные вкладки, но одну вкладку нельзя записывать одновременно из двух сессий (`NETWORK_CAPTURE_OWNED`).
- Text snapshots имеют quota до четырёх на pi client и общий bounded cache до 32 snapshots; другая pi-сессия не может продолжить чужой snapshot.
- Новый запуск capture для вкладки заменяет предыдущие данные этой вкладки (принадлежащие той же сессии), не затрагивая записи на других вкладках.
- По умолчанию сохраняется до 500 exchanges и до 512 KiB на body.
- Для `start` можно задать `maxRequests` от 10 до 2 000, `maxBodyBytes` от 16 KiB до 2 MiB и `captureTtlMs` от 60 000 до 3 600 000 мс. Для `requests` по умолчанию возвращается до 100 записей за страницу, максимум 500.
- По умолчанию в `exchange` маскируются cookies, заголовки авторизации и распознанные секреты в URL и теле. Форматы, которые нельзя безопасно очистить, могут возвращаться с `bodyOmittedReason` вместо тела. Для просмотра только метаданных используйте `includeBodies: false`.
- Binary response bodies не выгружаются.
- Chrome DevTools и расширение могут конфликтовать за debugger attachment одной вкладки.
- HTTP требует bearer token; WebSocket проверяет extension origin и AUTH-handshake (Protocol v5) до принятия соединения.
- Bridge не хранит глобальный «выбранный браузер»: каждая pi-сессия передаёт `browserId` в каждом запросе, поэтому несколько pi не изменяют выбор друг друга.
- Network, snapshot и control endpoints дополнительно получают runtime `clientId`, составленный из PID процесса и session ID, и проверяют ownership / tab leases.
- Bridge остаётся loopback-процессом, но поднимается автоматически; переход на Native Messaging является возможным будущим этапом, а не обязательным условием эксплуатации.
