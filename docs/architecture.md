# Архитектура и разработка

[К README](../README.md) · [К установке и диагностике](setup.md)

## Пакет Pi

Корневой [package.json](../package.json) объявляет единый пакет `pi-stage` с двумя точками входа в `pi.extensions`. Pi загружает TypeScript-расширение Inspector и расширение Stage для TUI (`pi-stage/index.ts`), которое показывает виджет и предоставляет команды `/stage open`, `/stage stop` и `/stage status`. Отдельный веб-хост Stage также запускается напрямую через `npx pi-stage`, глобальный `pi-stage` или `npm run stage`. Пакет можно подключить из npm (`pi install npm:pi-stage`), GitHub (`pi install git:github.com/Pozwizd/PiExtensionsLibrary`) или из локального клона (`pi install -l .`).

## Chrome Active Tab Inspector

```mermaid
sequenceDiagram
    participant P as Pi adapter
    participant B as Loopback bridge
    participant E as Chrome MV3
    participant T as Выбранная вкладка
    E->>B: WebSocket AUTH и browserId
    P->>B: HTTP Bearer, browserId, clientId
    B->>E: Команда Protocol v5
    E->>T: Проверка вкладки и операция
    E-->>B: Результат или код ошибки
    B-->>P: HTTP-ответ
```

| Модуль | Ответственность |
| --- | --- |
| [`adapter/`](../chrome-network-inspector/adapter) | Запускает или переиспользует bridge, регистрирует инструменты Pi, хранит выбор профиля и вкладки в сессии, форматирует результаты. |
| [`bridge/`](../chrome-network-inspector/bridge) | Принимает loopback HTTP-запросы, проверяет токен и направляет команды в WebSocket соответствующего профиля. |
| [`extension/core/`](../chrome-network-inspector/extension/core) | Читает настройки профиля, проверяет режим и политику доменов, ведёт leases вкладок, показывает состояние в бейдже. |
| [`extension/inspection/`](../chrome-network-inspector/extension/inspection) и [`extension/injected/`](../chrome-network-inspector/extension/injected) | Строят структурированный снимок страницы, находят изображения и подготавливают действия внутри DOM. |
| [`extension/control/`](../chrome-network-inspector/extension/control) | Выполняет операции над вкладками, окнами и страницей после проверок в расширении. |
| [`extension/network/`](../chrome-network-inspector/extension/network) | Подключает CDP к конкретной вкладке, собирает network events, ограничивает объём буфера и очищает выдачу. |
| [`extension/protocol/`](../chrome-network-inspector/extension/protocol) | Общий источник версии, ограничений, кодов ошибок и типов сообщений для компонентов. |

`browserId` идентифицирует экземпляр расширения в профиле. `tabId` выбирает вкладку в этом профиле. `clientId` идентифицирует текущую сессию Pi для capture, snapshots и вкладочных leases. При ошибке расширение передаёт код по WebSocket, bridge сопоставляет его с HTTP-статусом, адаптер оформляет результат для Pi. Если меняется контракт, сверьте типы, маршруты, адаптер и fixture-тесты обеих сторон.

## Stage

Angular-фронтенд отправляет действия по HTTP и получает обновления по SSE. Хост создаёт Pi SDK-сессию в своём процессе, связывает её с веб-реализацией Extension UI и публикует состояние через hub. Журнал Pi даёт историю и дерево. Новые события SDK обновляют текущий вид и ленту инструментов.

| Файл или папка | Ответственность |
| --- | --- |
| [`cli.mjs`](../pi-stage/cli.mjs), [`host.mjs`](../pi-stage/host.mjs) | CLI, рабочая папка, выбор порта, токен запуска и завершение. |
| [`sdk-agent.mjs`](../pi-stage/sdk-agent.mjs), [`sdk-utils.mjs`](../pi-stage/sdk-utils.mjs) | Поиск установленного SDK, создание и смена сессий, привязка расширений. |
| [`server.mjs`](../pi-stage/server.mjs), [`hub.mjs`](../pi-stage/hub.mjs) | Локальный HTTP/SSE, список сессий и доставка состояния. |
| [`commands.mjs`](../pi-stage/commands.mjs), [`web-ui.mjs`](../pi-stage/web-ui.mjs) | Список и разбор команд, диалоги расширений и уведомления. |
| [`journal.mjs`](../pi-stage/journal.mjs), [`context.mjs`](../pi-stage/context.mjs) | Представление истории и данных о контексте. |
| [`management.mjs`](../pi-stage/management.mjs) | Настройки и жизненный цикл входа провайдера через Pi SDK. |
| [`session-ownership.mjs`](../pi-stage/session-ownership.mjs) | Эксклюзивное владение каталогом между Stage-хостами и проверка путей при resume. |
| [`frontend/`](../pi-stage/frontend), [`web/`](../pi-stage/web) | Исходники Angular и встроенная HTML-сборка, которую раздаёт хост. |

