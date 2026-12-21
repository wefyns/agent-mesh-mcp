import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const storeUrl = new URL('../src/store.js', import.meta.url).href

// Несколько процессов одновременно делают read-modify-write одного state.json.
// Без блокировки часть инкрементов потерялась бы.
test('блокировка не теряет записи между процессами', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-lock-'))
  const script = `
    import { Store } from ${JSON.stringify(storeUrl)}
    const store = new Store(process.argv[1])
    for (let i = 0; i < 40; i += 1) {
      await store.updateProject('p', (state) => { state.seq += 1 })
    }
  `
  const workers = 6
  await Promise.all(
    Array.from({ length: workers }, () => run(process.execPath, ['--input-type=module', '-e', script, home])),
  )
  const state = JSON.parse(fs.readFileSync(path.join(home, 'projects', 'p', 'state.json'), 'utf8'))
  assert.equal(state.seq, workers * 40)
  assert.equal(fs.existsSync(path.join(home, 'projects', 'p', '.lock')), false)
})

test('блокировка умершего процесса снимается', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-lock-'))
  const lockDir = path.join(home, 'projects', 'p', '.lock')
  fs.mkdirSync(lockDir, { recursive: true })
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 999_999, at: Date.now() }))
  const { Store } = await import('../src/store.js')
  const store = new Store(home)
  await store.updateProject('p', (state) => {
    state.seq = 7
  })
  assert.equal(store.readProject('p').seq, 7)
})

// В контейнере сервер всегда pid 1: после kill -9 блокировка «своя», но держит её уже никто.
test('блокировка прежнего процесса с тем же pid снимается сразу', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-lock-'))
  const lockDir = path.join(home, 'projects', 'p', '.lock')
  fs.mkdirSync(lockDir, { recursive: true })
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }))
  const { Store } = await import('../src/store.js')
  const started = Date.now()
  await new Store(home).updateProject('p', () => {})
  assert.ok(Date.now() - started < 1000)
})
