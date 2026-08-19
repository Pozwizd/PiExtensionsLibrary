# Chrome Active Tab Inspector

Локальный продукт для управляемого анализа активной вкладки Chrome из pi. Он объединяет три самостоятельных модуля, которые работают как единая цепочка:

```text
pi agent → pi extension → HTTP bridge → WebSocket → Chrome extension → active tab
```

## Модули продукта

| Модуль | Расположение | Назначение |
|---|---|---|
| Pi adapter | `index.ts` | Регистрирует инструменты pi и преобразует их вызовы в HTTP-запросы к bridge. Ограничивает размер результата и формирует изображения для модели. |
| Loopback bridge | `bridge/` | Связывает pi adapter с Chrome extension. Поднимает HTTP API на `127.0.0.1:17374` и WebSocket endpoint на `127.0.0.1:17373/extension`. |
| Chrome MV3 extension | `extension/` | Читает активную вкладку, получает изображения и скриншоты, а также явно записывает HTTP/SSE/WebSocket-трафик через Chrome Debugger API. |

Модули скопированы и собраны в общую структуру без изменения их исполняемого кода.

## Возможности

### Страница

- accessibility-style представление видимого DOM и открытых Shadow DOM;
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

По умолчанию значения cookies, Authorization, Set-Cookie и распознанные секреты скрываются. Sensitive-режим должен запрашиваться явно.

## Установка

### 1. Установить зависимости bridge

Из корня `PiExtensionsLibrary`:

```bash
npm ci --prefix chrome-network-inspector/bridge
```

### 2. Запустить bridge

```bash
npm start --prefix chrome-network-inspector/bridge
```

Bridge слушает только loopback-интерфейс:

- WebSocket: `ws://127.0.0.1:17373/extension`
- HTTP: `http://127.0.0.1:17374`

Порты можно переопределить переменными `CHROME_AGENT_WS_PORT` и `CHROME_AGENT_HTTP_PORT`. Для pi adapter адрес HTTP bridge можно переопределить через `CHROME_AGENT_BRIDGE_URL`.

### 3. Загрузить Chrome extension

1. Открыть `chrome://extensions`.
2. Включить **Developer mode**.
3. Нажать **Load unpacked**.
4. Выбрать:

```text
C:\Users\Admin\IdeaProjects\PiExtensionsLibrary\chrome-network-inspector\extension
```

5. Открыть popup расширения и включить доступ агента.

Permission `debugger` используется только во время явно запущенной сетевой записи. Chrome показывает системную debugging-плашку до остановки записи.

### 4. Подключить pi package

Добавить корень `PiExtensionsLibrary` в `.pi/settings.json` проекта:

```json
{
  "packages": [
    "C:/Users/Admin/IdeaProjects/PiExtensionsLibrary"
  ]
}
```

После изменения package выполнить `/reload` или перезапустить pi.

## Инструменты pi

Продукт регистрирует инструменты для:

- чтения текста активной вкладки;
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

- Capture хранится только в памяти Chrome service worker.
- Новый запуск capture заменяет предыдущие данные.
- По умолчанию сохраняется до 500 exchanges и до 512 KiB на body.
- Binary response bodies не выгружаются.
- Chrome DevTools и расширение могут конфликтовать за debugger attachment одной вкладки.
- Loopback bridge пока не использует pairing token; порты нельзя публиковать наружу.
