# Chrome Active Tab Inspector

Локальный продукт для управляемого анализа активной вкладки Chrome из pi. Он объединяет три самостоятельных модуля, которые работают как единая цепочка:

```text
pi agent → authenticated HTTP → auto-started loopback bridge → authenticated WebSocket → Chrome extension → selected tab
```

## Модули продукта

| Модуль | Расположение | Назначение |
|---|---|---|
| Pi adapter | `index.ts` | Регистрирует инструменты pi, автоматически запускает bridge при старте сессии или первом обращении, добавляет bearer authentication и ограничивает размер результата. |
| Loopback bridge | `bridge/` | Связывает pi adapter с Chrome extension. Поднимает защищённый HTTP API на `127.0.0.1:17374` и authenticated WebSocket endpoint на `127.0.0.1:17373/extension`. |
| Chrome MV3 extension | `extension/` | Читает активную или явно выбранную вкладку, хранит короткоживущие snapshots, получает изображения/скриншоты и явно записывает сетевой трафик через Chrome Debugger API. |

## Возможности

### Страница

- accessibility-style представление видимого DOM и открытых Shadow DOM;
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

Capture автоматически останавливается через 10 минут, при закрытии вкладки или переходе на другой origin. TTL можно задать при запуске в диапазоне от одной минуты до одного часа.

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

Токен не передаётся модели и сохраняется в `chrome.storage.local`. Повторять pairing после обычного перезапуска не нужно. Bridge ожидает authenticated-подключение расширения до 10 секунд перед отказом запроса. Если Chrome успел усыпить MV3 service worker после потери bridge, достаточно открыть popup расширения один раз и повторить tool-вызов; вручную запускать bridge не требуется.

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
- Новый запуск capture заменяет предыдущие данные.
- По умолчанию сохраняется до 500 exchanges и до 512 KiB на body.
- Binary response bodies не выгружаются.
- Chrome DevTools и расширение могут конфликтовать за debugger attachment одной вкладки.
- HTTP требует bearer token; WebSocket проверяет extension origin и AUTH-handshake до принятия соединения.
- Bridge остаётся loopback-процессом, но поднимается автоматически; переход на Native Messaging является возможным будущим этапом, а не обязательным условием эксплуатации.
