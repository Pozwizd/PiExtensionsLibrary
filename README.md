# Pi Extensions Library

Canonical local pi package for extensions maintained on this machine.

## Products

### Chrome Active Tab Inspector

`chrome-network-inspector/` — единый продукт для управляемого анализа активной вкладки Chrome из pi.

Он состоит из трёх модулей:

```text
chrome-network-inspector/
├── index.ts       # pi adapter и browser tools
├── bridge/        # loopback HTTP/WebSocket bridge
├── extension/     # Chrome MV3 extension
└── README.md      # установка, архитектура и эксплуатация
```

Поток данных:

```text
pi session → pi extension → authenticated browser router → browserId-routed WebSocket → selected browser profile → selected tab
```

Подробное описание: [`chrome-network-inspector/README.md`](chrome-network-inspector/README.md).

### Stage

`pi-stage/` — локальный веб-пульт текущей pi-сессии: траектория tool-вызовов, инспектор контекста и отправка промпта из браузера.

Команда `/web` поднимает loopback-сервер с одноразовым токеном. Это не второй агент.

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

Reload pi, вызовите `get_agent_access_status`, затем один раз вставьте токен из `~/.pi/agent/chrome-network-inspector/bridge-token` в popup каждого нужного браузерного профиля, задайте профилю понятное имя и включите agent access. Команда `/browser` выбирает профиль и вкладку отдельно для текущей pi-сессии.

## Quick start for Stage

После `/reload` в pi выполните:

```text
/web
```

Браузер откроет `http://127.0.0.1:31415/?token=...`. Без токена API отвечает 401. Остановка: `/stage-stop`.

## Add another extension

Add a new extension entry and include it explicitly in the root `package.json` under `pi.extensions`. Explicit entries prevent support JavaScript files belonging to browser or bridge modules from being interpreted as pi extensions.

Extensions execute with full local permissions. Review changes before reloading.
