# Agent Page + Network Inspector (Chrome MV3)

Chrome MV3 extension для управляемого доступа pi-агента к активной или явно выбранной вкладке. Каждый browser profile получает устойчивый `browserId` и может одновременно подключаться к общему локальному router.

## Возможности

### On-demand page inspection

- accessibility-style outline видимого DOM и open Shadow DOM;
- устойчивый browser identity и редактируемый label профиля;
- список читаемых вкладок и чтение выбранной вкладки по `tabId`;
- короткоживущие текстовые snapshots с ownership и отдельной quota для каждого pi client;
- headings, text, links, controls, tables, tree items и ARIA landmarks;
- inventory изображений и получение выбранного PNG/JPEG/WebP/GIF;
- PNG screenshot только видимой области активной вкладки;
- sanitization чувствительных URL parameters;
- лимиты по DOM nodes, времени, строкам и размеру.

### Explicit network inspection

После отдельного запуска capture через popup или bridge:

- Chrome DevTools Protocol `Network` events активной вкладки;
- HTTP method, URL, request/response headers;
- request body и текстовый response body;
- associated request cookies и blocked response cookies;
- status, MIME, charset, protocol, endpoint, timing, cache, service worker и TLS metadata;
- Server-Sent Events;
- WebSocket handshake и frames;
- initiator stack;
- автоматическое определение JSON/GraphQL/form/multipart/XML/text/SSE/binary формата.

Capture хранится только в памяти. По умолчанию сохраняется до 500 exchanges и до 512 KiB на request/response body. Запись автоматически прекращается через 10 минут, при закрытии вкладки или смене origin. Capture закрепляется за `clientId` запустившей pi-сессии, поэтому параллельная сессия не может прочитать или остановить чужую запись.

## Установка

1. Откройте `chrome://extensions`.
2. Включите **Developer mode**.
3. Нажмите **Load unpacked**.
4. Выберите эту папку.
5. Сначала вызовите в pi `get_agent_access_status`, чтобы автоматически запустить bridge.
6. Скопируйте `~/.pi/agent/chrome-network-inspector/bridge-token` в поле pairing popup.
7. Задайте этому профилю понятное имя, сохраните pairing token и включите доступ.
8. Повторите установку и pairing в остальных профилях Chrome/Edge/Chromium, которые должны появляться в `/browser`.

Permission `debugger` необходим только для явно запущенной сетевой записи. Chrome показывает debugging banner до остановки записи.

## Popup

- одноразовый pairing token для защищённого bridge;
- общий ON/OFF доступ агента;
- состояние bridge;
- имя и короткий идентификатор browser profile;
- проверка чтения текущей вкладки;
- ручной локальный start/stop network capture и число записанных запросов.

Capture, запущенный из popup, принадлежит локальному UI. Для последующего анализа из pi запускайте capture соответствующим browser tool, чтобы ownership закрепился за нужной pi-сессией.

Выключение общего доступа автоматически останавливает network capture.

## Bridge protocol

Protocol v4 передаёт в `AUTH` объект `browser` с `browserId`, label, product и context. Bridge хранит несколько таких подключений одновременно и маршрутизирует команды только в выбранный профиль. Запросы могут содержать `tabId`, чтобы работать с закреплённой фоновой вкладкой.

Page operations:

- `GET_TABS`
- `GET_TAB_TEXT`
- `GET_ACTIVE_TAB_TEXT` — legacy compatibility
- `GET_ACTIVE_TAB_IMAGES`
- `GET_ACTIVE_TAB_IMAGE`
- `CAPTURE_ACTIVE_TAB`

Network operations:

- `START_NETWORK_CAPTURE`
- `GET_NETWORK_CAPTURE_STATUS`
- `GET_NETWORK_REQUESTS`
- `GET_NETWORK_EXCHANGE`
- `STOP_NETWORK_CAPTURE`

## Безопасность

- Capture выключен по умолчанию и запускается отдельно.
- Без sensitive-режима cookie values, authentication headers, secret-like URL/body fields и Set-Cookie скрываются; неподдерживаемые body fail closed и возвращают `bodyOmittedReason`.
- Binary response bodies не извлекаются.
- Bridge доступен только через loopback, проверяет pairing token, extension origin, protocol version и browser identity.
- Capture ownership не раскрывает `clientId` другой pi-сессии.
- Capture имеет TTL и останавливается при смене origin; после анализа его всё равно рекомендуется остановить явно.

## Известные ограничения

- DevTools и extension debugger могут конфликтовать за одну вкладку.
- Restricted pages (`chrome://`, `chrome-extension://` и т. п.) недоступны.
- In-memory capture теряется при перезапуске service worker/extension.
- Для запуска нужен Chrome 116+.
