import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { serveHttp } from '../src/http.js'
import { Mesh } from '../src/mesh.js'
import { getSettings } from '../src/settings.js'

// HTTP-сервер в этом процессе: авторизация, два настоящих MCP-клиента, рассылка, ожидание с progress.

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-http-'))
const settings = { ...getSettings(), home, pollMs: 200, progressSec: 1, heartbeatSec: 1 }
const TOKEN = 'test-token-123'
const cleanup = []

after(async () => {
  for (const fn of cleanup.reverse()) await fn()
})

const mesh = new Mesh({ settings })
await mesh.addProject({ id: 'shop' })
const server = await serveHttp({ mesh, port: 0, token: TOKEN })
cleanup.push(() => server.stop())
const base = `http://127.0.0.1:${server.address().port}`

const connect = async (query, { headers = { authorization: `Bearer ${TOKEN}` } } = {}) => {
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?${query}`), { requestInit: { headers } }))
  cleanup.push(() => client.close().catch(() => {}))
  return client
}

const call = async (client, name, args = {}, options) => {
  const result = await client.callTool({ name, arguments: args }, undefined, options)
  const out = result.content.map((c) => c.text).join('\n')
  if (result.isError) throw new Error(out)
  return out
}

const json = (out) => JSON.parse(out.slice(out.indexOf('\n{') + 1))

test('без токена — 401, с неверным — 401, с чужим Origin — 403; health открыт', async () => {
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } } }
  const post = (url, headers = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(init) })
  assert.equal((await post(`${base}/mcp`)).status, 401)
  assert.equal((await post(`${base}/mcp`, { authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await post(`${base}/mcp`, { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' })).status, 403)
  assert.equal((await post(`${base}/mcp?token=${TOKEN}`)).status, 200)
  assert.equal((await post(`${base}/mcp`, { 'x-mesh-token': TOKEN })).status, 200)
  const health = await fetch(`${base}/health`).then((r) => r.json())
  assert.equal(health.ok, true)
})

test('слушать снаружи без токена нельзя', async () => {
  await assert.rejects(serveHttp({ mesh, host: '0.0.0.0', port: 0 }), /без токена нельзя/)
})

test('два агента по HTTP: backend ждёт, frontend пишет, backend отвечает; broadcast', async () => {
  const backend = await connect('project=shop&name=backend&description=API')
  const frontend = await connect('project=shop&name=frontend&description=web')
  const infra = await connect('project=shop')

  const tools = (await backend.listTools()).tools.map((t) => t.name).sort()
  assert.deepEqual(tools, ['mesh_ack', 'mesh_history', 'mesh_join', 'mesh_project', 'mesh_send', 'mesh_status', 'mesh_wait'])
  assert.match(backend.getInstructions(), /mesh_wait/)
  assert.deepEqual((await backend.listPrompts()).prompts.map((p) => p.name), ['loop'])

  // Без имени в URL — сначала mesh_join.
  await assert.rejects(call(infra, 'mesh_wait', { timeout_sec: 1 }), /mesh_join/)
  const joined = await call(infra, 'mesh_join', { name: 'infra', description: 'CI и стенды' })
  assert.match(joined, /Ты: infra/)

  // Пустая очередь → timeout.
  assert.match(await call(frontend, 'mesh_wait', { timeout_sec: 1 }), /"status":\s*"timeout"/)

  let progress = 0
  const started = Date.now()
  const backendWait = call(backend, 'mesh_wait', { timeout_sec: 30 }, { timeout: 60_000, resetTimeoutOnProgress: true, onprogress: () => (progress += 1) })
  await new Promise((r) => setTimeout(r, 1500))

  const sent = json(await call(frontend, 'mesh_send', { to: 'backend', message: 'Добавь поле price в /api/items' }))
  assert.equal(sent.message.to, 'backend')

  const woke = await backendWait
  assert.ok(Date.now() - started < 10_000, 'backend проснулся сразу')
  assert.ok(progress >= 1, 'во время ожидания шли progress-уведомления')
  assert.match(woke, /от frontend → тебе/)
  assert.equal(woke.split('Добавь поле price в /api/items').length, 2, 'текст сообщения — ровно один раз, без копии в JSON')
  const got = json(woke).messages[0]

  const status = json(`\n${await call(infra, 'mesh_status')}`)
  const board = status.boards[0]
  assert.equal(board.agents.find((a) => a.name === 'backend').activity, 'working')
  assert.equal(board.agents.find((a) => a.name === 'backend').description, 'API')

  const replied = json(await call(backend, 'mesh_send', { reply_to: got.id, message: 'Готово, коммит abc123' }))
  assert.equal(replied.message.to, 'frontend')
  assert.deepEqual(replied.acked, [got.id])

  const answer = await call(frontend, 'mesh_wait', { timeout_sec: 5 })
  assert.match(answer, /Готово, коммит abc123/)
  assert.equal(json(answer).messages[0].reply_to, got.id)

  // Рассылка от infra: получают оба, сама infra — нет.
  await call(infra, 'mesh_send', { to: '*', message: 'Стенд перезапускается' })
  assert.match(await call(frontend, 'mesh_wait', { timeout_sec: 5 }), /Стенд перезапускается/)
  assert.match(await call(backend, 'mesh_wait', { timeout_sec: 5 }), /Стенд перезапускается/)
  assert.match(await call(infra, 'mesh_wait', { timeout_sec: 1 }), /timeout/)

  const history = await call(infra, 'mesh_history', {})
  assert.match(history, /Добавь поле price/)
  assert.match(history, /ответ на #1/)
})

test('ошибка понятна агенту и не роняет сервер', async () => {
  const client = await connect('project=shop&name=lost')
  const result = await client.callTool({ name: 'mesh_send', arguments: { reply_to: 999, message: 'x' } })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /нет сообщения #999/)
  const bad = await fetch(`${base}/mcp?project=a%20b`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } } }),
  })
  assert.equal(bad.status, 400)
  assert.match((await bad.json()).error.message, /Некорректный id проекта/)
})

test('проект из URL создаётся сам; одинокому в новом проекте подсказываем, где остальные', async () => {
  const typo = await connect('project=shpo&name=lonely')
  assert.ok(mesh.listProjects().shpo)
  const hint = await call(typo, 'mesh_wait', { timeout_sec: 1 })
  assert.match(hint, /В проекте «shpo» кроме тебя никого ещё не было.*shop/)
  assert.match(await call(typo, 'mesh_wait', { timeout_sec: 1 }), /"status":"timeout"/, 'подсказка — один раз')
})
