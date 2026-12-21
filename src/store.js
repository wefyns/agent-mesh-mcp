import fs from 'node:fs'
import path from 'node:path'
import { withLock } from './lock.js'

// Файловое хранилище. Один config.json на сервер и каталог на каждый проект:
//   projects/<id>/state.json      — агенты и очередь недоставленных / неподтверждённых сообщений
//   projects/<id>/messages.jsonl  — вся переписка (append-only), из неё читается история
//   projects/<id>/events.jsonl    — служебный журнал: входы, доставки, подтверждения
// Запись — под межпроцессной блокировкой, через временный файл + fsync + rename (атомарно).

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export class MeshError extends Error {}

export const assertId = (id, what = 'id проекта') => {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new MeshError(`Некорректный ${what} «${id}». Разрешены латинские буквы, цифры, «.», «_», «-», до 64 символов.`)
  }
  return id
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw new Error(`agent-mesh: битый JSON в ${file}: ${error.message}`)
  }
}

const writeJsonAtomic = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(fd, `${JSON.stringify(data, null, 2)}\n`)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

const appendLines = (file, records) => {
  if (!records.length) return
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

const readLines = (file) => {
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null // недописанная строка после аварии — пропускаем
      }
    })
    .filter(Boolean)
}

// Словари «id → запись» без прототипа: иначе имя вроде «constructor» считалось бы существующим.
const dict = (value) => Object.assign(Object.create(null), value)

export const emptyConfig = () => ({ version: 1, projects: {} })

export const emptyProjectState = (id) => ({
  version: 1,
  project: id,
  seq: 0,
  agents: {},
  inbox: [],
  recent: [],
})

export class Store {
  constructor(home) {
    this.home = home
    this.configFile = path.join(home, 'config.json')
  }

  projectDir(id) {
    return path.join(this.home, 'projects', assertId(id))
  }

  stateFile(id) {
    return path.join(this.projectDir(id), 'state.json')
  }

  messagesFile(id) {
    return path.join(this.projectDir(id), 'messages.jsonl')
  }

  eventsFile(id) {
    return path.join(this.projectDir(id), 'events.jsonl')
  }

  readConfig() {
    const config = { ...emptyConfig(), ...readJson(this.configFile, emptyConfig()) }
    return { ...config, projects: dict(config.projects) }
  }

  async updateConfig(fn) {
    return withLock(this.home, () => {
      const config = this.readConfig()
      const result = fn(config)
      writeJsonAtomic(this.configFile, config)
      return result
    })
  }

  readProject(id) {
    const state = { ...emptyProjectState(id), ...readJson(this.stateFile(id), emptyProjectState(id)) }
    return { ...state, agents: dict(state.agents) }
  }

  // Транзакция над состоянием проекта. fn меняет state на месте и кладёт записи в log.messages / log.events.
  // Сначала пишется state.json (он решает, что доставлять), затем журналы.
  async updateProject(id, fn) {
    const dir = this.projectDir(id)
    return withLock(dir, () => {
      const state = this.readProject(id)
      const log = { messages: [], events: [] }
      const result = fn(state, log)
      writeJsonAtomic(this.stateFile(id), state)
      appendLines(this.messagesFile(id), log.messages)
      const at = new Date().toISOString()
      appendLines(this.eventsFile(id), log.events.map((event) => ({ at, pid: process.pid, ...event })))
      return result
    })
  }

  readMessages(id) {
    return readLines(this.messagesFile(id))
  }

  readEvents(id) {
    return readLines(this.eventsFile(id))
  }
}
