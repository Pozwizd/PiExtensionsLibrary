# Loopback Bridge

Bridge-модуль продукта [Chrome Active Tab Inspector](../README.md). Он работает как общий локальный browser router между несколькими pi-сессиями и несколькими Chrome/Edge/Chromium extension instances без внешнего сетевого доступа.

## Запуск

В нормальном режиме bridge запускается автоматически при старте pi-сессии или первом browser-tool вызове. Ручной запуск нужен только для диагностики:

```bash
npm start --prefix chrome-network-inspector/bridge
```

При установке pi package зависимость `ws` устанавливается из корневого `package.json`. Для отдельного запуска только bridge можно выполнить `npm install` внутри этой директории.

Endpoints:

- extension WebSocket: `ws://127.0.0.1:17373/extension`
- pi HTTP: `http://127.0.0.1:17374`

Порты можно изменить через `CHROME_AGENT_WS_PORT` и `CHROME_AGENT_HTTP_PORT`.

## Pairing и аутентификация

При первом запуске создаётся 256-битный токен:

```text
~/.pi/agent/chrome-network-inspector/bridge-token
```

Все HTTP endpoints требуют заголовок `Authorization: Bearer <token>`. WebSocket принимает только `chrome-extension://` origin и требует первым сообщением protocol-v4 `AUTH` с тем же токеном и устойчивым `browserId`. Bridge хранит подключение в registry по `browserId`; повторное подключение заменяет только socket того же профиля и не отключает остальные браузеры.

Путь токена можно переопределить `CHROME_AGENT_BRIDGE_TOKEN_FILE`, сам токен — `CHROME_AGENT_BRIDGE_TOKEN`, а точный разрешённый origin — `CHROME_AGENT_EXTENSION_ORIGIN`.

## HTTP API

Browser discovery:

- `GET /status` — агрегированное состояние и список подключений;
- `GET /browsers` — подключённые profiles с `browserId`, label, product, context и enabled state.

Page inspection (`browserId` обязателен при нескольких подключениях):

- `GET /tabs?browserId=<id>`
- `GET /tab/text?browserId=<id>&tabId=<id>&snapshotId=<id>&offset=0&maxChars=40000` — также требует `X-Pi-Client-Id` для snapshot ownership;
- `GET /get_active_tab_text` — legacy compatibility endpoint
- `GET /get_active_tab_images?browserId=<id>&tabId=<optional>`
- `GET /get_active_tab_image?browserId=<id>&tabId=<optional>&frameId=<id>&index=<index>`
- `GET /capture_active_tab?browserId=<id>&tabId=<optional>`

Network inspection требует `browserId` и заголовок `X-Pi-Client-Id`:

- `POST /network/start?browserId=<id>&tabId=<optional>&maxRequests=500&maxBodyBytes=524288`
- `GET /network/status`
- `GET /network/requests?offset=0&limit=100&urlContains=<text>&method=POST`
- `GET /network/exchange?id=req-1&includeBodies=true&includeSensitive=false`
- `POST /network/stop`

Bridge не записывает request/response bodies, cookie values или image binary data в лог. Логируются только тип операции, request id и безопасная служебная metadata.

## Безопасность

- HTTP и WebSocket серверы привязаны к `127.0.0.1`.
- Browser selection не хранится глобально в bridge: `browserId` передаётся с каждым запросом, поэтому параллельные pi-сессии изолированы.
- Network capture и text snapshots дополнительно изолируются по `X-Pi-Client-Id`.
- HTTP защищён bearer token; WebSocket — origin validation, payload limit и authenticated handshake.
- Network capture запускается и останавливается явно.
- Sensitive redaction выполняется в Chrome extension до передачи exchange в bridge, кроме явно запрошенного `includeSensitive=true`.
- Токен хранится в профиле пользователя и не логируется. Loopback endpoints всё равно не следует публиковать наружу.
