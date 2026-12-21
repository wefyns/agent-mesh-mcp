import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { serveHttp } from './http.js'
import { Mesh } from './mesh.js'
import { formatMessage } from './protocol.js'
import { getSettings } from './settings.js'
import { MeshError } from './store.js'

const HELP = `agent-mesh — переписка AI-агентов между собой (frontend ↔ backend ↔ infra…), по проектам.

Сервер:
  agent-mesh start [--host 127.0.0.1] [--port 7338] [--token <токен>] [--insecure]
      --host 0.0.0.0 — слушать все интерфейсы (тогда нужен токен: MESH_TOKEN или --token)
      URL для агента: http://<host>:7338/mcp — общий проект main,
      свой проект и постоянное имя: …/mcp?project=<id>&name=<имя>. Проект создаётся сам при подключении.
  agent-mesh token                      сгенерировать случайный токен

Проекты:
  agent-mesh project add <id> [--description "…"]       создать заранее или задать описание (не обязательно)
  agent-mesh project list
  agent-mesh project remove <id>

Человеку (на машине сервера, работает и при запущенном сервере):
  agent-mesh status [project] [--json]
  agent-mesh send <project> <to|*> "<текст>" [--from user] [--reply-to <id>]
  agent-mesh inbox [project] [--name user] [--keep]      ответы тебе; --keep — не отмечать прочитанными
  agent-mesh log <project> [--limit 30] [--with <агент>] [--thread <id>] [--json]
  agent-mesh agent remove <project> <имя>                убрать агента и его очередь (история остаётся)
  agent-mesh doctor

Env: MESH_HOME (~/.agent-mesh), MESH_HOST, MESH_PORT, MESH_TOKEN, MESH_DEFAULT_WAIT_SEC, MESH_MAX_WAIT_SEC,
     MESH_ALLOWED_ORIGINS. Подробно: README.md.`

// Флаги без значения: следующий аргумент — уже не их (`status --json shop`).
const BOOLEAN_FLAGS = new Set(['json', 'insecure', 'keep'])

const parseArgs = (argv) => {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--')) flags[key] = true
      else {
        flags[key] = next
        i += 1
      }
    } else positional.push(arg)
  }
  return { positional, flags }
}

const HUMAN = { description: 'человек (CLI)', client: 'cli' }

const unreadFor = (mesh, projectId, name) => mesh.store.readProject(projectId).inbox.filter((e) => e.to === name)

const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`)

const formatStatus = (board) => {
  const lines = [`# ${board.project}${board.description ? ` — ${board.description}` : ''}  (сообщений: ${board.last_message_id})`]
  if (!board.agents.length) lines.push('  (агенты ещё не подключались)')
  for (const a of board.agents) {
    const activity = { waiting: 'ждёт', working: 'работает', idle: 'не ждёт' }[a.activity]
    lines.push(
      `  ${a.name.padEnd(14)} ${activity.padEnd(9)} был ${a.last_seen_sec ?? '?'} с назад` +
        `${a.pending ? `  в очереди: ${a.pending}` : ''}${a.description ? `  — ${a.description}` : ''}`,
    )
    for (const w of a.working_on) lines.push(`     над #${w.id} от ${w.from}: ${w.preview.split('\n')[0]}`)
  }
  return lines.join('\n')
}

// Действия других процессов (CLI send) — читаем хвост events.jsonl; свои уже залогированы.
const tailEvents = (mesh, onEvent) => {
  const offsets = new Map()
  const scan = () => {
    for (const id of Object.keys(mesh.listProjects())) {
      const file = mesh.store.eventsFile(id)
      let size = 0
      try {
        size = fs.statSync(file).size
      } catch {
        if (!offsets.has(file)) offsets.set(file, 0)
        continue
      }
      if (!offsets.has(file)) {
        offsets.set(file, size)
        continue
      }
      const from = offsets.get(file)
      if (size <= from) {
        offsets.set(file, size)
        continue
      }
      const fd = fs.openSync(file, 'r')
      const buffer = Buffer.alloc(size - from)
      fs.readSync(fd, buffer, 0, buffer.length, from)
      fs.closeSync(fd)
      const textChunk = buffer.toString('utf8')
      const complete = textChunk.lastIndexOf('\n') + 1
      offsets.set(file, from + Buffer.byteLength(textChunk.slice(0, complete)))
      for (const line of textChunk.slice(0, complete).split('\n').filter(Boolean)) {
        try {
          const event = JSON.parse(line)
          if (event.pid !== process.pid && event.type === 'send') onEvent({ project: id, ...event })
        } catch {
          // недописанная строка — пропускаем
        }
      }
    }
  }
  scan()
  setInterval(scan, 1000).unref()
}

