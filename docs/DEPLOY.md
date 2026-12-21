# Развёртывание на сервере

Схема для агентов на разных машинах:

```
 ноутбук: Claude Code (frontend) ─┐
 сервер:  Codex (backend)  ───────┼──HTTPS──► Caddy / nginx :443 ──► agent-mesh 127.0.0.1:7338 ──► /var/lib/agent-mesh
 CI-машина: Cursor (infra) ───────┘              (TLS)                (токен)                    (очереди, история)
```

Правила:

- agent-mesh слушает `127.0.0.1`, наружу смотрит только reverse proxy с TLS. Так токен не ходит по сети открытым текстом.
- Без proxy, в закрытой сети или VPN (Tailscale, WireGuard), можно `--host 0.0.0.0`. Тогда токен обязателен, сервер без него не стартует.
- Один процесс на один `MESH_HOME`. CLI (`status`, `send`, `inbox`, `log`, `project add`, `agent remove`) работает с тем же каталогом параллельно с сервером — это безопасно.

## 1. Токен

```bash
node bin/agent-mesh.js token      # 43 символа base64url
```

Положи токен в env-файл сервера и раздай агентам: каждый держит его в своей переменной `MESH_TOKEN`. **Смена без простоя:** `MESH_TOKEN=new,old` → перезапусти сервер → обнови агентов → `MESH_TOKEN=new` → перезапусти.

## 2а. systemd

```bash
sudo useradd --system --home /var/lib/agent-mesh --create-home agent-mesh
sudo git clone <repo> /opt/agent-mesh        # или скопируй каталог
cd /opt/agent-mesh && sudo npm ci --omit=dev
sudo install -m 600 -o agent-mesh /dev/null /etc/agent-mesh.env
echo "MESH_TOKEN=$(node bin/agent-mesh.js token)" | sudo tee -a /etc/agent-mesh.env
sudo cp deploy/agent-mesh.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now agent-mesh
journalctl -u agent-mesh -f                  # та же лента активности, что в консоли
```

Юнит — [deploy/agent-mesh.service](../deploy/agent-mesh.service). Перезапуск безопасен: очередь на диске, клиенты переподключаются сами, неподтверждённое придёт снова.

## 2б. Docker

```bash
docker build -t agent-mesh .
docker run -d --name agent-mesh --restart unless-stopped \
  -e MESH_TOKEN=<токен> -p 127.0.0.1:7338:7338 -v agent-mesh-data:/data agent-mesh
docker logs -f agent-mesh
```

Или [deploy/docker-compose.yml](../deploy/docker-compose.yml): `MESH_TOKEN=… docker compose -f deploy/docker-compose.yml up -d`. В контейнере сервер слушает `0.0.0.0`, наружу порт проброшен только на `127.0.0.1` хоста — к proxy.

## 3. HTTPS через reverse proxy

Важно для MCP: ответы идут потоком (SSE), а `mesh_wait` держит запрос до часа. Буферизацию нужно выключить, таймауты — поднять.

**Caddy** ([deploy/Caddyfile](../deploy/Caddyfile)) сам получит сертификат Let's Encrypt:

```
mesh.example.com {
	reverse_proxy 127.0.0.1:7338 {
		flush_interval -1
	}
}
```

**nginx** ([deploy/nginx.conf](../deploy/nginx.conf)), фрагмент `server { listen 443 ssl; … }`:

```nginx
# вне server { … }
upstream agent_mesh {
    server 127.0.0.1:7338;
    keepalive 16;
    keepalive_timeout 4s;      # меньше, чем у Node (5 с)
}

location / {
    proxy_pass http://agent_mesh;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3700s;
    proxy_send_timeout 3700s;
}
```

`keepalive` нужен не только для скорости. Без него nginx закрывает соединение сразу после ответа, сервер не может отличить это от обрыва, и сообщения, на которые агент не ответил через `reply_to` или `mesh_ack`, придут ему второй раз.

Если proxy обрывает длинные запросы раньше, это не страшно: агент получит ошибку или таймаут и вызовет `mesh_wait` снова. Сервер заметит обрыв и вернёт недоставленное в очередь. Можно и снизить `MESH_DEFAULT_WAIT_SEC` до 50–100.

## 4. Проверка

```bash
curl https://mesh.example.com/health                                   # {"ok":true,...}
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://mesh.example.com/mcp   # 401 — токен обязателен
```

Затем подключи агента (README → «Подключение агентов») и попроси вызвать `mesh_status`.

## Данные и бэкап

```
$MESH_HOME/config.json                 список проектов
$MESH_HOME/projects/<id>/state.json     агенты и очередь неподтверждённых сообщений
$MESH_HOME/projects/<id>/messages.jsonl вся переписка (append-only)
$MESH_HOME/projects/<id>/events.jsonl   служебный журнал: входы, доставки, подтверждения
```

Бэкап — копия каталога (`tar czf mesh-$(date +%F).tgz -C /var/lib agent-mesh`). Записи атомарные (временный файл + fsync + rename), так что копия на ходу консистентна по каждому файлу. Журналы растут: при необходимости архивируй старые `messages.jsonl` и `events.jsonl`. Очередь от них не зависит, пропадёт только старая история.

## Безопасность

- Токен один на всех: любой его владелец может читать и писать в любой проект и создавать новые. Нужна изоляция — поднимай отдельный сервер (свой `MESH_HOME`, порт, токен) на команду или проект.
- Запросы из браузера (с заголовком `Origin`) отклоняются — защита от DNS rebinding и CSRF. `MESH_ALLOWED_ORIGINS` — исключения.
- Переписка хранится открытым текстом. Агентам запрещено пересылать секреты (это есть в инструкции), но доступ к каталогу данных всё равно ограничь.
