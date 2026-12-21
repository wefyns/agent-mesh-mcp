import { randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { EmptyResultSchema, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { createMeshServer, trackedRequest, VERSION } from './mcp-server.js'
import { assertId, MeshError } from './store.js'

// Сервер по сети: агенты с разных машин подключаются по URL.
//   http(s)://<host>:7338/mcp?project=shop&name=frontend&description=…
// Авторизация — общий токен: заголовок Authorization: Bearer <токен>, X-Mesh-Token или ?token= в URL.

const MAX_BODY = 1_000_000
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000
const MAX_TRACKED_REQUESTS = 100

// Проверка, жив ли клиент сессии.
const RECENT_MS = 10_000 // столько после последнего запроса считаем живым без ping
const RECONNECT_MS = 3_000 // столько даём клиенту на переоткрытие SSE-потока
const PING_TIMEOUT_MS = 3_000

// Клиент закрыл соединение сразу после ответа — возможно, ещё до того, как его получил.
// Keep-alive соединение живёт дольше, а с «Connection: close» быстрое закрытие — норма и ни о чём не говорит.
const DOUBTFUL_CLOSE_MS = 1_000
const closedAt = new WeakMap() // сокет → когда закрылся

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > MAX_BODY) {
        reject(new MeshError('Тело запроса слишком большое'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!raw) return resolve(undefined)
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(new MeshError(`Некорректный JSON: ${error.message}`))
      }
    })
    req.on('error', reject)
  })

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const rpcError = (res, status, message) => sendJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null })

const isLoopback = (host) => ['127.0.0.1', '::1', 'localhost'].includes(host)

