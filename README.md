# Pi Extensions Library

Canonical local pi package for extensions maintained on this machine.

## Products

### Chrome Active Tab Inspector

`chrome-network-inspector/` — единый продукт для управляемого анализа и контроля вкладок/окон Chrome из pi (Bridge Protocol v5).

Он состоит из трёх модульных слоёв:

```text
chrome-network-inspector/
├── index.ts       # тонкая точка входа pi extension
├── adapter/       # автозапуск bridge, HTTP-клиент, выбор контекста и инструменты pi
├── bridge/        # модульный loopback HTTP/WebSocket bridge (Protocol v5)
├── extension/     # модульное Chrome MV3 extension (protocol, core, transport, inspection, injected, control, network + popup.html/popup.js)
├── test/          # unit-тесты pi adapter
└── README.md      # установка, архитектура, безопасность и эксплуатация
```

Поток данных:

```text
pi session (TUI / pi-stage) → pi adapter → authenticated browser router (v5) → browserId-routed WebSocket → selected browser profile → selected / managed tab
```

Поддерживаются 11 компактных инструментов Pi (`get_browser_tab_text` с `@eN`-ссылками, `interact_with_page`, `manage_browser_network`, `manage_browser_tab` / `manage_browser_window` с `settleMs` и др.), режимы доступа `off`, `read-only` (по умолчанию при включении и миграции), `tab-control` (управление вкладками и окнами) и `full-control` (Tier 2 взаимодействие со страницей: клики, ввод текста, select, клавиши, прокрутка и ожидание DOM), политика Protected Origins / Allowlist, блокировка опасных схем и чувствительных полей, SSRF-защита, подтверждение закрытия чужих/закреплённых вкладок (`TAB_CLOSE_PROTECTED`), multi-session tab leases и группировка вкладок `Pi · <id>`. Команда `/browser` работает как в терминальном TUI pi, так и в веб-интерфейсе `pi-stage`.

Подробное описание: [`chrome-network-inspector/README.md`](chrome-network-inspector/README.md).

### Stage

`pi-stage/` — самостоятельный локальный веб-интерфейс Pi на Angular: чат, траектория инструментов, контекст, дерево и веб-диалоги расширений.

Запуск `npm run stage` поднимает отдельный хост с Pi SDK. Он владеет собственной сессией и не управляет уже открытой консолью.

Подробное описание: [`pi-stage/README.md`](pi-stage/README.md).

## Connect to a project

Add the package to the target project's `.pi/settings.json`:

```json
{
  "packages": [
    "C:/Users/Admin/IdeaProjects/PiExtensionsLibrary"
  ]
}
```

Alternatively install it through pi:

```bash
pi install -l C:/Users/Admin/IdeaProjects/PiExtensionsLibrary
```

Local-path packages are loaded directly without copying. Updates become active after `/reload` or the next pi start.

## Quick start for Chrome Active Tab Inspector

Install package dependencies:

```bash
npm install
```

Bridge запускается автоматически при старте pi-сессии или первом browser-tool вызове; держать отдельный терминал не требуется.

Load this directory through `chrome://extensions` → **Load unpacked**:

```text
C:\Users\Admin\IdeaProjects\PiExtensionsLibrary\chrome-network-inspector\extension
```

Reload pi, вызовите `get_agent_access_status`, затем один раз вставьте токен из `~/.pi/agent/chrome-network-inspector/bridge-token` в popup каждого нужного браузерного профиля, задайте профилю понятное имя и выберите режим доступа (`read-only` для чтения/сети, `tab-control` для управления вкладками и окнами или `full-control` / «Полный» для взаимодействия со страницей). Команда `/browser` выбирает профиль и вкладку отдельно для текущей pi-сессии (в TUI и `pi-stage`).

## Quick start for Stage

Из корня репозитория выполните:

```sh
npm run stage
```

Для глобального запуска один раз выполните `npm link --ignore-scripts --legacy-peer-deps` из этого репозитория. После этого команда `pi-stage` доступна из любой папки проекта и использует её как рабочую.

Хост открывает браузер и выводит URL с токеном. API без токена отвечает 401 (запросы фронтенда используют `Authorization: Bearer`). Сессии совместимы с консолью и хранятся в `~/.pi/agent/sessions/<encoded-cwd>/`; не продолжайте одну сессию одновременно в двух интерфейсах; остановка — `Ctrl+C` в терминале запуска. При изменении Angular-фронтенда: `npm ci --prefix pi-stage/frontend`, затем `npm run build --prefix pi-stage/frontend`.

## Tests & Verification

```bash
npm test
npm run test:bridge
npm run test:extension
npm run test:adapter
npm run test:stage
npm run typecheck
npm run build --prefix pi-stage/frontend
```

## Add another extension

Add a new extension entry and include it explicitly in the root `package.json` under `pi.extensions`. Explicit entries prevent support JavaScript files belonging to browser or bridge modules from being interpreted as pi extensions.

Extensions execute with full local permissions. Review changes before reloading.
