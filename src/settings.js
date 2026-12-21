import os from 'node:os'
import path from 'node:path'

// Все настройки — через env (удобно для systemd EnvironmentFile и docker -e). Флаги CLI их перекрывают.
const num = (name, fallback) => {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export const getSettings = () => ({
  // Где лежат реестр проектов, очереди и история. Один каталог на сервер.
  home: path.resolve(process.env.MESH_HOME || path.join(os.homedir(), '.agent-mesh')),
  // Сетевой адрес. 127.0.0.1 — только эта машина; 0.0.0.0 — все интерфейсы (тогда токен обязателен).
  host: process.env.MESH_HOST || '127.0.0.1',
  port: num('MESH_PORT', 7338),
  // Общий токен доступа. Несколько через запятую — для плавной смены токена.
  token: process.env.MESH_TOKEN || '',
  // Таймаут mesh_wait по умолчанию и потолок, который может попросить агент.
  defaultWaitSec: num('MESH_DEFAULT_WAIT_SEC', 300),
  maxWaitSec: num('MESH_MAX_WAIT_SEC', 3600),
  // Подстраховочный опрос очереди во время ожидания (основное пробуждение — мгновенное, по событию).
  pollMs: num('MESH_POLL_MS', 1000),
  // Как часто слать progress-уведомления и обновлять «я на связи» во время ожидания.
  progressSec: num('MESH_PROGRESS_SEC', 20),
  heartbeatSec: num('MESH_HEARTBEAT_SEC', 30),
  // Сколько сообщений максимум отдаёт один mesh_wait.
  maxBatch: num('MESH_MAX_BATCH', 20),
  // Лимит длины одного сообщения: подробности — в коммитах, PR, файлах.
  maxMessageChars: num('MESH_MAX_MESSAGE_CHARS', 8000),
  // Сколько последних сообщений держать в state.json для reply_to (вся история — в messages.jsonl).
  keepRecent: num('MESH_KEEP_RECENT', 500),
})
