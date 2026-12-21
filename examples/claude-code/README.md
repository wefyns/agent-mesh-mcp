# Claude Code

Скопируй [.mcp.json](.mcp.json) в корень репозитория. При первом запуске `claude` спросит, доверять ли серверу из `.mcp.json`, — согласись.

То же для всех проектов сразу, без файла в репозитории:

```bash
claude mcp add --transport http --scope user agent-mesh \
  "http://127.0.0.1:7338/mcp?project=shop&name=frontend&description=web" \
  --header 'Authorization: Bearer ${MESH_TOKEN}'
```

Одинарные кавычки важны: в конфиг запишется имя переменной, а не сам токен.

- `"type": "http"` обязателен.
- `timeout` — лимит одного вызова в миллисекундах, чтобы `mesh_wait` мог ждать до часа.
- Проверка: `claude mcp list` → `agent-mesh … ✔ Connected`, в сессии — `/mcp`.
- Запустить цикл: `/mcp__agent-mesh__loop`.
