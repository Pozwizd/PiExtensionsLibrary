# Pi Stage + Chrome Active Tab Inspector (`pi-stage`)

> **Русская версия документации.** [English README](README.md)

Единый пакет для [`pi`](https://pi.dev) («в одном флаконе»), объединяющий два тесно интегрированных продукта:
- **Stage Web Cockpit (`pi-stage/`)** — локальный веб-интерфейс для Pi SDK-сессий (3-панельный кокпит, чат, траектория инструментов, контекст, дерево сессий, `/settings`, `/login`, `/logout` и веб-диалоги расширений).
- **Chrome Active Tab Inspector & Controller (`chrome-network-inspector/`)** — управляемый анализ и контроль вкладок, окон, сети и DOM в уже открытом профиле Chrome (Bridge Protocol v5).

Оба модуля сразу работают вместе: команда `/browser` и диалоги подтверждения `TAB_CLOSE_PROTECTED` открываются как в терминальном TUI, так и в модальных веб-диалогах `pi-stage`.

---

## Быстрая установка

Установите пакет в Pi одной командой (из npm или напрямую из GitHub):

```bash
pi install npm:pi-stage
```

Или через Git:

```bash
pi install git:github.com/Pozwizd/PiExtensionsLibrary
```

Опционально — глобальная CLI-команда `pi-stage` для запуска веб-кокпита из любой папки:

```bash
npm install -g pi-stage
# либо без глобальной установки:
npx pi-stage
```

---

## Подключение Chrome за 30 секунд (`/browser setup`)

Мост (`127.0.0.1:17374`) запускается автоматически при старте сессии Pi или первом вызове браузерного инструмента — отдельный терминал не нужен.

1. В Pi выполните:
   ```text
   /browser setup
   ```
   Команда запустит bridge, создаст/прочитает токен в `~/.pi/agent/chrome-network-inspector/bridge-token`, скопирует актуальные файлы MV3-расширения в постоянный каталог `~/.pi/agent/chrome-network-inspector/extension` и выведет путь и токен в чат.
2. Откройте `chrome://extensions`, включите **Developer mode**, нажмите **Load unpacked** и выберите показанный каталог `~/.pi/agent/chrome-network-inspector/extension`.
3. Откройте popup расширения в Chrome, задайте имя профиля (например `Chrome — Работа`), вставьте **Pairing Token** и выберите режим доступа:
   - `read-only` (по умолчанию) — чтение вкладок, текста (`@eN`), скриншотов, изображений и сети;
   - `tab-control` — + открытие, закрытие, навигация и группировка вкладок/окон (`Pi · <id>`);
   - `full-control` («Полный») — + Tier 2 взаимодействие со страницей через `interact_with_page` (`click`, `fill`, `select`, `press_key`, `scroll`, `wait`).
4. Выполните `/browser` в Pi (или в `pi-stage`), чтобы выбрать профиль и вкладку для текущей сессии.

Подробности безопасности, Protected Origins / Allowlist и описание всех 11 инструментов: [`chrome-network-inspector/README.md`](chrome-network-inspector/README.md).

---

## Запуск Stage Web Cockpit

Запустите веб-кокпит для текущего проекта одним из способов:

1. **Прямо из Pi TUI:**
   ```text
   /stage open
   ```
   Для проверки статуса или остановки: `/stage` (или `/stage status`) и `/stage stop`.
2. **Из любого каталога проекта в терминале:**
   ```bash
   npx pi-stage
   # или после npm install -g pi-stage:
   pi-stage
   ```

Веб-сервер слушает только `127.0.0.1` и защищён одноразовым Bearer-токеном. Сессии хранятся в общем формате Pi (`~/.pi/agent/sessions/<encoded-cwd>/`), не продолжайте одну и ту же сессию одновременно в консоли и в Stage.

Подробное описание архитектуры, команд и ограничений Stage: [`pi-stage/README.md`](pi-stage/README.md).

Подробные руководства: [Архитектура](docs/architecture.md) · [Установка и диагностика](docs/setup.md) · [Практические сценарии](docs/workflows.md) · [Анализ автономности агента и расхода токенов](docs/agent-autonomy.md).

---

## Локальная разработка и проверки

```bash
git clone https://github.com/Pozwizd/PiExtensionsLibrary.git
cd PiExtensionsLibrary
npm install
pi install -l .

npm test
npm run test:bridge
npm run test:extension
npm run test:adapter
npm run test:stage
npm run typecheck
npm run pack:check
```

При изменении исходников Angular-фронтенда в `pi-stage/frontend/`:

```bash
npm ci --prefix pi-stage/frontend
npm run build --prefix pi-stage/frontend
```
