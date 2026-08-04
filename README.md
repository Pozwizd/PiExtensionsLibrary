# Pi Extensions Library

Canonical local pi package for extensions maintained on this machine.

## Extensions

- `extensions/chrome-active-tab-text.ts` — active Chrome tab text/image/screenshot inspection and explicit HTTP/SSE/WebSocket network capture through the loopback bridge.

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

Local-path packages are loaded directly without copying. Updates in this repository become active after `/reload` or the next pi start.

The Chrome bridge lives at:

```text
C:\Users\Admin\IdeaProjects\ChromeExtensionsLibrary
```

Default endpoint: `http://127.0.0.1:17374`.

## Add another extension

Place a `.ts` or `.js` module in `extensions/`. The package manifest discovers the directory automatically.

Extensions execute with full local permissions. Review changes before reloading.
