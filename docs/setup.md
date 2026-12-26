# Установка и диагностика

[К README](../README.md) · [К архитектуре](architecture.md)

## Подготовка окружения

1. Установите [Pi](https://docs.pi.dev/latest/quickstart) и проверьте `pi --version`, `node --version` и `npm --version` в том терминале, из которого будете запускать проект.
2. Для быстрой установки готового пакета выполните `pi install npm:pi-stage` (или `pi install git:github.com/Pozwizd/PiExtensionsLibrary`). Для работы из исходников склонируйте репозиторий и запустите `npm install --ignore-scripts --no-package-lock` в его корне. Корневой lock-файл фиксирует `ws` и не включает Pi и TypeBox, объявленные как peer-зависимости. С npm 11 обычный `npm ci` в свежем клоне может падать с `EUSAGE`. У Angular свой lock-файл. Команда `npm ci --prefix pi-stage/frontend` нужна для сборки и проверки типов.
3. Для чата настройте модель в Pi через `/login` или предусмотренный провайдером способ. Проверка UI и статуса bridge сама по себе не требует вызова модели.

### Подключение пакета к проекту

Из папки проекта выполните `pi install -l "/absolute/path/to/PiExtensionsLibrary"` или добавьте этот путь в массив `packages` файла проекта `.pi/settings.json`. Сохраните уже существующие записи массива.

```json
{
  "packages": ["C:/dev/PiExtensionsLibrary"]
}
```

Pi загружает проектные ресурсы после подтверждения доверия к проекту. Проверьте запись командой `pi list` и выполните `/reload` или перезапустите Pi. Для удаления записи из проекта используйте `pi remove -l` с тем же путём. Код загружается из клона, поэтому его перемещение требует обновления пути. [Пакеты Pi](https://docs.pi.dev/latest/packages) · [Параметры CLI](https://docs.pi.dev/latest/cli)

### Запуск Stage для выбранной папки

Выполняйте команды из клона. Укажите существующую папку целевого проекта.

**PowerShell**

```powershell
$env:STAGE_CWD = 'C:/dev/my-project'
$env:STAGE_OPEN = '0'
npm run stage
```

**Bash**

```bash
STAGE_CWD="/path/to/my-project" STAGE_OPEN=0 npm run stage
```

`STAGE_OPEN=0` оставляет открытие браузера вам. В PowerShell переменные сохраняются в текущем окне до закрытия или удаления через `Remove-Item Env:STAGE_CWD, Env:STAGE_OPEN`.

### Поиск Pi SDK

Stage ищет текущий релиз из штатного установщика Pi и несколько типовых каталогов глобального npm. Рабочая команда `pi` в `PATH` сама по себе не гарантирует обнаружение SDK. Для NVM, нестандартного npm prefix или локального Pi укажите полное имя файла `dist/bundle/cli.js` через `PI_CLI`. Stage использует его расположение, чтобы импортировать `dist/index.js` из той же установки.

Если корневая команда установки уже подтянула Pi как peer-зависимость, укажите путь к SDK из клона. Выполните пример из корня репозитория после установки зависимостей.

**PowerShell**

```powershell
$env:PI_CLI = (Resolve-Path './node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js').Path
npm run stage
```

**Bash**

```bash
PI_CLI="$PWD/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" npm run stage
```

Если Stage и консоль должны использовать одну версию Pi, укажите `PI_CLI` из той же установки, с которой запускаете консоль. Для глобального npm путь к каталогу пакетов показывает `npm root -g`. Поиск путей реализован в [sdk-utils.mjs](../pi-stage/sdk-utils.mjs).

## Проверка после установки

### Inspector

Путь к файлу pairing по умолчанию на Windows — `%USERPROFILE%\.pi\agent\chrome-network-inspector\bridge-token`, на macOS и Linux — `~/.pi/agent/chrome-network-inspector/bridge-token`. При `CHROME_AGENT_BRIDGE_TOKEN_FILE` используйте заданный путь. Если установлен `CHROME_AGENT_BRIDGE_TOKEN`, значение берётся из него. Вставляйте токен в popup расширения.

1. Выполните в Pi команду `/browser setup` — она запустит bridge, создаст pairing-токен и скопирует файлы MV3-расширения в стабильный каталог `~/.pi/agent/chrome-network-inspector/extension` для `Load unpacked` в `chrome://extensions`. Откройте HTTP(S)-страницу в профиле с установленным расширением, сохранённым токеном и режимом **Только чтение**.
2. В Pi запросите `get_agent_access_status`. В ответе должны быть **Protocol v5** и профиль с нужным именем. В режиме `off` профиль может быть подключён, но недоступен для чтения.
3. Введите `/browser`, выберите этот профиль и вкладку. Попросите Pi вызвать `get_browser_tab_text` и проверить заголовок.
4. Для проверки записи сети используйте [сценарий с тестовой страницей](workflows.md#проверить-http-запрос).

### Stage

1. Запустите Stage и откройте полный адрес из терминала. Дождитесь строки `Stage agent ready (SDK)`.
2. Проверьте рабочую папку в интерфейсе и откройте `/model` или `/settings`.
3. Если Inspector добавлен к этому проекту, откройте `/browser`. Выбор профиля и вкладки должен открыться в веб-диалоге.
4. Нажмите `Ctrl+C` в терминале запуска, чтобы завершить SDK-сессию и освободить блокировку Stage.

## Что делать при ошибке

| Симптом | Что проверить |
| --- | --- |
| `/browser` отсутствует | Запустите Pi или Stage в нужной папке, проверьте `packages` и доверие к проекту. В TUI выполните `/reload`, для Stage перезапустите хост. |
| Bridge недоступен или профиль не появляется | Откройте popup нужного профиля, проверьте сохранённый токен и статус расширения. После сна service worker открытие popup инициирует переподключение. Проверьте, что локальные порты `17373` и `17374` свободны или заняты нужным bridge. |
| `BRIDGE_AUTH_FAILED` или `BRIDGE_TOKEN_FILE_INVALID` | Сверьте источник токена в adapter и bridge. Переменная `CHROME_AGENT_BRIDGE_TOKEN` имеет приоритет над файлом. Если bridge запущен с другим значением, перезапустите его с актуальным и сохраните этот же токен в popup профиля. |
| `BRIDGE_UPDATE_REQUIRED` или `BROWSER_UPDATE_REQUIRED` | Обновите все части из одного клона: перезагрузите расширение, перезапустите Pi или Stage и убедитесь, что используется bridge Protocol v5. При ручном запуске остановите старый экземпляр в его терминале. |
| Список вкладок пуст или `ORIGIN_BLOCKED` | Убедитесь, что выбран нужный профиль, доступ включён, вкладка открыта на HTTP(S) и политика профиля разрешает её origin. |
| `SELECTED_TAB_NOT_ACTIVE` | Активируйте нужную вкладку в её окне и повторите снимок. Текст можно читать и из фоновой вкладки. |
| Capture не стартует с открытым DevTools | Закройте DevTools на той же вкладке и повторите попытку. Для одной вкладки Chrome может предоставить debugger только одному клиенту. |
| `NETWORK_CAPTURE_OWNED` или `TAB_LOCKED_BY_OTHER_SESSION` | Остановите capture или освободите lease в сессии-владельце. Для независимой проверки выберите другую вкладку. |
| `PI_CLI_NOT_FOUND` | Проверьте установку Pi и [укажите `PI_CLI`](#поиск-pi-sdk) с полным путём к `dist/bundle/cli.js`. |
| `STAGE_AUTH_REQUIRED` | Откройте полный адрес текущего процесса, включая `/t/<token>/`. Каждый запуск создаёт новый токен. |
| `STAGE_STORE_IN_USE` | Остановите другой Stage для этого каталога. После аварийного завершения проверьте PID в `.stage-owner.json`; удалите файл только если убедились, что процесс больше не работает. |
| `SESSION_OUTSIDE_STORE` или `SESSION_PROJECT_MISMATCH` | Проверьте `STAGE_CWD`, каталог сессий и путь `STAGE_SESSION`. Stage принимает JSONL из выбранного хранилища, принадлежащий текущему проекту. |
| История Stage пуста | Проверьте рабочую папку и `PI_CODING_AGENT_SESSION_DIR` / `sessionDir`. Новая сессия появляется в списке после записи на диск. |
| Сборка не стартует из-за Node или нет `ng` | Сверьте Node с [таблицей Angular 19.2](https://angular.dev/reference/versions), затем установите зависимости в `pi-stage/frontend`. |

## Обновление

1. Обновите клон. Если изменились зависимости, повторите установку. Для изменений исходников Stage выполните `npm ci --prefix pi-stage/frontend` и `npm run build --prefix pi-stage/frontend`.
2. Для Inspector нажмите **Reload** у распакованного расширения в каждом используемом профиле. Перезагрузите Pi или перезапустите Stage. Если bridge запущен вручную, перезапустите его из обновлённого клона.
3. Проверьте номер протокола через `get_agent_access_status` и откройте `/browser`. При сохранённом pairing прежний токен обычно продолжает работать.
