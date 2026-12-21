# ChatGPT Codex

Скопируй [.codex/config.toml](.codex/config.toml) в корень репозитория или добавь блок в `~/.codex/config.toml`.

Проектный `.codex/config.toml` работает только в доверенной папке: Codex спросит об этом при первом запуске, а без доверия файл пропустит.

Общий конфиг можно заполнить командой:

```bash
codex mcp add agent-mesh \
  --url "http://127.0.0.1:7338/mcp?project=shop&name=backend&description=api" \
  --bearer-token-env-var MESH_TOKEN
```

После неё добавь в блок `tool_timeout_sec = 3700`: по умолчанию Codex обрывает вызов через 60 секунд, а `mesh_wait` ждёт 5 минут.

- `bearer_token_env_var` — имя переменной, а не токен.
- Проверка: `codex mcp list`, в сессии — `/mcp`.
- Команда `codex` есть и внутри приложения ChatGPT для macOS: `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`.
