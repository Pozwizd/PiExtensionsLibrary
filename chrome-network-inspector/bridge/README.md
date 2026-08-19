# Loopback Bridge

Bridge-модуль продукта [Chrome Active Tab Inspector](../README.md). Он соединяет pi adapter (`../index.ts`) с Chrome MV3 extension (`../extension`) без внешнего сетевого доступа.

## Запуск

Из корня `PiExtensionsLibrary`:

```bash
npm ci --prefix chrome-network-inspector/bridge
npm start --prefix chrome-network-inspector/bridge
```

Или непосредственно из этой директории:

```bash
npm ci
npm start
```

Endpoints:

- extension WebSocket: `ws://127.0.0.1:17373/extension`
- pi HTTP: `http://127.0.0.1:17374`

Порты можно изменить через `CHROME_AGENT_WS_PORT` и `CHROME_AGENT_HTTP_PORT`.

## HTTP API

Page inspection:

- `GET /status`
- `GET /get_active_tab_text`
- `GET /get_active_tab_images`
- `GET /get_active_tab_image?frameId=<id>&index=<index>`
- `GET /capture_active_tab`

Network inspection:

- `POST /network/start?maxRequests=500&maxBodyBytes=524288`
- `GET /network/status`
- `GET /network/requests?offset=0&limit=100&urlContains=<text>&method=POST`
- `GET /network/exchange?id=req-1&includeBodies=true&includeSensitive=false`
- `POST /network/stop`

Bridge не записывает request/response bodies, cookie values или image binary data в лог. Логируются только тип операции, request id и безопасная служебная metadata.

## Безопасность

- HTTP и WebSocket серверы привязаны к `127.0.0.1`.
- Network capture запускается и останавливается явно.
- Sensitive redaction выполняется в Chrome extension до передачи exchange в bridge, кроме явно запрошенного `includeSensitive=true`.
- Pairing/authentication для loopback WebSocket пока не реализован; не публикуйте порты и не запускайте bridge на shared/untrusted machine.