export async function runCli(argv) {
  const [command, ...rest] = argv
  const { positional, flags } = parseArgs(rest)
  const settings = getSettings()
  const mesh = new Mesh({ settings })

  try {
    switch (command) {
      case 'start': {
        const host = flags.host || settings.host
        const port = Number(flags.port || settings.port)
        const token = typeof flags.token === 'string' ? flags.token : settings.token
        const log = (line) => process.stdout.write(`${line}\n`)
        const server = await serveHttp({
          mesh,
          host,
          port,
          token,
          insecure: Boolean(flags.insecure),
          allowedOrigins: (process.env.MESH_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
          log,
        })
        const shownHost = host === '0.0.0.0' || host === '::' ? '<адрес-сервера>' : host
        const base = `http://${shownHost}:${port}/mcp`
        const projects = Object.keys(mesh.listProjects())
        print(
          [
            `agent-mesh запущен: ${base}   (слушает ${host}:${port}, данные: ${settings.home})`,
            token ? 'Доступ по токену: Authorization: Bearer <MESH_TOKEN>.' : 'Без токена: только для этой машины.',
            projects.length
              ? `Проекты: ${projects.join(', ')}. Свой для агента: ${base}?project=<id>&name=<имя>`
              : `Вставь этот URL в конфиг агента: он попадёт в общий проект main. Свой проект: ${base}?project=<id> — создастся сам.`,
            'Ctrl+C — остановить. Ниже — активность агентов.',
            '',
          ].join('\n'),
        )
        for (const id of projects) {
          const board = mesh.status(id)
          if (board.agents.length) print(formatStatus(board))
        }
        tailEvents(mesh, (e) => log(`[${new Date(e.at).toLocaleTimeString('ru-RU', { hour12: false })}] ${e.from} → ${e.to === '*' ? 'всем' : e.to} [${e.project} #${e.id}] (CLI)`))
        const stop = async () => {
          log('agent-mesh остановлен.')
          await server.stop().catch(() => {})
          process.exit(0)
        }
        process.on('SIGINT', stop)
        process.on('SIGTERM', stop)
        return
      }
      case 'token':
        return print(randomBytes(32).toString('base64url'))
      case 'project': {
        const [action, id] = positional
        if (action === 'list' || !action) return print(mesh.listProjects())
        if (action === 'add') {
          if (!id) throw new MeshError('Использование: agent-mesh project add <id> [--description "…"]')
          return print(await mesh.addProject({ id, description: typeof flags.description === 'string' ? flags.description : '' }))
        }
        if (action === 'remove') return print({ removed: await mesh.removeProject(id) })
        throw new MeshError(`Неизвестное действие project ${action}`)
      }
      case 'status': {
        const ids = positional[0] ? [mesh.getProject(positional[0]).id] : Object.keys(mesh.listProjects())
        const boards = ids.map((id) => mesh.status(id))
        if (flags.json) return print(boards)
        return print(boards.map(formatStatus).join('\n\n') || 'Проектов пока нет: появятся, когда подключится первый агент.')
      }
      case 'send': {
        const [project, to, ...words] = positional
        const body = words.join(' ')
        if (!project || !to || !body) throw new MeshError('Использование: agent-mesh send <project> <to|*> "<текст>"')
        const from = { name: typeof flags.from === 'string' ? flags.from : 'user', ...HUMAN }
        const result = await mesh.send(mesh.getProject(project).id, from, { to, body, replyTo: flags['reply-to'] ? Number(flags['reply-to']) : null })
        for (const w of result.warnings) process.stderr.write(`⚠ ${w}\n`)
        print(`Отправлено #${result.message.id} → ${result.message.to === '*' ? `всем (${result.message.recipients.join(', ')})` : result.message.to}`)
        const unread = unreadFor(mesh, project, from.name).length
        if (unread) print(`Непрочитанных для тебя: ${unread} — agent-mesh inbox ${project}${from.name === 'user' ? '' : ` --name ${from.name}`}`)
        return
      }
      case 'inbox': {
        const name = typeof flags.name === 'string' ? flags.name : 'user'
        const ids = positional[0] ? [mesh.getProject(positional[0]).id] : Object.keys(mesh.listProjects())
        const shown = []
        const read = new Map()
        for (const id of ids) {
          const known = mesh.store.readProject(id).agents[name]
          if (known && known.client !== HUMAN.client) throw new MeshError(`«${name}» в проекте ${id} — агент, его очередь читает он сам. Посмотреть переписку: agent-mesh log ${id} --with ${name}`)
          const unread = unreadFor(mesh, id, name)
          if (!unread.length) continue
          shown.push(...unread.map((e) => formatMessage(e.message, name)))
          read.set(id, unread.map((e) => e.id))
        }
        print(shown.join('\n\n') || '(новых сообщений нет)')
        if (!flags.keep) for (const [id, unread] of read) await mesh.ack(id, { name, ...HUMAN }, unread)
        return
      }
      case 'agent': {
        const [action, project, name] = positional
        if (action !== 'remove' || !project || !name) throw new MeshError('Использование: agent-mesh agent remove <project> <имя>')
        const { dropped } = await mesh.removeAgent(mesh.getProject(project).id, name)
        return print(`Агент ${name} убран из ${project}.${dropped.length ? ` Из его очереди удалено: #${dropped.join(', #')} (в истории остались).` : ''}`)
      }
      case 'log': {
        const [project] = positional
        if (!project) throw new MeshError('Использование: agent-mesh log <project>')
        const messages = mesh.history(mesh.getProject(project).id, {
          limit: Number(flags.limit || 30),
          agent: typeof flags.with === 'string' ? flags.with : null,
          thread: flags.thread ? Number(flags.thread) : null,
        })
        if (flags.json) return print(messages)
        return print(messages.map((m) => formatMessage(m)).join('\n\n') || '(пусто)')
      }
      case 'doctor':
        return print({
          node: process.version,
          home: settings.home,
          config: mesh.store.configFile,
          projects: mesh.listProjects(),
          settings: { ...settings, token: settings.token ? '***' : '' },
          bin: process.argv[1],
        })
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        return print(HELP)
      default:
        throw new MeshError(`Неизвестная команда «${command}».\n\n${HELP}`)
    }
  } catch (error) {
    process.stderr.write(`${error instanceof MeshError ? error.message : error?.stack ?? error}\n`)
    process.exitCode = 1
  }
}
