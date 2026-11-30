# Loopback Bridge

Локальный HTTP/WebSocket-адаптер [Chrome Active Tab Inspector](../README.md). Один процесс обслуживает несколько Pi-сессий и браузерных профилей. По умолчанию Pi сам запускает bridge при старте сессии или первом вызове инструмента.

| Интерфейс | Адрес по умолчанию | Кто подключается |
| --- | --- | --- |
| HTTP | `http://127.0.0.1:17374` | Pi adapter |
| WebSocket | `ws://127.0.0.1:17373/extension` | Chrome MV3 extension |

## Запуск и конфигурация

Для диагностики можно запустить bridge в отдельном терминале из корня клона, после установки зависимостей. Остановите прежний экземпляр, если он уже использует эти порты.

```bash
npm start --prefix chrome-network-inspector/bridge
```

| Переменная | Кто читает | Назначение |
| --- | --- | --- |
| `CHROME_AGENT_BRIDGE_AUTOSTART` | Pi adapter | `0` отключает автозапуск. |
| `CHROME_AGENT_BRIDGE_URL` | Pi adapter | HTTP-адрес bridge. Пользовательский адрес отключает стандартный автозапуск. |
| `CHROME_AGENT_BRIDGE_TIMEOUT_MS` | Pi adapter | Базовый таймаут запроса, по умолчанию 23 000 мс. |
| `CHROME_AGENT_BRIDGE_TOKEN_FILE` | Pi adapter и bridge | Путь к файлу токена. По умолчанию `~/.pi/agent/chrome-network-inspector/bridge-token`. |
| `CHROME_AGENT_BRIDGE_TOKEN` | Pi adapter и bridge | Явный токен вместо файла. Для pairing используйте то же значение в Chrome. |
| `CHROME_AGENT_HTTP_PORT`, `CHROME_AGENT_WS_PORT` | Bridge | Порты ручного запуска. Клиенты по умолчанию используют стандартные адреса. |
| `CHROME_AGENT_EXTENSION_ORIGIN` | Bridge | Дополнительное ограничение WebSocket одним origin вида `chrome-extension://<extension-id>`. |

Для совместной работы штатных компонентов оставьте стандартные порты. При смене WebSocket-порта понадобится согласовать URL и CSP расширения с bridge. Пустой файл токена с существующим путём приводит к ошибке чтения. При обычном pairing используйте созданный bridge или адаптером токен из файла.

## Аутентификация и маршрутизация v5

- HTTP принимает `Authorization: Bearer <token>` и проверяет loopback Host и Origin. Запросы к конкретному профилю передают `browserId` в query либо, для POST, в JSON. При одном подключении bridge может выбрать его автоматически. При нескольких подключениях профиль указывают явно.
- `X-Pi-Client-Id` обязателен для snapshots, сетевых операций и control routes. Он используется для привязки данных и leases к Pi-сессии.
- Chrome открывает WebSocket с origin расширения. Первое сообщение `AUTH` содержит `protocolVersion: 5`, токен, `extensionId` и объект `browser` с `browserId`. Bridge проверяет соответствие origin, токен и версию. Повторное подключение заменяет только сокет этого профиля.
- WebSocket поддерживает heartbeat и reconnect. Операции или ошибки сопоставляются с ожидающим запросом по ID. Константы и типы находятся в [`extension/protocol/`](../extension/protocol).

## HTTP-маршруты

HTTP API обслуживает локальный адаптер. Для работы через Pi используйте [его инструменты](../README.md#инструменты-pi-11-компактных-инструментов).

| Группа | Методы и маршруты |
| --- | --- |
| Состояние | `GET /status`, `GET /browsers` |
| Чтение | `GET /tabs`, `GET /tab/text`, `GET /tab/images`, `GET /tab/image`, `GET /tab/screenshot` |
| Сетевой capture | `POST /network/start`, `GET /network/status`, `GET /network/requests`, `GET /network/exchange`, `POST /network/stop` |
| Вкладки | `POST /tabs/open`, `/tabs/navigate`, `/tabs/reload`, `/tabs/history`, `/tabs/activate`, `/tabs/update`, `/tabs/close`, `/tabs/lock`, `/tabs/unlock` |
| Страница | `POST /tab/interact` |
| Окна | `GET /windows`, `POST /windows/open`, `POST /windows/focus`, `POST /windows/close` |
| Освобождение сессии | `POST /session/release` |

`/tab/text` принимает `tabId`, `snapshotId`, `offset` и `maxChars`. Для `/tab/image` используйте `frameId` и `index` из выдачи `/tab/images`. Сеть принимает опциональный `tabId`, `/network/requests` поддерживает фильтры, а `/network/exchange` требует ID запроса. Точные параметры описаны в [`routes/`](routes). Ошибка возвращается с `errorCode` и HTTP-статусом из [`errors.js`](../extension/protocol/errors.js).

Bridge логирует служебные данные запросов. Буфер сетевых событий и redaction принадлежат Chrome extension. Токен предоставляет доступ к локальному API, поэтому держите endpoints на loopback и не передавайте токен в тикеты или логи.
