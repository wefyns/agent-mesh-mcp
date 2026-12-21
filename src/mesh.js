import { EventEmitter } from 'node:events'
import { assertId, MeshError, Store } from './store.js'

// Ядро: проекты, агенты, сообщения и их доставка. Ничего не знает про MCP — его используют и MCP-сервер, и CLI.
//
// Доставка «хотя бы один раз»:
//   send   → на каждого получателя запись в inbox со status=pending;
//   wait   → pending (и выданные другой, уже мёртвой сессии того же агента) становятся delivered за этой сессией;
//   ack    → запись удаляется из inbox. Подтверждают: mesh_ack, ответ с reply_to, следующий mesh_wait той же сессии.
//   release → ответ не дошёл до клиента (соединение оборвалось): delivered возвращается в pending.
// Не подтвердил и пропал (упал клиент, перезапустили сервер) — новая сессия с тем же именем получит сообщение снова.
// Пока прежняя сессия жива (registerSession), её сообщения другой сессии с тем же именем не отдаются.

export const BROADCAST = '*'
// Комната для тех, кто проект не указал.
export const DEFAULT_PROJECT = 'main'
const BROADCAST_ALIASES = new Set(['*', 'all', 'everyone', 'все'])

const isoAt = (ms) => new Date(ms).toISOString()

// Для reply_to нужны только отправитель и тред; тексты лежат в messages.jsonl и не раздувают state.json.
const recentEntry = ({ id, from, thread }) => ({ id, from, thread })

export const isBroadcast = (to) => typeof to === 'string' && BROADCAST_ALIASES.has(to.trim().toLowerCase())

export class Mesh {
  constructor({ settings, now = () => Date.now() }) {
    this.settings = settings
    this.store = new Store(settings.home)
    this.now = now
    // 'change' (projectId) — после любой записи в inbox этим процессом: будит ждущих мгновенно.
    this.events = new EventEmitter()
    this.events.setMaxListeners(0)
    // id сессии → async ({ certain }) => boolean: жив ли её клиент. Заполняет HTTP-сервер. Неизвестная сессия считается мёртвой.
    // certain — нужна уверенность: соединение открыто сейчас, а не «только что оборвалось, вдруг вернётся».
    this.sessions = new Map()
  }

  // ---------- живые сессии ----------

  registerSession(id, isAlive) {
    this.sessions.set(id, isAlive)
  }

  unregisterSession(id) {
    this.sessions.delete(id)
  }

  async isSessionAlive(id, { certain = false } = {}) {
    const isAlive = this.sessions.get(id)
    if (!isAlive) return false
    try {
      return await isAlive({ certain })
    } catch {
      return false
    }
  }

  // Другие живые сессии с тем же именем, которые сейчас работают над сообщениями этого агента: у них ничего не забираем.
  async busySessions(projectId, agent) {
    const others = new Set(
      this.store
        .readProject(projectId)
        .inbox.filter((e) => e.to === agent.name && e.status === 'delivered' && e.session !== agent.session)
        .map((e) => e.session),
    )
    const busy = new Set()
    for (const id of others) if (await this.isSessionAlive(id)) busy.add(id)
    return busy
  }

