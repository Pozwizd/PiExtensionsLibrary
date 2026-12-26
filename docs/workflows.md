# Практические сценарии

[К README](../README.md) · [К установке](setup.md) · [К инструментам Inspector](../chrome-network-inspector/README.md#инструменты-pi-11-компактных-инструментов)

## Поднять тестовую страницу

Для упражнений Inspector понадобится пустая папка и Python 3. Сохраните в ней `index.html` и `status.json` с содержимым ниже. Сервер раздаёт файлы из текущей папки, поэтому запускайте его именно там.

**`index.html`**

```html
<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<title>Inspector QA</title>
<h1>Inspector QA</h1>
<label for="ticket">Номер заявки</label>
<input id="ticket" type="text">
<button type="button" id="check">Проверить</button>
<p role="status" id="result"></p>
<script>
  document.querySelector('#check').addEventListener('click', async () => {
    const ticket = document.querySelector('#ticket').value.trim();
    if (!ticket) {
      document.querySelector('#result').textContent = 'Введите номер заявки';
      return;
    }
    const response = await fetch('/status.json', { cache: 'no-store' });
    const { status } = await response.json();
    document.querySelector('#result').textContent = `${ticket}: ${status}`;
  });
</script>
</html>
```

**`status.json`**

```json
{"status":"ready"}
```

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

На Windows ту же команду можно запустить через `py -3` вместо `python3`. В профиле Chrome с подключённым Inspector откройте `http://127.0.0.1:8080/`. Если включён **Allowlist**, добавьте `http://127.0.0.1:8080` в список разрешённых origins. В Pi выполните `/browser` и выберите эту вкладку. В следующих примерах `17`, `@e1`, `@e2` и `req-1` обозначают ID из ответов инструментов. Подставляйте значения из своей сессии.

## Проверить HTTP-запрос

Используйте **Только чтение**. Попросите Pi вызвать инструменты с указанными параметрами. Номер заявки и кнопку вводите и нажимайте вручную в Chrome.

| Шаг | Вызов | Ожидаемый результат |
| --- | --- | --- |
| 1 | `get_browser_tab_text` с `{"tabId":17}` | В структурированном тексте есть заголовок `Inspector QA`. |
| 2 | `manage_browser_network` с `{"action":"start","tabId":17}` | Chrome подключает debugger к вкладке. |
| 3 | В Chrome введите `QA-17` и нажмите **Проверить** | На странице появляется `QA-17: ready`. |
| 4 | `manage_browser_network` с `{"action":"requests","tabId":17,"method":"GET","urlContains":"/status.json"}` | В выдаче есть запрос `GET /status.json` со статусом `200`. |
| 5 | `manage_browser_network` с `{"action":"exchange","tabId":17,"id":"req-1","includeBodies":false}` | Видны метаданные запроса и ответа. При проверке JSON на этой странице можно повторить вызов с `includeBodies: true`. |
| 6 | `manage_browser_network` с `{"action":"stop","tabId":17}` | Запись останавливается, Chrome освобождает debugger. |

Для SSE и WebSocket сначала запустите запись, затем инициируйте подключение в той же тестовой вкладке. В `exchange` просматривайте захваченные события SSE или кадры WebSocket. Если записи нет, проверьте `status`, `tabId` и момент начала захвата. [Форматы, очистка данных и ограничения](../chrome-network-inspector/README.md#хранение-и-ограничения)

## Проверить форму и дождаться результата

Обновите тестовую страницу и включите **Полный** режим в popup на время проверки. Сначала проверьте пустую форму. Затем заполните поле фиктивным номером заявки. Для каждого действия со ссылкой `@eN` берите значение из последнего снимка этой вкладки.

| Шаг | Вызов | Ожидаемый результат |
| --- | --- | --- |
| 1 | `get_browser_tab_text` с `{"tabId":17}` | В снимке есть поле **Номер заявки** и кнопка **Проверить**. |
| 2 | `interact_with_page` с `{"tabId":17,"action":"click","ref":"@e2"}` | Текст страницы меняется на `Введите номер заявки`. |
| 3 | Снова `get_browser_tab_text`, затем `interact_with_page` с `{"tabId":17,"action":"fill","ref":"@e1","value":"QA-17"}` | В поле появляется `QA-17`. |
| 4 | Снова `get_browser_tab_text`, затем `interact_with_page` с `{"tabId":17,"action":"click","ref":"@e2"}` | Страница запрашивает `status.json`. |
| 5 | `interact_with_page` с `{"tabId":17,"action":"wait","condition":"text","text":"QA-17: ready","timeoutMs":5000}` | Текст результата обнаружен до таймаута. |

По завершении верните профиль в **Только чтение**. При `STALE_ELEMENT_REF` или `SNAPSHOT_EXPIRED` перечитайте вкладку и заново определите элемент. `snapshotId` при вызове `interact_with_page` позволяет дополнительно привязать действие к конкретному снимку.

## Продолжить записанную сессию Pi в Stage

1. Откройте терминальный Pi из папки проекта. Дайте сессии имя через `/name`, затем выполните короткий запрос с настроенной моделью, чтобы Pi записал сессию на диск.
2. Завершите терминальную сессию. Запустите Stage с тем же `cwd` и теми же настройками хранилища. Если запускаете из клона, [укажите `STAGE_CWD`](setup.md#запуск-stage-для-выбранной-папки).
3. В Stage выполните `/resume`, выберите сохранённую сессию и подтвердите, что пишущая консоль закрыта. Проверьте, что история отображается и `/tree` открывает её дерево.
4. Чтобы продолжить работу из терминала, завершите Stage через `Ctrl+C`, запустите Pi в той же папке и выберите сессию через `/resume`.

Stage и Pi используют общие JSONL-файлы. Для каждого файла держите ровно один пишущий процесс. Если ожидаемой сессии нет, проверьте рабочую папку и приоритет настроек хранилища. [Жизненный цикл сессий Stage](../pi-stage/README.md#сессии-и-безопасность)
