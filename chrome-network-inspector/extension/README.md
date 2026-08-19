# Agent Page + Network Inspector (Chrome MV3)

Chrome extension для управляемого доступа pi-агента к активной вкладке.

## Возможности

### On-demand page inspection

- accessibility-style outline видимого DOM и open Shadow DOM;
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

Capture хранится только в памяти. По умолчанию сохраняется до 500 exchanges и до 512 KiB на request/response body.

## Установка

1. Откройте `chrome://extensions`.
2. Включите **Developer mode**.
3. Нажмите **Load unpacked**.
4. Выберите эту папку.
5. Откройте popup и включите доступ.

Permission `debugger` необходим только для явно запущенной сетевой записи. Chrome показывает debugging banner до остановки записи.

## Popup

- общий ON/OFF доступ агента;
- состояние bridge;
- проверка чтения текущей вкладки;
- ручной start/stop network capture и число записанных запросов.

Выключение общего доступа автоматически останавливает network capture.

## Bridge protocol

Page operations:

- `GET_ACTIVE_TAB_TEXT`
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
- Без sensitive-режима cookie values, authentication headers, secret-like URL/body fields и Set-Cookie скрываются.
- Binary response bodies не извлекаются.
- Bridge доступен только через loopback.
- Не оставляйте capture включённым после анализа.

## Известные ограничения

- DevTools и extension debugger могут конфликтовать за одну вкладку.
- Restricted pages (`chrome://`, `chrome-extension://` и т. п.) недоступны.
- In-memory capture теряется при перезапуске service worker/extension.
- Для запуска нужен Chrome 116+.
