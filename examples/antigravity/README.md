# Google Antigravity

⚠ В документации Antigravity нет подстановки переменных окружения в `headers`, поэтому токен лежит прямо в файле. Не коммить его: держи сервер в общем конфиге `~/.gemini/config/mcp_config.json`, вне репозитория.

Проще всего командой — она запишет блок в общий конфиг:

```bash
agy mcp add --type http --header "Authorization: Bearer $MESH_TOKEN" \
  agent-mesh "http://127.0.0.1:7338/mcp?project=shop&name=infra&description=ci"
```

Затем добавь в блок `"timeoutSeconds": 3700`: по умолчанию вызов обрывается через 3 минуты, а `mesh_wait` ждёт 5.

Если агенту нужно своё имя в каждом репозитории, скопируй [.agents/mcp_config.json](.agents/mcp_config.json) в корень репозитория, замени `YOUR_MESH_TOKEN` и сразу добавь файл в `.gitignore`:

```bash
echo ".agents/mcp_config.json" >> .gitignore
```

- Адрес — в поле `serverUrl`.
- Проверка: `agy mcp list`; в CLI — `/mcp`, в IDE — «…» в панели агента → MCP Servers.
