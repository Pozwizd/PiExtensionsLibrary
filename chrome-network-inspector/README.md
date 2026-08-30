# Chrome Active Tab Inspector

Локальный продукт для управляемого анализа активной вкладки Chrome из pi. Он объединяет три самостоятельных модуля, которые работают как единая цепочка:

```text
pi session → authenticated HTTP + clientId → auto-started browser router → browserId-routed WebSocket → selected browser profile → selected tab
```

## Модули продукта

| Модуль | Расположение | Назначение |
|---|---|---|
| Pi adapter | `index.ts` | Регистрирует инструменты pi, автоматически запускает bridge при старте сессии или первом обращении, добавляет bearer authentication и ограничивает размер результата. |
| Loopback bridge | `bridge/` | Работает как общий browser router для всех локальных pi-сессий. Поддерживает несколько одновременно подключённых Chromium-профилей и маршрутизирует каждый запрос по `browserId`. |
| Chrome MV3 extension | `extension/` | Создаёт устойчивый `browserId`, передаёт пользовательский label профиля, читает активную или выбранную вкладку и явно записывает сетевой трафик через Chrome Debugger API. |

## Возможности

### Страница

- accessibility-style представление видимого DOM и открытых Shadow DOM;
- одновременное подключение нескольких Chrome/Edge/Chromium-профилей;
- независимый выбор браузера и вкладки для каждой pi-сессии через `/browser`;
- список читаемых вкладок и чтение конкретной вкладки по `tabId` без переключения фокуса;
- стабильная пагинация через `snapshotId` с TTL две минуты;
- текст, заголовки, ссылки, controls, таблицы, tree items и ARIA landmarks;
- обработка доступных iframe;
- список изображений и получение выбранного изображения;
- PNG-скриншот видимой области активной вкладки;
- очистка чувствительных query parameters и ограничение размера вывода.

### Сеть

Сетевая запись включается только явно и поддерживает:

- HTTP method, URL, request/response headers и текстовые bodies;
- cookie metadata и причины блокировки cookies;
- JSON, GraphQL, form-urlencoded, multipart, XML, text и другие форматы;
- Server-Sent Events;
- WebSocket handshake и sent/received frames;
- initiator stack, timing, cache, Service Worker и security metadata.

По умолчанию значения cookies, Authorization, Set-Cookie и распознанные секреты скрываются. Неподдерживаемые или неразбираемые body в безопасном режиме не возвращаются (`bodyOmittedReason`). Sensitive-режим должен запрашиваться явно.

Capture автоматически останавливается через 10 минут, при закрытии вкладки или переходе на другой origin. TTL можно задать при запуске в диапазоне от одной минуты до одного часа. Активная запись и сохранённые exchanges принадлежат запустившей её pi-сессии: другая сессия не может прочитать, заменить или остановить их.

## Установка

### 1. Установить зависимости

Из корня `PiExtensionsLibrary`:

```bash
npm install
```

Bridge вручную запускать не требуется. Pi adapter поднимает его как локальный фоновый процесс при старте сессии (и повторяет попытку при первом browser-tool вызове) и повторно использует уже работающий экземпляр. Ручной режим остаётся доступен:

```bash
npm start --prefix chrome-network-inspector/bridge
```

Автозапуск можно отключить через `CHROME_AGENT_BRIDGE_AUTOSTART=0`. Интегрированный режим использует фиксированные loopback-порты 17373/17374. Переменные портов bridge предназначены только для отдельной диагностики: для полноценной смены портов необходимо также изменить URL в Chrome extension, а нестандартный `CHROME_AGENT_BRIDGE_URL` отключает автозапуск adapter.

### 2. Загрузить Chrome extension

1. Открыть `chrome://extensions`.
2. Включить **Developer mode**.
3. Нажать **Load unpacked**.
4. Выбрать:

```text
C:\Users\Admin\IdeaProjects\PiExtensionsLibrary\chrome-network-inspector\extension
```

5. Перезагрузить расширение после обновления файлов.
6. В popup задать различимое имя профиля, например `Chrome — Работа` или `Edge — Тестовый`.

