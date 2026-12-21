import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Mesh } from '../src/mesh.js'
import { getSettings } from '../src/settings.js'

// Ядро без MCP: доставка, подтверждение, рассылка, переживание перезапуска.

const fresh = async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-core-'))
  const settings = { ...getSettings(), home }
  const mesh = new Mesh({ settings })
  await mesh.addProject({ id: 'shop', description: 'демо' })
  return { home, settings, mesh }
}

const agent = (name, session = `${name}-s1`) => ({ name, description: `${name} agent`, session })

test('сообщение туда и обратно: frontend просит, backend отвечает с reply_to', async () => {
  const { mesh } = await fresh()
  const fe = agent('frontend')
  const be = agent('backend')
  await mesh.join('shop', fe)
  await mesh.join('shop', be)

  const sent = await mesh.send('shop', fe, { to: 'backend', body: 'Добавь поле price в GET /api/items' })
  assert.equal(sent.warnings.length, 0)
  assert.equal(mesh.hasWork('shop', be), true)
  assert.equal(mesh.hasWork('shop', fe), false)

  const got = await mesh.claim('shop', be)
  assert.equal(got.length, 1)
  assert.equal(got[0].body, 'Добавь поле price в GET /api/items')
  assert.equal(got[0].from, 'frontend')
  assert.equal(got[0].redelivered, false)
  assert.equal(mesh.status('shop').agents.find((a) => a.name === 'backend').activity, 'working')

  // Ответ без to: адресат — отправитель исходного, исходное подтверждается.
  const reply = await mesh.send('shop', be, { body: 'Готово, коммит abc123', replyTo: got[0].id })
  assert.equal(reply.message.to, 'frontend')
  assert.equal(reply.message.thread, got[0].id)
  assert.deepEqual(reply.acked, [got[0].id])

  const back = await mesh.claim('shop', fe)
  assert.equal(back[0].body, 'Готово, коммит abc123')
  assert.equal(back[0].reply_to, got[0].id)

  // Всё обработано: у backend ничего не висит.
  assert.equal(mesh.hasWork('shop', { ...be, session: 'backend-s2' }), false)
  assert.equal(mesh.history('shop', { thread: got[0].id }).length, 2)
})

test('broadcast: всем в проекте, кроме отправителя', async () => {
  const { mesh } = await fresh()
  for (const name of ['frontend', 'backend', 'infra']) await mesh.join('shop', agent(name))
  const { message } = await mesh.send('shop', agent('infra'), { to: '*', body: 'Стенд перезапускается в 15:00' })
  assert.equal(message.to, '*')
  assert.deepEqual(message.recipients.sort(), ['backend', 'frontend'])
  assert.equal((await mesh.claim('shop', agent('frontend')))[0].id, message.id)
  assert.equal((await mesh.claim('shop', agent('backend')))[0].id, message.id)
  assert.equal(mesh.hasWork('shop', agent('infra')), false)
})

test('несколько адресатов и предупреждение о незнакомом имени', async () => {
  const { mesh } = await fresh()
  await mesh.join('shop', agent('frontend'))
  await mesh.join('shop', agent('backend'))
  const result = await mesh.send('shop', agent('frontend'), { to: 'backend, mobile', body: 'Меняем формат дат на ISO' })
  assert.deepEqual(result.message.recipients, ['backend', 'mobile'])
  assert.match(result.warnings[0], /mobile.*ещё не подключался/)
  // mobile подключится позже — сообщение его дождалось.
  await mesh.join('shop', agent('mobile'))
  assert.equal((await mesh.claim('shop', agent('mobile')))[0].body, 'Меняем формат дат на ISO')
  await assert.rejects(mesh.send('shop', agent('frontend'), { to: 'frontend', body: 'сам себе' }), /самому себе/)
  await assert.rejects(mesh.send('shop', agent('frontend'), { to: 'backend', body: '   ' }), /Пустое/)
})

test('неподтверждённое приходит снова в новой сессии; в той же сессии следующий wait его подтверждает', async () => {
  const { mesh } = await fresh()
  await mesh.join('shop', agent('frontend'))
  await mesh.send('shop', agent('frontend'), { to: 'backend', body: 'Задача 1' })

  // backend получил и «упал» посреди работы.
  const first = await mesh.claim('shop', agent('backend', 'old-session'))
  assert.equal(first.length, 1)
  assert.equal(mesh.hasWork('shop', agent('backend', 'old-session')), false, 'той же сессии второй раз не выдаётся')

  // Новая сессия того же агента получает его снова с пометкой.
  const again = await mesh.claim('shop', agent('backend', 'new-session'))
  assert.equal(again.length, 1)
  assert.equal(again[0].redelivered, true)
  assert.equal(again[0].attempts, 2)

  // Дошёл до следующего wait в этой сессии → подтверждено, больше не придёт никому.
  assert.deepEqual(await mesh.ackSession('shop', agent('backend', 'new-session')), [again[0].id])
  assert.equal(mesh.hasWork('shop', agent('backend', 'third-session')), false)
})

