import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// Настоящий процесс `agent-mesh start`: падение сервера (kill -9) посреди обработки и сообщение от человека через CLI.
const bin = fileURLToPath(new URL('../bin/agent-mesh.js', import.meta.url))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-restart-'))
const TOKEN = 'restart-token'
const env = { ...process.env, MESH_HOME: home, MESH_TOKEN: TOKEN, MESH_POLL_MS: '200' }
const cleanup = []

after(async () => {
  for (const fn of cleanup.reverse()) await fn()
})

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })

const runCli = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(out))))
  })

const startServer = (port, serverEnv = env) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'start', '--port', String(port)], { env: serverEnv })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
      if (out.includes('agent-mesh запущен')) resolve(child)
    })
    child.stderr.on('data', (d) => (out += d))
    child.on('exit', (code) => reject(new Error(`сервер вышел (${code}): ${out}`)))
    cleanup.push(() => child.kill('SIGKILL'))
  })

const connect = async (port, name) => {
  const client = new Client({ name: `${name}-app`, version: '0.0.0' })
  const url = new URL(`http://127.0.0.1:${port}/mcp?project=shop&name=${name}`)
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }))
  cleanup.push(() => client.close().catch(() => {}))
  return client
}

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })
  const out = result.content.map((c) => c.text).join('\n')
  if (result.isError) throw new Error(out)
  return out
}

const json = (out) => JSON.parse(out.slice(out.indexOf('\n{') + 1))

test('сервер упал посреди обработки — после перезапуска неподтверждённое приходит снова, подтверждённое — нет', async () => {
  await runCli(['project', 'add', 'shop', '--description', 'демо'])
  const port = await freePort()
  let server = await startServer(port)

  let frontend = await connect(port, 'frontend')
  let backend = await connect(port, 'backend')
  await call(backend, 'mesh_join', { name: 'backend', description: 'API' })
  await call(frontend, 'mesh_send', { to: 'backend', message: 'Задача A' })
  await call(frontend, 'mesh_send', { to: 'backend', message: 'Задача B' })

  const firstText = await call(backend, 'mesh_wait', { timeout_sec: 5 })
  assert.match(firstText, /Задача A[^]*Задача B/)
  const first = json(firstText)
  assert.equal(first.messages.length, 2)
  // A обработана и подтверждена ответом, B — нет: сервер падает.
  await call(backend, 'mesh_send', { reply_to: first.messages[0].id, message: 'A готова' })

  server.kill('SIGKILL')
  await new Promise((resolve) => server.once('exit', resolve))
  server = await startServer(port)

  // Старая сессия сервером забыта — клиент переподключается (так делают MCP-клиенты по 404).
  const stale = await backend.callTool({ name: 'mesh_status', arguments: {} }).catch((error) => error)
  assert.ok(stale instanceof Error, 'старая сессия недействительна')
  backend = await connect(port, 'backend')
  frontend = await connect(port, 'frontend')

  const againText = await call(backend, 'mesh_wait', { timeout_sec: 5 })
  const again = json(againText)
  assert.equal(again.messages.length, 1)
  assert.match(againText, /Задача B/)
  assert.equal(again.messages[0].redelivered, true)
  assert.match(await call(backend, 'mesh_history', {}), /Задача A/)

  assert.match(await call(frontend, 'mesh_wait', { timeout_sec: 5 }), /A готова/)
})

test('человек пишет через CLI отдельным процессом — ждущий агент просыпается', async () => {
  const port = await freePort()
  await startServer(port)
  const backend = await connect(port, 'backend')
  // Забираем и подтверждаем всё старое, чтобы ждать только новое.
  await call(backend, 'mesh_wait', { timeout_sec: 1 })
  await call(backend, 'mesh_ack', {})
  const waiting = call(backend, 'mesh_wait', { timeout_sec: 30 })
  await new Promise((r) => setTimeout(r, 1000))
  const started = Date.now()
  const out = await runCli(['send', 'shop', 'backend', 'Проверь', 'логи', 'деплоя'])
  assert.match(out, /Отправлено #\d+ → backend/)
  const gotText = await waiting
  const got = json(gotText)
  assert.ok(Date.now() - started < 10_000)
  assert.equal(got.messages[0].from, 'user')
  assert.match(gotText, /Проверь логи деплоя/)

  // Ответ человеку читается командой inbox: --keep оставляет его непрочитанным, без флага очередь пустеет.
  await call(backend, 'mesh_send', { reply_to: got.messages[0].id, message: 'Логи чистые' })
  assert.match(await runCli(['inbox', '--keep', 'shop']), /Логи чистые/)
  assert.match(await runCli(['inbox', 'shop']), /Логи чистые/)
  assert.match(await runCli(['inbox', 'shop']), /новых сообщений нет/)
  await assert.rejects(runCli(['inbox', 'shop', '--name', 'backend']), /очередь читает он сам/)

  const status = await runCli(['status', 'shop'])
  assert.match(status, /backend/)
  const log = await runCli(['log', 'shop', '--with', 'user'])
  assert.match(log, /Проверь логи деплоя/)
})

test('чистый сервер без настройки: два агента с одним и тем же URL /mcp находят друг друга', async () => {
  const cleanEnv = { ...env, MESH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-clean-')), MESH_TOKEN: '' }
  const port = await freePort()
  await startServer(port, cleanEnv)
  const open = async () => {
    const client = new Client({ name: 'app', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)))
    cleanup.push(() => client.close().catch(() => {}))
    return client
  }
  const [one, two] = [await open(), await open()]
  assert.match(await call(one, 'mesh_join', { name: 'vasya' }), /Проекты: main/)
  assert.match(await call(two, 'mesh_join', { name: 'petya' }), /main: агенты — vasya/)
  await call(one, 'mesh_send', { to: 'petya', message: 'Привет' })
  assert.match(await call(two, 'mesh_wait', { timeout_sec: 5 }), /от vasya → тебе[^]*Привет/)
})
