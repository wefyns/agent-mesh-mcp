import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { EmptyResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { AGENT_GUIDE, deliveryText, formatMessage, TIMEOUT_TEXT } from './protocol.js'
import { assertId, MeshError } from './store.js'

export const VERSION = '0.1.0'

const text = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})

// Текст для модели и одна строка JSON с метаданными. Тело сообщения — только в тексте, чтобы не тратить токены дважды.
const withJson = (prose, data) => text(`${prose}\n\n${JSON.stringify(data)}`)

const meta = ({ id, project, from, to, reply_to, thread, attempts, redelivered }) => ({ id, project, from, to, reply_to, thread, attempts, redelivered })

const fail = (error) => ({
  isError: true,
  content: [{ type: 'text', text: error instanceof MeshError ? error.message : `agent-mesh: ${error?.message ?? error}` }],
})

// Пауза, которую прерывает signal или функция, отданная в onReady.
const pause = (ms, signal, onReady) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
    onReady(done)
  })

// Что известно о судьбе HTTP-ответа:
//   finished — записан в сокет целиком; lost — соединение оборвалось раньше или клиент отменил вызов;
//   isDoubtful() — записан, но соединение тут же закрылось: мог и не дойти.
export const trackedRequest = (finished = false) => ({ finished, lost: new AbortController(), isDoubtful: () => false })

// Прождали дольше — перед выдачей проверяем ping'ом, что клиент ещё на том конце (сокет пропавшей машины выглядит открытым).
const FRESH_MS = 1_000
const PING_TIMEOUT_MS = 2_000

