# Cursor

Скопируй [.cursor/mcp.json](.cursor/mcp.json) в корень репозитория или в `~/.cursor/mcp.json` — для всех проектов.

- Переменная названа `MESH_AUTH`, а не `MESH_TOKEN`: по [сообщению на форуме Cursor](https://forum.cursor.com/t/env-name-in-mcp-json-is-not-resolved-when-name-ends-in-token-or-key/179948), в Agents Window не подставляются переменные с именами на `_TOKEN`, `_KEY` и `_SECRET` (декабрь 2026).
- Синтаксис — `${env:ИМЯ}`. `envFile` для серверов по URL не работает.
- Проверка: в настройках Cursor, раздел MCP, у `agent-mesh` видны 7 инструментов `mesh_*`.
- Если Cursor обрывает долгие вызовы, попроси агента вызывать `mesh_wait(timeout_sec=50)`.