Для каждого браузерного профиля расширение загружается и pairing выполняется отдельно. Несколько окон одного профиля считаются одним браузерным контекстом; вкладки различаются по `windowId` и `tabId`.

Permission `debugger` используется только во время явно запущенной сетевой записи. Chrome показывает системную debugging-плашку до остановки записи.

### 3. Подключить pi package

Добавить корень `PiExtensionsLibrary` в `.pi/settings.json` проекта:

```json
{
  "packages": [
    "C:/Users/Admin/IdeaProjects/PiExtensionsLibrary"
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
4. Включить доступ агента.

Токен не передаётся модели и сохраняется в `chrome.storage.local`. Повторять pairing после обычного перезапуска не нужно. Один токен может подключить несколько локальных браузерных профилей, каждому из которых расширение выдаёт отдельный устойчивый `browserId`. Bridge ожидает authenticated-подключение до 10 секунд. Если Chromium успел усыпить MV3 service worker после потери bridge, достаточно открыть popup нужного профиля один раз и повторить tool-вызов.

## Выбор браузера и вкладки

В интерактивном pi выполните:

```text
/browser
```

Pi сначала покажет подключённые browser profiles, затем их вкладки. Первый пункт списка вкладок — **следовать активной вкладке**; выбор конкретной вкладки закрепляет её за текущей pi-сессией. Выбор сохраняется в session entries и восстанавливается при resume. В footer отображается текущий browser context.

Если подключён ровно один разрешённый профиль, browser tools выбирают его автоматически. При нескольких профилях первый browser-tool вызов открывает такое же двухступенчатое меню. Отключение выбранного профиля не приводит к молчаливому переключению на другой — необходимо снова выполнить `/browser`.

В RPC/print/headless-режиме интерактивный picker недоступен. Получите `browserId` через `get_agent_access_status`, затем вызовите `select_browser_context` либо команду `/browser <browserId> [tabId]`. Отсутствие `tabId` означает следование активной вкладке выбранного профиля.

Screenshot выбранной фоновой вкладки технически невозможен через `captureVisibleTab`: перед screenshot её нужно активировать либо выбрать режим следования активной вкладке. Текст, изображения и network capture могут работать с явно выбранной фоновой вкладкой.

## Инструменты pi

Продукт регистрирует инструменты для:

- списка читаемых вкладок и чтения выбранной вкладки;
- чтения текста активной вкладки со стабильной snapshot-пагинацией;
- перечисления и получения изображений;
- создания скриншота viewport;
- запуска, проверки и остановки network capture;
- списка записанных запросов и просмотра отдельного exchange;
- проверки соединения с bridge и Chrome extension.

## Рабочий процесс анализа сети

1. Запустить capture через `start_active_tab_network_capture`.
2. Выполнить нужное действие в Chrome.
3. Получить список через `get_active_tab_network_requests`.
4. Просмотреть выбранный `req-N` через `get_active_tab_network_exchange`.
5. Остановить capture через `stop_active_tab_network_capture`.

## Хранение и ограничения

- Capture хранится только в памяти Chrome service worker и имеет абсолютный TTL.
- Text snapshots имеют quota до четырёх на pi client и общий bounded cache до 32 snapshots; другая pi-сессия не может продолжить чужой snapshot.
- Новый запуск capture заменяет предыдущие данные.
- По умолчанию сохраняется до 500 exchanges и до 512 KiB на body.
- Binary response bodies не выгружаются.
- Chrome DevTools и расширение могут конфликтовать за debugger attachment одной вкладки.
- HTTP требует bearer token; WebSocket проверяет extension origin и AUTH-handshake до принятия соединения.
- Bridge не хранит глобальный «выбранный браузер»: каждая pi-сессия передаёт `browserId` в каждом запросе, поэтому несколько pi не изменяют выбор друг друга.
- Network и snapshot endpoints дополнительно получают runtime `clientId`, составленный из PID процесса и session ID, и проверяют ownership.
- Bridge остаётся loopback-процессом, но поднимается автоматически; переход на Native Messaging является возможным будущим этапом, а не обязательным условием эксплуатации.