test('mesh_ack по id и «всё выданное»', async () => {
  const { mesh } = await fresh()
  const fe = agent('frontend')
  await mesh.join('shop', fe)
  for (const body of ['a', 'b', 'c']) await mesh.send('shop', fe, { to: 'backend', body })
  const be = agent('backend')
  const got = await mesh.claim('shop', be, { max: 2 })
  assert.deepEqual(got.map((m) => m.body), ['a', 'b'])
  const one = await mesh.ack('shop', be, [got[0].id, 999])
  assert.deepEqual(one, { acked: [got[0].id], unknown: [999] })
  const rest = await mesh.ack('shop', be)
  assert.deepEqual(rest.acked, [got[1].id])
  // «c» ещё не выдавалось — ждёт.
  assert.equal((await mesh.claim('shop', be))[0].body, 'c')
})

test('перезапуск: новый экземпляр поверх того же каталога видит очередь, агентов и историю', async () => {
  const { settings, mesh } = await fresh()
  await mesh.join('shop', agent('frontend'))
  await mesh.join('shop', agent('backend'))
  await mesh.send('shop', agent('frontend'), { to: 'backend', body: 'До перезапуска' })
  await mesh.claim('shop', agent('backend', 'before-restart'))
  await mesh.send('shop', agent('frontend'), { to: 'backend', body: 'Ещё одно' })

  const restarted = new Mesh({ settings })
  assert.deepEqual(Object.keys(restarted.listProjects()), ['shop'])
  assert.equal(restarted.status('shop').agents.length, 2)
  const got = await restarted.claim('shop', agent('backend', 'after-restart'))
  assert.deepEqual(got.map((m) => [m.body, m.redelivered]), [['До перезапуска', true], ['Ещё одно', false]])
  assert.equal(restarted.history('shop').length, 2)
})

test('проекты разделены', async () => {
  const { mesh } = await fresh()
  await mesh.addProject({ id: 'blog' })
  await mesh.join('shop', agent('backend'))
  await mesh.join('blog', agent('backend'))
  await mesh.send('blog', agent('frontend'), { to: 'backend', body: 'про блог' })
  assert.equal(mesh.hasWork('shop', agent('backend')), false)
  assert.equal(mesh.hasWork('blog', agent('backend')), true)
  assert.equal(mesh.history('shop').length, 0)
  assert.throws(() => mesh.getProject('nope'), /«nope» ещё нет/)
  assert.deepEqual((await mesh.resolveProjects(['*'])).sort(), ['blog', 'shop'])
})

test('проект создаётся сам: без указания — общий main, по id — новый, регистр не важен', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-core-'))
  const mesh = new Mesh({ settings: { ...getSettings(), home } })
  const created = []
  mesh.events.on('project', (id) => created.push(id))

  assert.deepEqual(await mesh.resolveProjects(null), ['main'])
  assert.deepEqual(await mesh.resolveProjects(['shop', 'blog']), ['shop', 'blog'])
  assert.deepEqual(await mesh.resolveProjects(null), ['main'], 'main — и когда есть другие проекты')
  assert.deepEqual(await mesh.resolveProjects(['Shop', 'shop']), ['shop'])
  assert.deepEqual(created, ['main', 'shop', 'blog'])

  await mesh.addProject({ id: 'shop', description: 'магазин' })
  await mesh.resolveProjects(['shop'])
  assert.equal(mesh.getProject('shop').description, 'магазин', 'описание не затирается')

  await assert.rejects(mesh.resolveProjects(['ok', '../evil']), /Некорректный id проекта/)
  assert.deepEqual(Object.keys(mesh.listProjects()), ['main', 'shop', 'blog'], 'при ошибке ничего не создано')

  // Одновременное первое подключение двух агентов.
  const both = await Promise.all([mesh.resolveProjects(['New']), mesh.resolveProjects(['new'])])
  assert.deepEqual(both[0], both[1])
})

