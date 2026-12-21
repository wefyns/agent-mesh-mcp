import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { serveHttp } from '../src/http.js'
import { Mesh } from '../src/mesh.js'
import { getSettings } from '../src/settings.js'

// Доставка при обрывах соединения и двух сессиях с одним именем. Клиент — голый fetch: обрываем соединения сами,
// без notifications/cancelled, как это делает proxy или упавший клиент.

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-delivery-'))
const mesh = new Mesh({ settings: { ...getSettings(), home, pollMs: 100 } })
const server = await serveHttp({ mesh, port: 0 })
const base = `http://127.0.0.1:${server.address().port}/mcp`
const closers = []
after(async () => {
  for (const close of closers) close()
  await server.stop()
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check, what) => {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return
    await sleep(50)
  }
  assert.fail(`не дождались: ${what}`)
}

// stream: открыть SSE-поток сервера, как делают обычные MCP-клиенты. answerPing: отвечать на ping.
const connect = async (project, name, { stream = false, answerPing = true } = {}) => {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const post = (body, signal) => fetch(base, { method: 'POST', headers, signal, body: JSON.stringify({ jsonrpc: '2.0', ...body }) })
  const init = await fetch(`${base}?project=${project}&name=${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } }),
  })
  await init.text()
  headers['mcp-session-id'] = init.headers.get('mcp-session-id')
  headers['mcp-protocol-version'] = '2025-06-18'
  await post({ method: 'notifications/initialized' })

  // Читает SSE до конца и, как настоящий клиент, отвечает на ping.
  const read = async (res) => {
    let out = ''
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      out += chunk
      const ping = chunk.match(/data: (.*"method":"ping".*)/)
      if (ping && answerPing) await post({ id: JSON.parse(ping[1]).id, result: {} }).then((r) => r.text())
    }
    return out
  }

  const dropped = new AbortController()
  closers.push(() => dropped.abort())
  if (stream) {
    const res = await fetch(base, { headers: { ...headers, accept: 'text/event-stream' }, signal: dropped.signal })
    read(res).catch(() => {})
  }
  let id = 10
  return {
    entry: server.sessions.get(headers['mcp-session-id']),
    drop: () => dropped.abort(),
    lastId: () => id,
    notify: (method, params) => post({ method, params }),
    call: (tool, args = {}, signal) => post({ id: (id += 1), method: 'tools/call', params: { name: tool, arguments: args } }, signal).then(read),
  }
}

const project = async (id) => {
  await mesh.addProject({ id })
  await mesh.join(id, { name: 'observer' }) // чтобы первый агент не получал подсказку «кроме тебя никого»
  return id
}
const inbox = (id) => mesh.store.readProject(id).inbox.map((e) => e.status)

test('соединение оборвалось во время mesh_wait — сообщение получает следующий mesh_wait той же сессии', async () => {
  const p = await project('drop')
  const frontend = await connect(p, 'frontend')
  const backend = await connect(p, 'backend')
  const cut = new AbortController()
  const waiting = backend.call('mesh_wait', { timeout_sec: 30 }, cut.signal).catch(() => 'оборвано')
  await until(() => mesh.status(p).agents.find((a) => a.name === 'backend')?.activity === 'waiting', 'backend ждёт')
  cut.abort()
  assert.equal(await waiting, 'оборвано')
  await until(() => mesh.status(p).agents.find((a) => a.name === 'backend').activity === 'idle', 'сервер заметил обрыв')

  await frontend.call('mesh_send', { to: 'backend', message: 'Задача' })
  await sleep(300)
  assert.deepEqual(inbox(p), ['pending'], 'в мёртвое соединение не выдано')
  assert.match(await backend.call('mesh_wait', { timeout_sec: 5 }), /Задача/)
})

test('обрыв одновременно с доставкой — сообщение не теряется ни в одном из порядков', async () => {
  const p = await project('race')
  const frontend = await connect(p, 'frontend')
  const backend = await connect(p, 'backend')
  for (let i = 0; i < 30; i += 1) {
    const cut = new AbortController()
    const waiting = backend.call('mesh_wait', { timeout_sec: 30 }, cut.signal).catch(() => '')
    await sleep(20)
    const sending = frontend.call('mesh_send', { to: 'backend', message: `Задача-${i}.` })
    await sleep(i)
    cut.abort()
    const first = await waiting
    await sending
    if (!first.includes(`Задача-${i}.`)) {
      assert.match(await backend.call('mesh_wait', { timeout_sec: 5 }), new RegExp(`Задача-${i}\\.`), `потеряна задача ${i}`)
    }
  }
})

test('новый mesh_wait вытесняет брошенный старый', async () => {
  const p = await project('supersede')
  const frontend = await connect(p, 'frontend')
  const backend = await connect(p, 'backend')
  const old = backend.call('mesh_wait', { timeout_sec: 30 })
  await sleep(300)
  const fresh = backend.call('mesh_wait', { timeout_sec: 30 })
  assert.match(await old, /cancelled/)
  await frontend.call('mesh_send', { to: 'backend', message: 'Задача' })
  assert.match(await fresh, /Задача/)
})

test('отмена, пришедшая сразу после ответа, возвращает сообщение в очередь', async () => {
  const p = await project('late-cancel')
  const frontend = await connect(p, 'frontend')
  const backend = await connect(p, 'backend')
  await frontend.call('mesh_send', { to: 'backend', message: 'Задача' })
  await backend.call('mesh_wait', { timeout_sec: 5 })
  await backend.notify('notifications/cancelled', { requestId: backend.lastId(), reason: 'timeout' })
  await until(() => inbox(p)[0] === 'pending', 'возврат в очередь')
  assert.match(await backend.call('mesh_wait', { timeout_sec: 5 }), /Задача/)
  await backend.call('mesh_wait', { timeout_sec: 1 })
  assert.deepEqual(inbox(p), [], 'полученное подтверждается следующим mesh_wait')
})

test('вторая сессия с тем же именем не забирает задачу у работающей первой и получает предупреждение', async () => {
  const p = await project('twins')
  const frontend = await connect(p, 'frontend')
  const first = await connect(p, 'backend', { stream: true })
  await frontend.call('mesh_send', { to: 'backend', message: 'Задача' })
  assert.match(await first.call('mesh_wait', { timeout_sec: 5 }), /Задача/)

  const second = await connect(p, 'backend', { stream: true })
  assert.match(await second.call('mesh_wait', { timeout_sec: 1 }), /уже на связи[^]*"status\\":\\"warning/)
  first.entry.lastActive = 0 // первая давно молчит (работает) — проверка идёт через ping
  assert.match(await second.call('mesh_wait', { timeout_sec: 1 }), /timeout/)
  assert.ok(first.entry.lastActive > 0, 'первая ответила на ping')

  // Первая упала: соединение закрылось — задачу получает вторая.
  first.drop()
  const taken = await second.call('mesh_wait', { timeout_sec: 10 })
  assert.match(taken, /Задача/)
  assert.match(taken, /ПОВТОРНО/)
})

test('сессия с открытым потоком, но без ответа на ping считается пропавшей', async () => {
  const p = await project('silent')
  const frontend = await connect(p, 'frontend')
  const first = await connect(p, 'backend', { stream: true, answerPing: false })
  await frontend.call('mesh_send', { to: 'backend', message: 'Задача' })
  await first.call('mesh_wait', { timeout_sec: 5 })
  first.entry.lastActive = 0
  const second = await connect(p, 'backend')
  assert.match(await second.call('mesh_wait', { timeout_sec: 10 }), /Задача/)
})

test('клиент пропал, а сокет ещё открыт: без ответа на ping сообщение не подтверждается молча, но и не повторяется вечно', async () => {
  const p = await project('half-open')
  const frontend = await connect(p, 'frontend')
  const backend = await connect(p, 'backend', { answerPing: false })
  const waiting = backend.call('mesh_wait', { timeout_sec: 30 })
  await sleep(1200)
  await frontend.call('mesh_send', { to: 'backend', message: 'Задача' })
  await waiting // ответ «ушёл в пустоту»
  assert.match(await backend.call('mesh_wait', { timeout_sec: 5 }), /ПОВТОРНО[^]*Задача/)
  assert.match(await backend.call('mesh_wait', { timeout_sec: 1 }), /timeout/)
  assert.deepEqual(inbox(p), [])
})

test('обычная доставка: ping проходит, следующий mesh_wait подтверждает без повтора', async () => {
  const p = await project('normal')
  const frontend = await connect(p, 'frontend')
  const backend = await connect(p, 'backend')
  const waiting = backend.call('mesh_wait', { timeout_sec: 30 })
  await sleep(1200)
  const sentAt = Date.now()
  await frontend.call('mesh_send', { to: 'backend', message: 'Задача' })
  assert.match(await waiting, /"method":"ping"[^]*Задача/)
  assert.ok(Date.now() - sentAt < 1000, 'проверка не задерживает доставку')
  assert.match(await backend.call('mesh_wait', { timeout_sec: 1 }), /timeout/)
  assert.deepEqual(inbox(p), [])
})