  async #update(projectId, fn) {
    const result = await this.store.updateProject(projectId, fn)
    this.events.emit('change', projectId)
    return result
  }

  // ---------- проекты ----------

  listProjects() {
    return this.store.readConfig().projects
  }

  getProject(id) {
    const project = this.listProjects()[assertId(id)]
    if (!project) {
      const known = Object.keys(this.listProjects())
      throw new MeshError(
        `Проекта «${id}» ещё нет. ${known.length ? `Есть: ${known.join(', ')}. ` : ''}` +
          `Он создаётся сам, когда агент подключается с ?project=${id} в URL.`,
      )
    }
    return { id, ...project }
  }

  async addProject({ id, description = '' }) {
    assertId(id)
    const entry = await this.store.updateConfig((config) => {
      config.projects[id] = { ...config.projects[id], description: description || config.projects[id]?.description || '' }
      return config.projects[id]
    })
    return { id, ...entry }
  }

  async removeProject(id) {
    assertId(id)
    return this.store.updateConfig((config) => {
      const existed = Boolean(config.projects[id])
      delete config.projects[id]
      return existed
    })
  }

  // Список id → id проектов; недостающие создаются. ['*'] — все, какие есть. Пусто — общий DEFAULT_PROJECT.
  async resolveProjects(list) {
    const existing = Object.keys(this.listProjects())
    if (list?.includes('*') && existing.length) return existing
    const wanted = list?.length && !list.includes('*') ? list : [DEFAULT_PROJECT]
    for (const id of wanted) assertId(id)

    // «Shop» и «shop» — один проект: на macOS и Windows это и один каталог на диске.
    const find = (ids, id) => (ids.includes(id) ? id : ids.find((known) => known.toLowerCase() === id.toLowerCase()))
    if (wanted.every((id) => find(existing, id))) return [...new Set(wanted.map((id) => find(existing, id)))]

    const created = []
    const resolved = await this.store.updateConfig((config) =>
      wanted.map((id) => {
        const known = find(Object.keys(config.projects), id)
        if (known) return known
        config.projects[id] = { description: '' }
        created.push(id)
        return id
      }),
    )
    for (const id of created) this.events.emit('project', id)
    return [...new Set(resolved)]
  }

  // Другие проекты, где уже есть агенты: подсказка тому, кто оказался в пустом (вдруг опечатка в id).
  populatedProjects(except) {
    return Object.keys(this.listProjects()).filter((id) => !except.includes(id) && Object.keys(this.store.readProject(id).agents).length > 0)
  }

  // ---------- служебное внутри транзакции ----------

  #touch(state, agent, extra = {}) {
    const now = this.now()
    const prev = state.agents[agent.name] ?? {}
    state.agents[agent.name] = {
      ...prev,
      name: agent.name,
      description: agent.description || prev.description || '',
      client: agent.client || prev.client || null,
      session: agent.session ?? prev.session ?? null,
      joined_at: prev.joined_at ?? isoAt(now),
      last_seen: isoAt(now),
      last_seen_ms: now,
      ...extra,
    }
    return state.agents[agent.name]
  }

  #findMessage(projectId, state, id) {
    const fromState = state.inbox.find((e) => e.id === id)?.message ?? state.recent.find((m) => m.id === id)
    if (fromState) return fromState
    return this.store.readMessages(projectId).find((m) => m.id === id) ?? null
  }

  #mine(state, agent) {
    return state.inbox.filter((e) => e.to === agent.name)
  }

  // ---------- агенты ----------

  async join(projectId, agent) {
    assertId(agent.name, 'имя агента')
    const before = this.store.readProject(projectId)
    const rivals = new Set([before.agents[agent.name]?.session, ...before.inbox.filter((e) => e.to === agent.name).map((e) => e.session)])
    rivals.delete(agent.session)
    let duplicate = false
    for (const id of rivals) duplicate ||= Boolean(id) && (await this.isSessionAlive(id, { certain: true }))

    return this.#update(projectId, (state, log) => {
      const warnings = []
      if (duplicate) {
        warnings.push(
          `Агент «${agent.name}» уже на связи в проекте ${projectId} в другой сессии. Новые сообщения будут приходить то ей, то тебе. ` +
            'Если это другой агент — выбери себе другое имя: mesh_join(name="…") или ?name= в URL подключения.',
        )
      }
      const me = this.#touch(state, agent)
      log.events.push({ type: 'join', agent: agent.name, client: me.client })
      const mine = this.#mine(state, agent)
      return {
        project: projectId,
        you: me,
        agents: Object.values(state.agents).filter((a) => a.name !== agent.name).map((a) => ({ name: a.name, description: a.description })),
        pending: mine.filter((e) => e.status === 'pending').length,
        unacked: mine.filter((e) => e.status === 'delivered').map((e) => e.id),
        warnings,
      }
    })
  }

  // Убрать агента из проекта вместе с его очередью. История остаётся. Подключится снова — появится снова.
  async removeAgent(projectId, name) {
    assertId(name, 'имя агента')
    return this.#update(projectId, (state, log) => {
      const dropped = state.inbox.filter((e) => e.to === name).map((e) => e.id)
      if (!state.agents[name] && !dropped.length) throw new MeshError(`В проекте ${projectId} нет агента «${name}».`)
      delete state.agents[name]
      state.inbox = state.inbox.filter((e) => e.to !== name)
      log.events.push({ type: 'remove', agent: name, ids: dropped })
      return { agent: name, dropped }
    })
  }

  async heartbeat(projectId, agent, { waitingUntil } = {}) {
    return this.store.updateProject(projectId, (state) =>
      this.#touch(state, agent, waitingUntil === undefined ? {} : { waiting_until_ms: waitingUntil }),
    )
  }

  // ---------- сообщения ----------

  async send(projectId, from, { to, body, replyTo = null }) {
    assertId(from.name, 'имя агента')
    const text = typeof body === 'string' ? body.trim() : ''
    if (!text) throw new MeshError('Пустое сообщение. Напиши, что сделано или что нужно от адресата.')
    if (text.length > this.settings.maxMessageChars) {
      throw new MeshError(
        `Сообщение длиннее ${this.settings.maxMessageChars} символов. Сократи: подробности положи в коммит, PR или файл репозитория, а в сообщении дай ссылку.`,
      )
    }

    return this.#update(projectId, (state, log) => {
      this.#touch(state, from)
      const warnings = []
      const original = replyTo ? this.#findMessage(projectId, state, replyTo) : null
      if (replyTo && !original) throw new MeshError(`В проекте ${projectId} нет сообщения #${replyTo}.`)

      let target = typeof to === 'string' ? to.trim() : ''
      if (!target && original) target = original.from
      if (!target) throw new MeshError('Укажи адресата: to="<имя агента>", несколько через запятую или "*" — всем в проекте. Или reply_to=<id> — ответ отправителю.')

      const broadcast = isBroadcast(target)
      let recipients
      if (broadcast) {
        recipients = Object.keys(state.agents).filter((name) => name !== from.name)
        if (recipients.length === 0) warnings.push('В проекте пока нет других агентов: рассылку никто не получит, она останется только в истории.')
      } else {
        recipients = [...new Set(target.split(',').map((s) => s.trim()).filter(Boolean))]
        for (const name of recipients) assertId(name, 'имя агента')
        recipients = recipients.filter((name) => name !== from.name)
        if (recipients.length === 0) throw new MeshError('Нельзя отправить сообщение только самому себе.')
        for (const name of recipients) {
          if (!state.agents[name]) {
            const known = Object.keys(state.agents).filter((n) => n !== from.name)
            warnings.push(
              `Агент «${name}» ещё не подключался к проекту ${projectId} — сообщение дождётся его. ` +
                `Проверь имя${known.length ? `; на связи бывали: ${known.join(', ')}` : ''}.`,
            )
          }
        }
      }

      state.seq += 1
      const message = {
        id: state.seq,
        project: projectId,
        from: from.name,
        to: broadcast ? BROADCAST : recipients.join(','),
        recipients,
        body: text,
        reply_to: original ? original.id : null,
        thread: original ? (original.thread ?? original.id) : state.seq,
        created_at: isoAt(this.now()),
      }
      for (const name of recipients) {
        state.inbox.push({ id: message.id, to: name, status: 'pending', session: null, delivered_at: null, attempts: 0, message })
      }

      // Ответ на сообщение — значит, оно обработано: подтверждаем его за отправителя.
      const acked = []
      if (original) {
        state.inbox = state.inbox.filter((e) => {
          if (e.id === original.id && e.to === from.name) {
            acked.push(e.id)
            return false
          }
          return true
        })
      }

      // map — заодно сжимает записи старого формата, где здесь лежали сообщения целиком.
      state.recent = [...state.recent, message].slice(-this.settings.keepRecent).map(recentEntry)
      log.messages.push(message)
      log.events.push({ type: 'send', id: message.id, from: from.name, to: message.to, reply_to: message.reply_to })
      if (acked.length) log.events.push({ type: 'ack', agent: from.name, ids: acked, via: 'reply' })
      return { message, warnings, acked }
    })
  }

  #claimable(entry, agent, busy) {
    return entry.to === agent.name && (entry.status === 'pending' || (entry.session !== agent.session && !busy?.has(entry.session)))
  }

  // Быстрая проверка без блокировки: есть ли что выдать этой сессии. busy — сессии, у которых забирать нельзя.
  hasWork(projectId, agent, { busy = null } = {}) {
    return this.store.readProject(projectId).inbox.some((e) => this.#claimable(e, agent, busy))
  }

  // Выдать сессии сообщения: сначала выданные раньше, но не подтверждённые (redelivery), потом новые.
  async claim(projectId, agent, { max = this.settings.maxBatch, busy = null } = {}) {
    return this.#update(projectId, (state, log) => {
      const now = this.now()
      const candidates = state.inbox
        .filter((e) => this.#claimable(e, agent, busy))
        .sort((a, b) => (a.status === b.status ? a.id - b.id : a.status === 'delivered' ? -1 : 1))
        .slice(0, max)
      const out = []
      for (const entry of candidates) {
        const resumed = entry.status === 'delivered'
        entry.status = 'delivered'
        entry.session = agent.session
        entry.delivered_at = isoAt(now)
        entry.attempts += 1
        out.push({ ...entry.message, attempts: entry.attempts, redelivered: resumed || entry.attempts > 1 })
      }
      this.#touch(state, agent, { waiting_until_ms: null })
      if (out.length) log.events.push({ type: 'deliver', agent: agent.name, ids: out.map((m) => m.id), session: agent.session })
      return out
    })
  }

  // Вернуть в очередь выданное этой сессии, если ответ до клиента не дошёл.
  async release(projectId, agent, ids) {
    const wanted = new Set(ids)
    return this.#update(projectId, (state, log) => {
      const released = []
      for (const entry of state.inbox) {
        if (entry.to !== agent.name || entry.status !== 'delivered' || entry.session !== agent.session || !wanted.has(entry.id)) continue
        entry.status = 'pending'
        entry.session = null
        released.push(entry.id)
      }
      if (released.length) log.events.push({ type: 'release', agent: agent.name, ids: released, session: agent.session })
      return released
    })
  }

  // Подтвердить обработку. ids не указаны — всё, что получила эта сессия (выданное прежней, упавшей, ещё придёт снова).
  async ack(projectId, agent, ids = null) {
    const wanted = ids?.length ? new Set(ids) : null
    return this.#update(projectId, (state, log) => {
      this.#touch(state, agent)
      const acked = []
      state.inbox = state.inbox.filter((e) => {
        const hit = e.to === agent.name && (wanted ? wanted.has(e.id) : e.status === 'delivered' && e.session === agent.session)
        if (hit) acked.push(e.id)
        return !hit
      })
      if (acked.length) log.events.push({ type: 'ack', agent: agent.name, ids: acked, via: 'ack' })
      return { acked, unknown: wanted ? [...wanted].filter((id) => !acked.includes(id)) : [] }
    })
  }

  // Подтвердить всё, что эта сессия получила раньше: агент дошёл до следующего mesh_wait — значит, обработал.
  async ackSession(projectId, agent) {
    const state = this.store.readProject(projectId)
    if (!state.inbox.some((e) => e.to === agent.name && e.status === 'delivered' && e.session === agent.session)) return []
    return this.#update(projectId, (s, log) => {
      const acked = []
      s.inbox = s.inbox.filter((e) => {
        const hit = e.to === agent.name && e.status === 'delivered' && e.session === agent.session
        if (hit) acked.push(e.id)
        return !hit
      })
      if (acked.length) log.events.push({ type: 'ack', agent: agent.name, ids: acked, via: 'wait' })
      return acked
    })
  }

  // ---------- обзор ----------

  status(projectId) {
    const project = this.getProject(projectId)
    const state = this.store.readProject(projectId)
    const now = this.now()
    const graceMs = this.settings.heartbeatSec * 2 * 1000
    const agents = Object.values(state.agents)
      .map((a) => {
        const mine = state.inbox.filter((e) => e.to === a.name)
        const unacked = mine.filter((e) => e.status === 'delivered')
        const waiting = (a.waiting_until_ms ?? 0) + graceMs > now && now - (a.last_seen_ms ?? 0) < graceMs
        return {
          name: a.name,
          description: a.description,
          client: a.client,
          activity: waiting ? 'waiting' : unacked.length ? 'working' : 'idle',
          working_on: unacked.map((e) => ({ id: e.id, from: e.message.from, preview: e.message.body.slice(0, 100) })),
          pending: mine.filter((e) => e.status === 'pending').length,
          last_seen: a.last_seen,
          last_seen_sec: a.last_seen_ms ? Math.round((now - a.last_seen_ms) / 1000) : null,
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
    return {
      project: projectId,
      description: project.description || '',
      last_message_id: state.seq,
      agents,
    }
  }

  history(projectId, { limit = 30, agent = null, thread = null, sinceId = null } = {}) {
    this.getProject(projectId)
    return this.store
      .readMessages(projectId)
      .filter((m) => !thread || m.thread === thread || m.id === thread)
      .filter((m) => !agent || m.from === agent || m.recipients.includes(agent))
      .filter((m) => !sinceId || m.id > sinceId)
      .slice(-limit)
  }
}