test('release: не дошедшее до клиента возвращается в очередь, подтверждённое — нет', async () => {
  const { mesh } = await fresh()
  const be = agent('backend')
  for (const body of ['a', 'b']) await mesh.send('shop', agent('frontend'), { to: 'backend', body })
  const got = await mesh.claim('shop', be)
  await mesh.ack('shop', be, [got[0].id])
  assert.deepEqual(await mesh.release('shop', be, got.map((m) => m.id)), [got[1].id])
  assert.deepEqual(await mesh.ackSession('shop', be), [], 'возвращённое не подтверждается следующим wait')
  const again = await mesh.claim('shop', be)
  assert.deepEqual(again.map((m) => [m.body, m.redelivered]), [['b', true]])
})

test('mesh_ack без ids не трогает выданное прежней сессии', async () => {
  const { mesh } = await fresh()
  await mesh.send('shop', agent('frontend'), { to: 'backend', body: 'Задача' })
  await mesh.claim('shop', agent('backend', 'crashed'))
  assert.deepEqual((await mesh.ack('shop', agent('backend', 'new'))).acked, [])
  assert.equal((await mesh.claim('shop', agent('backend', 'new')))[0].body, 'Задача')
})

test('сообщения живой сессии другая сессия с тем же именем не забирает, мёртвой — забирает', async () => {
  const { mesh } = await fresh()
  let alive = true
  mesh.registerSession('s1', async () => alive)
  const first = agent('backend', 's1')
  const second = agent('backend', 's2')
  await mesh.join('shop', first)
  await mesh.send('shop', agent('frontend'), { to: 'backend', body: 'Задача 1' })
  await mesh.claim('shop', first)

  // Первая сессия работает, а не ждёт, — предупреждение всё равно есть.
  assert.match((await mesh.join('shop', second)).warnings[0], /уже на связи/)
  let busy = await mesh.busySessions('shop', second)
  assert.deepEqual([...busy], ['s1'])
  assert.equal(mesh.hasWork('shop', second, { busy }), false)
  await mesh.send('shop', agent('frontend'), { to: 'backend', body: 'Задача 2' })
  assert.deepEqual((await mesh.claim('shop', second, { busy })).map((m) => m.body), ['Задача 2'])

  alive = false
  busy = await mesh.busySessions('shop', second)
  assert.equal(busy.size, 0)
  assert.deepEqual((await mesh.claim('shop', second, { busy })).map((m) => [m.body, m.redelivered]), [['Задача 1', true]])
  assert.deepEqual((await mesh.join('shop', agent('backend', 's3'))).warnings, [], 'мёртвая сессия — не дубль')
})

test('removeAgent убирает агента и его очередь, история остаётся', async () => {
  const { mesh } = await fresh()
  for (const name of ['frontend', 'old']) await mesh.join('shop', agent(name))
  await mesh.send('shop', agent('frontend'), { to: 'old', body: 'x' })
  assert.deepEqual(await mesh.removeAgent('shop', 'old'), { agent: 'old', dropped: [1] })
  assert.deepEqual(mesh.status('shop').agents.map((a) => a.name), ['frontend'])
  assert.equal(mesh.store.readProject('shop').inbox.length, 0)
  assert.equal(mesh.history('shop').length, 1)
  await assert.rejects(mesh.removeAgent('shop', 'old'), /нет агента/)
})

test('в state.json recent хранится без текстов; state.json старого формата читается', async () => {
  const { mesh } = await fresh()
  const old = { id: 1, project: 'shop', from: 'frontend', to: 'backend', recipients: ['backend'], body: 'старое', reply_to: null, thread: 1, created_at: new Date().toISOString() }
  await mesh.store.updateProject('shop', (state) => {
    state.seq = 1
    state.recent = [old]
  })
  const { message } = await mesh.send('shop', agent('backend'), { replyTo: 1, body: 'ответ' })
  assert.equal(message.to, 'frontend')
  assert.equal(message.thread, 1)
  assert.deepEqual(mesh.store.readProject('shop').recent, [{ id: 1, from: 'frontend', thread: 1 }, { id: 2, from: 'backend', thread: 1 }])
})

test('имена из Object.prototype не считаются существующими', async () => {
  const { mesh } = await fresh()
  assert.throws(() => mesh.getProject('constructor'), /«constructor» ещё нет/)
  assert.match((await mesh.send('shop', agent('frontend'), { to: 'constructor', body: 'x' })).warnings[0], /ещё не подключался/)
})
