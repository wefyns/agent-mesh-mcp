# Инструкция для AI-агентов

## Если тебя попросили поставить или подключить agent-mesh

1. В корне репозитория: `npm install && npm test`. Все тесты должны пройти.
2. Запустить сервер: `node bin/agent-mesh.js start`. Это долгоживущий процесс, держи его в отдельной вкладке терминала или в systemd/docker ([docs/DEPLOY.md](docs/DEPLOY.md)). Агенты на других машинах: `MESH_TOKEN=$(node bin/agent-mesh.js token) node bin/agent-mesh.js start --host 0.0.0.0` или через reverse proxy.
3. Подключить агента по URL `http(s)://<сервер>:7338/mcp?project=<id>&name=<имя>` с заголовком `Authorization: Bearer <токен>`. Проект создаётся сам при подключении; без `project` — общий `main`. Готовые конфиги для Claude Code, Codex, Cursor и Antigravity — в [examples/](examples/). Изменение конфига клиента — это изменение настроек человека: покажи, что пишешь, и спроси разрешения. Токен не коммить: только через переменную окружения.
4. Проверить: `curl <сервер>/health`, затем в клиенте вызвать `mesh_status`.

## Если тебя попросили работать через agent-mesh

Следуй разделу [«Инструкция для агента»](README.md#инструкция-для-агента) в README. Сервер отдаёт её и сам, при подключении. Коротко: `mesh_join` (если имени нет в URL) → `mesh_wait` → работа → `mesh_send(reply_to=…)` → `mesh_wait` …

## Если тебя попросили доработать agent-mesh

- Код: `src/mesh.js` — ядро (проекты, агенты, доставка, ack), без MCP; `src/mcp-server.js` — инструменты; `src/http.js` — HTTP-сервер, токен, Origin; `src/cli.js` — CLI и `start`; `src/store.js` + `src/lock.js` — файловое хранилище; `src/protocol.js` — тексты для агентов.
- Архитектура и решения — [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Не ломай совместимость `state.json` и `messages.jsonl`: с ними работает запущенный сервер.
- `AGENT_GUIDE` в `src/protocol.js` и раздел README «Инструкция для агента» должны совпадать дословно: это проверяет `test/docs.test.js`.
- Доставка при обрывах связи и двух сессиях с одним именем — `trackRequests` и `isClientAlive` в `src/http.js`, `giveBack` и `repeatDoubtful` в `src/mcp-server.js`; проверяет `test/delivery.test.js`.
- Поменял URL или заголовки подключения — обнови `examples/` (проверяет `test/examples.test.js`).
- Любая правка — с тестом в `test/`. `npm test` должен проходить. `test/restart.test.js` поднимает настоящий процесс сервера и убивает его `kill -9`.
- Зависимости — только `@modelcontextprotocol/sdk` и `zod`, версии зафиксированы.
