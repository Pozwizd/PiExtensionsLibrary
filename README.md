# Pi Extensions Library

Локальные инструменты для [Pi Coding Agent](https://pi.dev/). Chrome Active Tab Inspector даёт Pi доступ к выбранной вкладке Chromium-браузера: можно читать страницу, проверять сетевые запросы и, с разрешения пользователя, управлять вкладкой. Stage запускает отдельный веб-интерфейс для работы с Pi-сессиями.

| Продукт | Что можно делать | Где читать дальше |
| --- | --- | --- |
| **Chrome Active Tab Inspector** | Выбрать профиль и вкладку через `/browser`, прочитать DOM, сделать снимок видимой области, посмотреть HTTP/SSE/WebSocket, воспроизвести шаги на тестовой странице. | [Установка, инструменты и сценарии](chrome-network-inspector/README.md) |
| **Stage** | Вести чат с агентом, просматривать вызовы инструментов и дерево сессии, открывать историю проекта и отвечать на диалоги расширений из браузера. | [Команды, сессии и настройки](pi-stage/README.md) |

Inspector работает в терминальном Pi и в Stage. Для одного лишь Stage установка Chrome-расширения не требуется.

## Быстрый старт

Понадобятся Git, npm и установленный Pi. Node.js **22.x начиная с 22.19** подходит для установки Pi через npm и сборки Angular 19. Inspector требует **Chrome 116+** или совместимый Chromium-браузер. Для отправки сообщений модели настройте провайдера в Pi. [Установка Pi](https://docs.pi.dev/latest/quickstart) · [Таблица совместимости Angular](https://angular.dev/reference/versions)

```bash
git clone https://github.com/Pozwizd/PiExtensionsLibrary.git
cd PiExtensionsLibrary
npm install --ignore-scripts --no-package-lock
```

### Запустить Stage

```bash
npm run stage
```

Хост запускает Pi SDK в рабочей папке репозитория и создаёт новую сессию. Откройте полный локальный адрес из терминала. После строки `Stage agent ready (SDK)` можно открыть `/settings` даже без настроенной модели. Готовая сборка интерфейса уже в репозитории.

Для другой рабочей папки задайте [`STAGE_CWD`](docs/setup.md#запуск-stage-для-выбранной-папки) или используйте [команду `pi-stage`](pi-stage/README.md#глобальная-команда) из этой папки. При `PI_CLI_NOT_FOUND` укажите [явный путь к Pi SDK](docs/setup.md#поиск-pi-sdk). Чтобы остановить хост, нажмите `Ctrl+C`.

### Подключить Inspector

1. В папке целевого проекта добавьте локальный пакет командой `pi install -l "/absolute/path/to/PiExtensionsLibrary"`. На Windows можно указать путь вида `C:/dev/PiExtensionsLibrary`. Затем запустите Pi или выполните `/reload` в уже открытом Pi.
2. В нужном профиле Chrome откройте `chrome://extensions`, включите **Developer mode** и через **Load unpacked** выберите `chrome-network-inspector/extension` внутри клона. [Установка распакованных расширений Chrome](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)
3. Дождитесь автозапуска bridge при открытии сессии или попросите Pi вызвать `get_agent_access_status`. Вставьте токен из файла `~/.pi/agent/chrome-network-inspector/bridge-token` в popup расширения и сохраните его. [Где найти файл на Windows и Linux](docs/setup.md#проверка-после-установки)
4. Выберите **Только чтение** и откройте обычную HTTP(S)-страницу. В Pi введите `/browser`, выберите профиль и вкладку. Первый запрос можно сформулировать так: «Прочитай заголовки выбранной вкладки».

Для каждого браузерного профиля загрузка расширения и pairing выполняются отдельно. Если расширение добавлено для проекта через `pi install -l`, запускайте Stage с рабочей папкой этого же проекта. [Режимы доступа и диагностика](chrome-network-inspector/README.md)

## Документация

| Раздел | Содержание |
| --- | --- |
| [Установка и диагностика](docs/setup.md) | Настройка проекта, Windows и Bash, обновление, типовые ошибки. |
| [Практические сценарии](docs/workflows.md) | Проверить HTTP-запрос и форму в Inspector, передать сессию из Pi TUI в Stage. |
| [Архитектура и разработка](docs/architecture.md) | Потоки данных, ответственность модулей, хранилища, тесты и добавление расширения. |
| [Автономность агента и расход токенов](docs/agent-autonomy.md) | Анализ Inspector и Stage, предложения по проверке действий и восстановлению задач, сценарии измерения. |
| [Loopback Bridge](chrome-network-inspector/bridge/README.md) | Protocol v5, HTTP и WebSocket, переменные окружения. |
| [Chrome MV3](chrome-network-inspector/extension/README.md) | Разрешения браузера, popup, состояние профиля и service worker. |
| [Stage frontend](pi-stage/frontend/README.md) | Сборка Angular и обновление встроенной страницы. |

## Проверки

```bash
npm test
npm ci --prefix pi-stage/frontend
npm run typecheck
npm run build --prefix pi-stage/frontend
```

`npm test` запускает наборы bridge, Chrome extension, Pi adapter и Stage. Интеграции Stage с установленным SDK и headless Chrome запускаются [отдельно](pi-stage/README.md#проверки).

Для полного `npm test` проверен Node.js 24. На Node.js 22 часть тестов MV3 может завершиться с `cancelledByParent`. Для Angular 19 используйте Node.js 22.x. [Проверки при разработке](docs/architecture.md#проверки-при-разработке)
