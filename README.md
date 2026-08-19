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
pi agent → pi extension → HTTP bridge → WebSocket → Chrome extension → active tab
```

Подробное описание: [`chrome-network-inspector/README.md`](chrome-network-inspector/README.md).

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

Install and start the bridge:

```bash
npm ci --prefix chrome-network-inspector/bridge
npm start --prefix chrome-network-inspector/bridge
```

Load this directory through `chrome://extensions` → **Load unpacked**:

```text
C:\Users\Admin\IdeaProjects\PiExtensionsLibrary\chrome-network-inspector\extension
```

Then enable agent access in the extension popup and reload pi.

## Add another extension

Add a new extension entry and include it explicitly in the root `package.json` under `pi.extensions`. Explicit entries prevent support JavaScript files belonging to browser or bridge modules from being interpreted as pi extensions.

Extensions execute with full local permissions. Review changes before reloading.
