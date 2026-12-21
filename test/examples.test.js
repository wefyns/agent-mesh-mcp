import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { parsePreset } from '../src/http.js'

// Конфиги из examples/: читаются, URL понятен серверу, имена агентов разные, настоящих токенов нет.
const read = (file) => fs.readFileSync(new URL(`../examples/${file}`, import.meta.url), 'utf8')
const server = (file) => JSON.parse(read(file)).mcpServers['agent-mesh']

test('примеры конфигов согласованы с сервером', () => {
  const claude = server('claude-code/.mcp.json')
  const cursor = server('cursor/.cursor/mcp.json')
  const antigravity = server('antigravity/.agents/mcp_config.json')
  const codex = read('codex/.codex/config.toml')

  assert.equal(claude.type, 'http')
  assert.equal(claude.headers.Authorization, 'Bearer ${MESH_TOKEN}')
  assert.equal(cursor.headers.Authorization, 'Bearer ${env:MESH_AUTH}')
  assert.equal(antigravity.headers.Authorization, 'Bearer YOUR_MESH_TOKEN')
  assert.match(codex, /^bearer_token_env_var = "MESH_TOKEN"$/m)

  const urls = [claude.url, cursor.url, antigravity.serverUrl, codex.match(/^url = "(.+)"$/m)[1]]
  const presets = urls.map((url) => {
    assert.equal(new URL(url).pathname, '/mcp')
    assert.equal(new URL(url).searchParams.has('token'), false)
    return parsePreset(new URL(url))
  })
  for (const preset of presets) assert.deepEqual(preset.projects, ['shop'])
  assert.equal(new Set(presets.map((p) => p.name)).size, urls.length, 'имена агентов не повторяются')
})
