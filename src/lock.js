import fs from 'node:fs'
import path from 'node:path'

const STALE_MS = 15_000
const TIMEOUT_MS = 10_000

// Блокировки, которые держит этот процесс прямо сейчас.
const held = new Set()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

// Межпроцессная блокировка: mkdir атомарен на всех ОС.
// Владелец пишет pid и время. Устаревшую (процесс умер или держит дольше STALE_MS) снимаем.
const tryBreakStale = (lockDir) => {
  let info = null
  try {
    info = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'))
  } catch {
    // owner.json ещё не записан — смотрим на mtime каталога
  }

  let ageMs = 0
  try {
    ageMs = Date.now() - fs.statSync(lockDir).mtimeMs
  } catch {
    return true
  }

  // Свой pid, но блокировку мы не держим — её оставил прежний процесс с тем же pid (в контейнере это всегда 1).
  const ownerDead = info?.pid && (info.pid === process.pid ? !held.has(lockDir) : !isProcessAlive(info.pid))

  if (ownerDead || ageMs > STALE_MS) {
    fs.rmSync(lockDir, { recursive: true, force: true })
    return true
  }

  return false
}

export async function withLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true })
  const lockDir = path.join(dir, '.lock')
  const started = Date.now()
  let attempt = 0

  for (;;) {
    try {
      fs.mkdirSync(lockDir)
      held.add(lockDir)
      fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }))
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (tryBreakStale(lockDir)) continue
      if (Date.now() - started > TIMEOUT_MS) {
        throw new Error(`agent-mesh: не удалось взять блокировку ${lockDir} за ${TIMEOUT_MS} мс`)
      }
      attempt += 1
      await sleep(Math.min(5 + attempt * 5, 50) + Math.random() * 10)
    }
  }

  try {
    return await fn()
  } finally {
    held.delete(lockDir)
    fs.rmSync(lockDir, { recursive: true, force: true })
  }
}