В штатном режиме хоста служебные маршруты включают `GET /health`, `GET /sessions`, `GET /state` и `GET /events`. Операции текущей сессии используют `/sessions/<id>/...`. Например, `GET .../console` возвращает данные панели, `GET .../tree` — дерево, `POST .../prompt` и `POST .../abort` запускают и останавливают работу. Контракт предназначен для встроенного frontend, его клиент находится в [`stage.service.ts`](../pi-stage/frontend/src/app/stage.service.ts).

## Состояние и его срок жизни

| Данные | Где хранятся |
| --- | --- |
| Принадлежность браузера профилю, его название, access mode, политика доменов и pairing | `chrome.storage.local` браузерного профиля. |
| Network capture, текстовые snapshots, leases и аудит Inspector | В памяти service worker расширения. Перезапуск теряет эти данные. В [руководстве Inspector](../chrome-network-inspector/README.md#хранение-и-ограничения) указаны TTL и квоты. |
| Выбранный профиль и вкладка Pi | Записи сессии Pi. При resume используется сохранённый выбор, пока профиль и вкладка доступны. |
| Pairing token bridge | По умолчанию `~/.pi/agent/chrome-network-inspector/bridge-token`. Его используют adapter и bridge. |
| История Stage и терминального Pi | Общий формат JSONL в каталоге проекта, который определяет Pi SDK. Один файл сессии открывайте только в одном пишущем интерфейсе. |
| Токен Stage, текущие веб-диалоги и черновик | Токен живёт до остановки хоста. Диалоги ограничены по времени. Черновик хранится в открытой вкладке. |
| Настройки и аккаунты провайдеров | Штатные хранилища Pi. Stage работает с ними через SDK. |

## Проверки при разработке

| Изменение | Команда из корня |
| --- | --- |
| Bridge, маршрутизация, аутентификация | `npm run test:bridge` |
| Chrome MV3, DOM, CDP, режим доступа | `npm run test:extension` |
| Инструменты Pi, выбор контекста и запуск bridge | `npm run test:adapter` |
| Stage, сервер, диалоги, история и настройки | `npm run test:stage` |
| TypeScript | `npm ci --prefix pi-stage/frontend`, затем `npm run typecheck` |
| Angular frontend | `npm ci --prefix pi-stage/frontend`, затем `npm run build --prefix pi-stage/frontend` |

При изменениях frontend включайте обновлённые файлы из `pi-stage/web/` в тот же коммит. Порядок запуска проверок с настоящим SDK и headless Chrome описан в [руководстве Stage](../pi-stage/README.md#проверки).

На Node.js 22.23.5 часть тестов `extension/test/control.test.mjs` отменяется, когда цикл событий завершается во время ожидания таймера. Для полного `npm test` используйте Node.js 24.x. Для сборки Angular 19 используйте Node.js 22.x.

### Добавить ещё одно расширение Pi

1. Создайте отдельный каталог с TypeScript-точкой входа, экспортирующей функцию инициализации с `ExtensionAPI`.
2. Добавьте её относительный путь в `pi.extensions` в корневом [package.json](../package.json). Перечисляйте только точки входа, чтобы Pi загружал их отдельно от вспомогательных модулей.
3. Перезагрузите Pi или перезапустите Stage. Проверьте регистрацию команд и инструментов. Если расширение использует UI, проверьте его в обоих интерфейсах: Stage поддерживает стандартные диалоги, а произвольные терминальные компоненты требуют отдельной реализации.
4. Добавьте расширение в каталог корневого README и укажите, какие разрешения или зависимости нужны для запуска. Расширения выполняют локальный код с правами процесса Pi.