export const parseTokens = (value) =>
  String(value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

const safeEqual = (a, b) => {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

const presentedToken = (req, url) => {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim()
  if (typeof req.headers['x-mesh-token'] === 'string') return req.headers['x-mesh-token'].trim()
  return url.searchParams.get('token')
}

// URL для логов: без токена.
const redact = (url) => {
  const copy = new URL(url)
  if (copy.searchParams.has('token')) copy.searchParams.set('token', '***')
  return `${copy.pathname}${copy.search}`
}

// /mcp?project=a,b&name=frontend&description=…  или  /mcp/<project>?name=…
export const parsePreset = (url) => {
  const pathProject = url.pathname.startsWith('/mcp/') ? decodeURIComponent(url.pathname.slice(5)) : null
  const rawProjects = url.searchParams.get('project') ?? url.searchParams.get('projects') ?? pathProject
  const projects = rawProjects ? rawProjects.split(',').map((s) => s.trim()).filter(Boolean) : null
  const name = url.searchParams.get('name') || null
  if (name) assertId(name, 'имя агента (name в URL)')
  return {
    projects,
    name,
    description: url.searchParams.get('description') || '',
    client: url.searchParams.get('client') || null,
  }
}

// Следим за судьбой ответов: оборвалось соединение или клиент отменил вызов — mesh_wait вернёт сообщения в очередь.
const trackRequests = (entry, body, req, res) => {
  const opened = []
  const { socket } = req
  const keepAlive = req.httpVersion !== '1.0' && !/\bclose\b/i.test(req.headers.connection ?? '')
  for (const message of Array.isArray(body) ? body : [body]) {
    if (message?.method === 'notifications/cancelled') entry.requests.get(message.params?.requestId)?.lost.abort()
    else if (message?.method && message.id !== undefined) {
      const request = trackedRequest()
      entry.requests.delete(message.id)
      entry.requests.set(message.id, request)
      opened.push(request)
    }
  }
  // Законченные храним ещё немного: отмена может прийти сразу после ответа.
  while (entry.requests.size > MAX_TRACKED_REQUESTS) entry.requests.delete(entry.requests.keys().next().value)

  entry.inflight += 1
  res.on('finish', () => {
    const finishedAt = Date.now()
    for (const request of opened) {
      request.finished = true
      request.isDoubtful = () => keepAlive && closedAt.has(socket) && closedAt.get(socket) - finishedAt < DOUBTFUL_CLOSE_MS
    }
  })
  res.on('close', () => {
    entry.inflight -= 1
    for (const request of opened) if (!request.finished) request.lost.abort()
  })
}

const trackStream = (entry, res) => {
  entry.streams += 1
  res.on('close', () => {
    entry.streams -= 1
    entry.streamClosedAt = Date.now()
  })
}

// Жив ли клиент: есть открытое соединение, а если давно молчит — отвечает ли на MCP ping.
// Клиент без SSE-потока проверить нельзя, между вызовами он считается пропавшим.
const isClientAlive = async (entry, { certain }) => {
  if (entry.inflight > 0) return true
  if (entry.streams === 0) return !certain && Date.now() - entry.streamClosedAt < RECONNECT_MS
  if (Date.now() - entry.lastActive < RECENT_MS) return true
  return entry.mcp.server.request({ method: 'ping' }, EmptyResultSchema, { timeout: PING_TIMEOUT_MS }).then(
    () => true,
    () => false,
  )
}

const timeStamp = () => new Date().toLocaleTimeString('ru-RU', { hour12: false })

export async function serveHttp({ mesh, host = '127.0.0.1', port = 7338, token = '', insecure = false, allowedOrigins = [], log = null }) {
  const tokens = parseTokens(token)
  if (!tokens.length && !isLoopback(host) && !insecure) {
    throw new MeshError(
      `Сервер слушает ${host} — снаружи без токена нельзя. Задай MESH_TOKEN (сгенерировать: agent-mesh token) или --token. ` +
        'Осознанно без токена (например, закрытая сеть) — флаг --insecure.',
    )
  }
  const sessions = new Map()
  const say = (message) => log?.(`[${timeStamp()}] ${message}`)
  const onProject = (id) => say(`новый проект: ${id}`)
  mesh.events.on('project', onProject)

  // keepAlive: пропавшая машина (без FIN) обнаружится меньше чем за минуту, а не через часы.
  const server = http.createServer({ keepAlive: true, keepAliveInitialDelay: 30_000 }, async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname === '/health') return sendJson(res, 200, { ok: true, name: 'agent-mesh', version: VERSION })
      if (url.pathname !== '/mcp' && !url.pathname.startsWith('/mcp/')) return sendJson(res, 404, { error: 'not found' })

      // Браузерные страницы не должны дотягиваться до сервера (DNS rebinding, CSRF). MCP-клиенты Origin не шлют.
      const origin = req.headers.origin
      if (origin && !allowedOrigins.includes(origin)) return sendJson(res, 403, { error: 'origin not allowed' })

      if (tokens.length) {
        const presented = presentedToken(req, url)
        if (!presented || !tokens.some((t) => safeEqual(t, presented))) {
          say(`✖ ${presented ? 'неверный токен' : 'нет токена'}: ${req.socket.remoteAddress} ${redact(url)}`)
          return sendJson(res, 401, { error: 'unauthorized: нужен токен (Authorization: Bearer <токен>, X-Mesh-Token или ?token=)' })
        }
      }

      const sessionId = req.headers['mcp-session-id']
      let entry = sessionId ? sessions.get(sessionId) : null
      if (entry) entry.lastActive = Date.now()

      if (req.method === 'POST') {
        const body = await readBody(req)
        if (!entry) {
          if (!isInitializeRequest(body)) {
            return rpcError(res, 404, 'Сессия не найдена (сервер перезапускался?). Переподключись: начни с initialize.')
          }
          let preset
          try {
            preset = parsePreset(url)
            if (preset.projects) preset.projects = await mesh.resolveProjects(preset.projects)
          } catch (error) {
            say(`✖ отказ в подключении ${redact(url)}: ${error.message}`)
            return rpcError(res, 400, error.message)
          }
          const clientName = body?.params?.clientInfo?.name ?? 'client'
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => {
              sessions.set(id, entry)
              say(
                `+ ${clientName} подключился с ${req.socket.remoteAddress}` +
                  (preset.name ? ` как ${preset.name}` : '') +
                  (preset.projects ? ` → ${preset.projects.join(', ')}` : ''),
              )
            },
          })
          const meshSessionId = randomUUID()
          const requests = new Map()
          const mcp = createMeshServer({ mesh, preset, clientHint: preset.client || clientName, log: say, sessionId: meshSessionId, requests })
          entry = { transport, mcp, clientName, requests, inflight: 0, streams: 0, streamClosedAt: 0, lastActive: Date.now() }
          const current = entry
          mesh.registerSession(meshSessionId, (options) => isClientAlive(current, options))
          transport.onclose = () => {
            mesh.unregisterSession(meshSessionId)
            if (transport.sessionId && sessions.delete(transport.sessionId)) say(`- ${clientName}${preset.name ? ` (${preset.name})` : ''} отключился`)
          }
          await mcp.connect(transport)
        }
        trackRequests(entry, body, req, res)
        return entry.transport.handleRequest(req, res, body)
      }

      if (!entry) return rpcError(res, 404, 'Сессия не найдена')
      if (req.method === 'GET') trackStream(entry, res)
      return entry.transport.handleRequest(req, res)
    } catch (error) {
      if (!res.headersSent) sendJson(res, error instanceof MeshError ? 400 : 500, { error: String(error?.message ?? error) })
    }
  })

  server.on('connection', (socket) => socket.once('close', () => closedAt.set(socket, Date.now())))

  // mesh_wait держит запрос до MESH_MAX_WAIT_SEC — снимаем стандартные таймауты Node.
  server.requestTimeout = 0
  server.timeout = 0

  // Клиенты, которые пропали без DELETE, не копятся вечно.
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [id, entry] of sessions) {
      if (now - entry.lastActive > SESSION_IDLE_MS) {
        sessions.delete(id)
        entry.transport.close().catch(() => {})
      }
    }
  }, 10 * 60 * 1000)
  sweep.unref()

  server.stop = async () => {
    clearInterval(sweep)
    mesh.events.off('project', onProject)
    for (const entry of sessions.values()) await entry.transport.close().catch(() => {})
    sessions.clear()
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
  }
  server.sessions = sessions

  await new Promise((resolve, reject) => {
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') reject(new MeshError(`Порт ${port} занят — agent-mesh уже запущен? Проверь: curl http://${isLoopback(host) ? host : '127.0.0.1'}:${port}/health`))
      else reject(error)
    })
    server.listen(port, host, resolve)
  })
  return server
}