// Один экземпляр на MCP-сессию (одно подключение агента).
// preset — проекты, имя и описание из URL подключения (?project=…&name=…): агент входит сам при первом вызове.
// log — консоль сервера. requests — id JSON-RPC запроса → trackedRequest, ведёт http.js.
export function createMeshServer({ mesh, preset = {}, clientHint = null, log = null, sessionId = randomUUID(), requests = new Map() }) {
  const session = {
    id: sessionId,
    agent: preset.name ? { name: preset.name, description: preset.description || '', client: preset.client || clientHint } : null,
    projects: preset.projects ?? null,
    joined: new Set(), // проекты, где этот агент уже вошёл в этой сессии
    seen: new Map(), // id сообщения → проекты, откуда пришло (для reply_to без project)
    notices: [], // предупреждения при входе, которые агент ещё не видел
    wait: null, // запрос последнего mesh_wait
    delivery: null, // что он выдал: { agent, messages, unanswered }
    repeated: new Set(), // выданное повторно из-за сомнений: второй раз не повторяем
    releasing: Promise.resolve(), // возврат в очередь того, что не дошло до клиента
  }
  const who = () => session.agent?.name ?? 'anon'
  const agentRef = () => ({ ...session.agent, session: session.id })

  const guard = (tool, fn) => async (args, extra) => {
    try {
      return await fn(args ?? {}, extra)
    } catch (error) {
      log?.(`${who()} ✖ ${tool}: ${error instanceof MeshError ? error.message : error?.message ?? error}`)
      return fail(error)
    }
  }

  const requireAgent = () => {
    if (!session.agent) {
      throw new MeshError('Сначала mesh_join(name="<твоё имя>", description="…") — или задай ?name= в URL подключения.')
    }
    return session.agent
  }

  const sessionProjects = async () => {
    if (!session.projects) session.projects = await mesh.resolveProjects(null)
    return session.projects
  }

  // Вход во все проекты сессии, где ещё не входили (после перезапуска сервера — заново, сам).
  const ensureJoined = async () => {
    requireAgent()
    const results = []
    const projects = await sessionProjects()
    for (const id of projects) {
      if (session.joined.has(id)) continue
      const result = await mesh.join(id, agentRef())
      session.joined.add(id)
      session.notices.push(...result.warnings)
      results.push(result)
      log?.(`${who()} вошёл в ${id}${session.agent.description ? ` — ${session.agent.description}` : ''}`)
      for (const warning of result.warnings) log?.(`⚠ ${warning}`)
      if (!result.agents.length) {
        const others = mesh.populatedProjects(projects)
        if (others.length) session.notices.push(`В проекте «${id}» кроме тебя никого ещё не было, а в других агенты есть: ${others.join(', ')}. Если ждёшь коллег оттуда — проверь ?project= в URL.`)
      }
    }
    return results
  }

  const takeNotices = () => session.notices.splice(0).map((w) => `⚠ ${w}`)

  // Клиент не получил ответ mesh_wait — вернуть сообщения в очередь, иначе следующий mesh_wait подтвердил бы их непрочитанными.
  const giveBack = (agent, delivered) => {
    session.releasing = session.releasing.then(async () => {
      for (const projectId of new Set(delivered.map((m) => m.project))) {
        const ids = delivered.filter((m) => m.project === projectId).map((m) => m.id)
        try {
          const released = await mesh.release(projectId, agent, ids)
          if (released.length) log?.(`${agent.name} мог не получить ${projectId} #${released.join(', #')} (соединение обрывалось) — вернул в очередь`)
        } catch (error) {
          log?.(`✖ не удалось вернуть в очередь ${projectId} #${ids.join(', #')}: ${error?.message ?? error}`)
        }
      }
    })
    return session.releasing
  }

  // Ответ ушёл, но дошёл ли он — неизвестно. Не подтверждаем молча, а один раз выдаём снова.
  const repeatDoubtful = () => {
    const { wait, delivery } = session
    session.delivery = null
    if (!delivery || !(delivery.unanswered || wait.isDoubtful())) return
    const key = (m) => `${m.project}#${m.id}`
    const messages = delivery.messages.filter((m) => !session.repeated.has(key(m)))
    for (const m of messages) session.repeated.add(key(m))
    if (messages.length) giveBack(delivery.agent, messages)
  }

  const pickProject = async (project, replyTo) => {
    const projects = await sessionProjects()
    if (project) {
      const id = mesh.getProject(project).id
      if (!projects.includes(id)) throw new MeshError(`Ты не подключён к проекту ${id}. Твои проекты: ${projects.join(', ')}.`)
      return id
    }
    if (projects.length === 1) return projects[0]
    const fromSeen = replyTo ? session.seen.get(replyTo) : null
    if (fromSeen?.size === 1) return [...fromSeen][0]
    throw new MeshError(`Ты в нескольких проектах (${projects.join(', ')}) — передай project явно.`)
  }

  const server = new McpServer({ name: 'agent-mesh', version: VERSION }, { instructions: AGENT_GUIDE })

  const projectArg = z.string().optional().describe('id проекта. Не указан — единственный проект сессии (из URL или mesh_join).')

  server.registerTool(
    'mesh_join',
    {
      title: 'Войти в agent-mesh',
      description:
        'Называет эту сессию: стабильное имя агента (frontend, backend, infra…), описание, чем он занимается, и проекты. ' +
        'Проект, которого ещё нет, создаётся сам. Вызывается один раз в начале, если имя не задано в URL подключения. Возвращает правила цикла и список агентов. Следующий шаг — mesh_wait.',
      inputSchema: {
        name: z.string().min(1).max(64).describe('Стабильное уникальное имя: frontend, backend, infra-ivan. По нему тебе доставляются сообщения, в том числе после перезапуска.'),
        description: z.string().max(300).optional().describe('Коротко, чем ты занимаешься: «веб-клиент на React, репозиторий shop-web»'),
        projects: z.array(z.string()).optional().describe('id проектов. ["*"] — все. Не указано — из URL или общий «main». Новый создаётся сам.'),
        client: z.string().optional().describe('Приложение: claude-code, cursor, codex…'),
      },
    },
    guard('mesh_join', async (args) => {
      assertId(args.name, 'имя агента')
      const projects = args.projects?.length ? await mesh.resolveProjects(args.projects) : session.projects
      const renamed = session.agent && session.agent.name !== args.name
      session.agent = {
        name: args.name,
        description: args.description ?? session.agent?.description ?? '',
        client: args.client ?? session.agent?.client ?? clientHint,
      }
      session.projects = projects
      session.joined = new Set()
      if (renamed) session.seen = new Map()
      const results = await ensureJoined()
      const lines = [
        `Ты: ${session.agent.name}. Проекты: ${session.projects.join(', ')}.`,
        ...results.map(
          (r) =>
            `${r.project}: агенты — ${r.agents.map((a) => `${a.name}${a.description ? ` (${a.description})` : ''}`).join(', ') || 'пока никого'}; ` +
            `ждут тебя сообщений: ${r.pending}${r.unacked.length ? `, неподтверждённых: ${r.unacked.join(', ')}` : ''}.`,
        ),
        ...takeNotices(),
        'Следующий шаг: mesh_wait.',
      ]
      return text(`${lines.join('\n')}\n\n${AGENT_GUIDE}`)
    }),
  )

  server.registerTool(
    'mesh_wait',
    {
      title: 'Ждать сообщений',
      description:
        'Блокируется, пока для тебя не появятся сообщения (или пока не выйдет timeout_sec), и возвращает их все сразу. ' +
        'Заодно подтверждает сообщения, полученные этой сессией раньше. status="timeout" — норма: сразу вызови mesh_wait снова. ' +
        'Пришли сообщения — сделай работу, ответь через mesh_send(reply_to=…) и снова mesh_wait.',
      inputSchema: {
        timeout_sec: z.number().int().positive().optional().describe('Сколько ждать. По умолчанию MESH_DEFAULT_WAIT_SEC (300). Клиент обрывает длинные вызовы — ставь меньше, например 50.'),
      },
    },
    guard('mesh_wait', async (args, extra) => {
      const request = requests.get(extra?.requestId) ?? trackedRequest(true)
      const signal = request.lost.signal
      extra?.signal?.addEventListener('abort', () => request.lost.abort(), { once: true })
      // Новый mesh_wait при незаконченном старом: клиент старый бросил, даже если обрыв соединения до нас ещё не дошёл.
      if (session.wait && !session.wait.finished) session.wait.lost.abort()
      repeatDoubtful()
      session.wait = request
      await session.releasing

      await ensureJoined()
      if (session.notices.length) {
        return withJson([...takeNotices(), 'Сообщи об этом человеку. Если всё так и задумано — вызови mesh_wait снова.'].join('\n'), { status: 'warning' })
      }
      const agent = agentRef()
      const projects = session.projects
      const settings = mesh.settings
      const timeoutMs = Math.min(args.timeout_sec ?? settings.defaultWaitSec, settings.maxWaitSec) * 1000
      const startedAt = Date.now()
      const deadline = startedAt + timeoutMs
      const progressToken = extra?._meta?.progressToken

      for (const id of projects) {
        const acked = await mesh.ackSession(id, agent)
        if (acked.length) log?.(`${agent.name} подтвердил ${id} #${acked.join(', #')}`)
      }

      // Пробуждение: событие этого процесса (мгновенно), fs.watch (CLI и другие процессы), опрос — подстраховка.
      let wake = null
      const onChange = (projectId) => projects.includes(projectId) && wake?.()
      mesh.events.on('change', onChange)
      const watchers = projects.map((id) => {
        const dir = mesh.store.projectDir(id)
        fs.mkdirSync(dir, { recursive: true })
        try {
          return fs.watch(dir, () => wake?.())
        } catch {
          return null
        }
      })

      let lastHeartbeat = 0
      let lastProgress = Date.now()
      let progress = 0
      let unanswered = null // null — ещё не проверяли
      const checkClient = async () => {
        if (unanswered !== null || !extra?.sendRequest || Date.now() - startedAt < FRESH_MS) return
        unanswered = await extra.sendRequest({ method: 'ping' }, EmptyResultSchema, { timeout: PING_TIMEOUT_MS }).then(
          () => false,
          () => true,
        )
      }

      try {
        for (;;) {
          if (signal.aborted) {
            // Больше не ждёт: не показывать «waiting», если на смену не пришёл новый mesh_wait.
            if (session.wait === request) await Promise.all(projects.map((id) => mesh.heartbeat(id, agent, { waitingUntil: null }).catch(() => {})))
            return text({ status: 'cancelled' })
          }

          const delivered = []
          for (const id of projects) {
            if (delivered.length >= settings.maxBatch) break
            if (!mesh.hasWork(id, agent)) continue
            const busy = await mesh.busySessions(id, agent)
            if (signal.aborted || !mesh.hasWork(id, agent, { busy })) continue
            await checkClient()
            if (signal.aborted) continue
            delivered.push(...(await mesh.claim(id, agent, { max: settings.maxBatch - delivered.length, busy })))
          }
          if (delivered.length) {
            if (signal.aborted) {
              await giveBack(agent, delivered)
              continue
            }
            session.delivery = { agent, messages: delivered, unanswered: Boolean(unanswered) }
            signal.addEventListener('abort', () => giveBack(agent, delivered), { once: true })
            for (const m of delivered) {
              if (!session.seen.has(m.id)) session.seen.set(m.id, new Set())
              session.seen.get(m.id).add(m.project)
            }
            log?.(`${agent.name} получил ${delivered.map((m) => `${m.project} #${m.id} от ${m.from}${m.redelivered ? ' (повторно)' : ''}`).join(', ')}`)
            return withJson(deliveryText(delivered, agent.name), { status: 'messages', messages: delivered.map(meta) })
          }

          const now = Date.now()
          if (now >= deadline) {
            return text(`${TIMEOUT_TEXT}\n\n${JSON.stringify({ status: 'timeout', waited_sec: Math.round(timeoutMs / 1000) })}`)
          }
          if (now - lastHeartbeat >= settings.heartbeatSec * 1000) {
            lastHeartbeat = now
            await Promise.all(projects.map((id) => mesh.heartbeat(id, agent, { waitingUntil: deadline }).catch(() => {})))
          }
          if (progressToken !== undefined && now - lastProgress >= settings.progressSec * 1000) {
            lastProgress = now
            progress += 1
            await extra
              .sendNotification({
                method: 'notifications/progress',
                params: { progressToken, progress, message: `agent-mesh: ${agent.name} ждёт сообщений` },
              })
              .catch(() => {})
          }

          if (signal.aborted) continue
          await pause(Math.min(settings.pollMs, Math.max(deadline - Date.now(), 0)), signal, (done) => (wake = done))
          wake = null
        }
      } finally {
        mesh.events.off('change', onChange)
        for (const watcher of watchers) watcher?.close()
      }
    }),
  )

  server.registerTool(
    'mesh_send',
    {
      title: 'Написать агенту',
      description:
        'Отправляет сообщение агенту по имени, нескольким (через запятую) или всем в проекте ("*"). ' +
        'Ответ на полученное: reply_to=<id> — адресат (отправитель исходного) подставится сам, исходное сообщение будет подтверждено. ' +
        'Пиши коротко и понятно без контекста твоего чата; подробности — в коммитах, PR, файлах. После отправки — mesh_wait.',
      inputSchema: {
        to: z.string().optional().describe('Имя агента, "a,b" или "*" — всем в проекте. Можно не указывать при reply_to.'),
        message: z.string().min(1).describe('Текст: что сделано или что нужно. 1–10 строк.'),
        reply_to: z.number().int().positive().optional().describe('id сообщения, на которое отвечаешь'),
        project: projectArg,
      },
    },
    guard('mesh_send', async (args) => {
      await ensureJoined()
      const projectId = await pickProject(args.project, args.reply_to)
      const { message, warnings, acked } = await mesh.send(projectId, agentRef(), { to: args.to, body: args.message, replyTo: args.reply_to ?? null })
      log?.(`${who()} → ${message.to === '*' ? 'всем' : message.to} [${projectId} #${message.id}${message.reply_to ? `, ответ на #${message.reply_to}` : ''}]: ${message.body.split('\n')[0].slice(0, 120)}`)
      const lines = [
        `Отправлено: #${message.id} → ${message.to === '*' ? `всем (${message.recipients.join(', ') || 'никого'})` : message.to}.`,
        acked.length ? `Подтверждено: #${acked.join(', #')}.` : null,
        ...warnings.map((w) => `⚠ ${w}`),
        ...takeNotices(),
        'Дальше: mesh_wait.',
      ].filter(Boolean)
      return withJson(lines.join('\n'), { status: 'sent', message: meta(message), acked })
    }),
  )

  server.registerTool(
    'mesh_ack',
    {
      title: 'Подтвердить обработку',
      description:
        'Отмечает сообщения обработанными, чтобы они не пришли снова. ids не указаны — всё, что ты получил в этой сессии. ' +
        'Ответ через mesh_send(reply_to=…) подтверждает сам, отдельно звать не нужно.',
      inputSchema: {
        ids: z.array(z.number().int().positive()).optional(),
        project: projectArg,
      },
    },
    guard('mesh_ack', async (args) => {
      await ensureJoined()
      // Без ids — всё выданное во всех проектах (или в указанном). С ids — каждый id в проект, откуда он пришёл.
      const plan = new Map()
      if (!args.ids?.length) {
        for (const id of args.project ? [await pickProject(args.project)] : session.projects) plan.set(id, null)
      } else {
        for (const msgId of args.ids) {
          const projectId = await pickProject(args.project, msgId)
          plan.set(projectId, [...(plan.get(projectId) ?? []), msgId])
        }
      }
      const acked = []
      const unknownByProject = []
      for (const [projectId, ids] of plan) {
        const result = await mesh.ack(projectId, agentRef(), ids)
        acked.push(...result.acked.map((i) => `${projectId}#${i}`))
        if (result.unknown.length) unknownByProject.push(`${projectId}: ${result.unknown.join(', ')}`)
      }
      if (acked.length) log?.(`${who()} подтвердил ${acked.join(', ')}`)
      return text({
        acked,
        ...(unknownByProject.length ? { not_found: unknownByProject, hint: 'уже подтверждены или адресованы не тебе' } : {}),
        next: 'mesh_wait',
      })
    }),
  )

  server.registerTool(
    'mesh_status',
    {
      title: 'Кто на связи',
      description:
        'Агенты проекта: описание, activity (waiting — ждёт сообщений, working — получил и ещё не подтвердил, idle), над чем работают, сколько ждёт в очереди, когда были на связи.',
      inputSchema: {
        project: projectArg,
        all_projects: z.boolean().optional().describe('Все проекты сессии'),
      },
    },
    guard('mesh_status', async (args) => {
      if (session.agent) await ensureJoined()
      const ids = args.project ? [mesh.getProject(args.project).id] : args.all_projects || !session.projects ? (session.projects ?? Object.keys(mesh.listProjects())) : session.projects
      return text({ you: session.agent ? { ...session.agent, projects: session.projects } : null, boards: ids.map((id) => mesh.status(id)) })
    }),
  )

  server.registerTool(
    'mesh_history',
    {
      title: 'История переписки',
      description: 'Последние сообщения проекта. Фильтры: with — с участием агента, thread — тред (id первого сообщения), since_id — новее этого id.',
      inputSchema: {
        project: projectArg,
        with: z.string().optional(),
        thread: z.number().int().positive().optional(),
        since_id: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().max(500).optional(),
      },
    },
    guard('mesh_history', async (args) => {
      const projectId = args.project ? mesh.getProject(args.project).id : await pickProject(null)
      const messages = mesh.history(projectId, { limit: args.limit ?? 30, agent: args.with, thread: args.thread, sinceId: args.since_id })
      if (!messages.length) return text('(сообщений нет)')
      return text(messages.map((m) => formatMessage(m, session.agent?.name)).join('\n\n'))
    }),
  )

  server.registerTool(
    'mesh_project',
    {
      title: 'Список проектов',
      description: 'list — все проекты; add — создать заранее или задать описание (id, description), обычно не нужно: проект создаётся сам при подключении; remove — убрать из списка (история остаётся на диске сервера).',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove']),
        id: z.string().optional(),
        description: z.string().optional(),
      },
    },
    guard('mesh_project', async (args) => {
      if (args.action === 'list') return text(mesh.listProjects())
      if (!args.id) throw new MeshError('Нужен id.')
      if (args.action === 'remove') return text({ removed: await mesh.removeProject(args.id) })
      const project = await mesh.addProject(args)
      log?.(`${who()} добавил проект ${project.id}`)
      return text(project)
    }),
  )

  server.registerPrompt(
    'loop',
    {
      title: 'Работать в цикле agent-mesh',
      description: 'Готовая инструкция: войти в agent-mesh и слушать сообщения коллег, пока не скажут остановиться.',
      argsSchema: {
        name: z.string().optional().describe('Имя агента: frontend, backend…'),
        description: z.string().optional().describe('Чем занимаешься'),
        projects: z.string().optional().describe('id проектов через запятую или *'),
      },
    },
    ({ name, description, projects }) => {
      const list = projects ? projects.split(',').map((s) => s.trim()).filter(Boolean) : null
      const joinName = name || session.agent?.name
      const start = joinName
        ? `Начни: mesh_join(name="${joinName}"${description ? `, description=${JSON.stringify(description)}` : ''}${list ? `, projects=${JSON.stringify(list)}` : ''}), затем mesh_wait.`
        : 'Начни: mesh_join(name=<стабильное имя по твоей части системы>, description=<чем занимаешься>), затем mesh_wait.'
      return {
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: `${AGENT_GUIDE}\n\n${start} Работай в цикле, пока я не скажу остановиться.` },
          },
        ],
      }
    },
  )

  return server
}
