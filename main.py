"""Multi-Path Reverse HTTP & SSE Relay Server (deploy on any server with an open port)."""

import asyncio
import base64
import json
import os
import subprocess
import sys
import time
import uuid
from typing import Any

from aiohttp import WSMsgType, web
from dotenv import load_dotenv

load_dotenv()

HOST = os.getenv("HOST", "0.0.0.0").strip() or "0.0.0.0"
PORT = int(os.getenv("PORT", "8080") or 8080)
RELAY_SECRET = os.getenv("RELAY_SECRET", "").strip()
RELAY_ADMIN_TOKEN = os.getenv("RELAY_ADMIN_TOKEN", "").strip()
DEFAULT_RELAY_REPO = "https://github.com/meetvora1883/ludus-relay.git"


def _auto_self_update() -> None:
    if os.getenv("AUTO_SELF_UPDATE", "1").strip().lower() in ("0", "false", "no"):
        return
    if os.getenv("_RELAY_SELF_UPDATED") == "1" or not os.path.isdir(".git"):
        return
    try:
        git_env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
        tok = os.getenv("GITHUB_TOKEN", "").strip()
        prefix = ["git"]
        if tok:
            b64 = base64.b64encode(f"x-access-token:{tok}".encode("utf-8")).decode("ascii")
            prefix = ["git", "-c", f"http.extraHeader=Authorization: Basic {b64}"]
        f = subprocess.run([*prefix, "fetch", "origin", "main", "--quiet"], timeout=12, env=git_env, capture_output=True, text=True)
        if f.returncode != 0:
            return
        lsha = subprocess.check_output(["git", "rev-parse", "HEAD"], timeout=5, text=True).strip()
        rsha = subprocess.check_output(["git", "rev-parse", "origin/main"], timeout=5, text=True).strip()
        if lsha and rsha and lsha != rsha:
            p = subprocess.run([*prefix, "pull", "--ff-only", "origin", "main"], timeout=20, env=git_env, capture_output=True, text=True)
            if p.returncode == 0:
                os.environ["_RELAY_SELF_UPDATED"] = "1"
                os.execv(sys.executable, [sys.executable] + sys.argv)
    except Exception as exc:
        print(f"[relay updater warn] {exc}")


class TunnelBackend:
    def __init__(self, mount: str, name: str, ws: web.WebSocketResponse, remote_ip: str) -> None:
        self.mount = mount
        self.name = name
        self.ws = ws
        self.remote_ip = remote_ip
        self.connected_ts = int(time.time())
        self.requests_total = 0
        self.bytes_forwarded = 0
        self.pending_headers: dict[str, asyncio.Future] = {}
        self.stream_queues: dict[str, asyncio.Queue] = {}


# mount ("/" or "/ludus", etc.) -> TunnelBackend
BACKENDS: dict[str, TunnelBackend] = {}


def _norm_mount(raw: str) -> str:
    m = "/" + (raw or "").strip().strip("/")
    return "/" if m == "/" else m


def _match_backend(req: web.Request) -> tuple[TunnelBackend | None, str, str]:
    """Match longest mount prefix, falling back to cookie/Referer mount for root-relative assets."""
    path = req.path or "/"
    # Longest non-root prefix first
    prefixes = sorted((k for k in BACKENDS.keys() if k != "/"), key=len, reverse=True)
    for pref in prefixes:
        if path == pref or path.startswith(pref + "/"):
            stripped = path[len(pref):] or "/"
            return BACKENDS[pref], stripped, pref

    # Cookie or Referer mount fallback so apps using absolute /api/... or /shared/... work seamlessly
    cookie_m = _norm_mount(req.cookies.get("relay_mount", ""))
    if cookie_m != "/" and cookie_m in BACKENDS:
        return BACKENDS[cookie_m], path, cookie_m
    ref = req.headers.get("Referer", "")
    if ref:
        for pref in prefixes:
            if f"/{pref.strip('/')}/" in ref or ref.rstrip("/").endswith(pref):
                return BACKENDS[pref], path, pref

    if "/" in BACKENDS:
        return BACKENDS["/"], path, "/"
    return None, path, ""


async def handle_relay_ws(request: web.Request) -> web.WebSocketResponse:
    secret = request.headers.get("X-Relay-Secret") or request.query.get("secret", "")
    if RELAY_SECRET and secret != RELAY_SECRET:
        raise web.HTTPUnauthorized(text="Invalid RELAY_SECRET")

    mount = _norm_mount(request.headers.get("X-Relay-Mount") or request.query.get("mount", "/"))
    name = (request.headers.get("X-Relay-Name") or request.query.get("name") or mount).strip()

    ws = web.WebSocketResponse(heartbeat=20.0, max_msg_size=16 * 1024 * 1024)
    await ws.prepare(request)

    old = BACKENDS.get(mount)
    if old and not old.ws.closed:
        await old.ws.close(code=4001, message=b"Replaced by newer connection")

    backend = TunnelBackend(mount=mount, name=name, ws=ws, remote_ip=request.remote or "")
    BACKENDS[mount] = backend
    print(f"[relay] Connected backend '{name}' at mount '{mount}' from {backend.remote_ip}", flush=True)

    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except Exception:
                continue
            mtype = data.get("type")
            rid = str(data.get("id") or "")
            if not rid:
                continue
            if mtype == "resp_start":
                fut = backend.pending_headers.pop(rid, None)
                if fut and not fut.done():
                    fut.set_result(data)
            elif mtype == "resp_chunk":
                q = backend.stream_queues.get(rid)
                if q:
                    raw_b = base64.b64decode(data.get("b64") or "") if data.get("b64") else b""
                    backend.bytes_forwarded += len(raw_b)
                    await q.put(raw_b)
            elif mtype == "resp_end":
                q = backend.stream_queues.get(rid)
                if q:
                    await q.put(None)
            elif mtype == "resp_err":
                fut = backend.pending_headers.pop(rid, None)
                if fut and not fut.done():
                    fut.set_exception(RuntimeError(data.get("error") or "Backend error"))
                q = backend.stream_queues.get(rid)
                if q:
                    await q.put(None)
    finally:
        if BACKENDS.get(mount) is backend:
            BACKENDS.pop(mount, None)
        for fut in backend.pending_headers.values():
            if not fut.done():
                fut.set_exception(ConnectionResetError("Tunnel disconnected"))
        for q in backend.stream_queues.values():
            await q.put(None)
        print(f"[relay] Disconnected backend '{name}' at mount '{mount}'", flush=True)
    return ws


async def handle_relay_status(request: web.Request) -> web.Response:
    if RELAY_ADMIN_TOKEN:
        tok = request.headers.get("X-Relay-Admin") or request.query.get("token", "")
        if tok != RELAY_ADMIN_TOKEN:
            raise web.HTTPUnauthorized(text="Admin token required")
    now_ts = int(time.time())
    items = [
        {
            "mount": b.mount,
            "name": b.name,
            "remote_ip": b.remote_ip,
            "uptime_sec": max(0, now_ts - b.connected_ts),
            "requests_total": b.requests_total,
            "bytes_forwarded": b.bytes_forwarded,
        }
        for b in BACKENDS.values()
    ]
    return web.json_response({"ok": True, "port": PORT, "backends": items})


_DASHBOARD_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ludus Multi-Path Reverse Relay</title>
<style>
body{margin:0;background:#060913;color:#e2e8f0;font-family:system-ui,Segoe UI,sans-serif;padding:20px}
.wrap{max-width:860px;margin:0 auto}
.card{background:#0f172a;border:1px solid rgba(56,189,248,.22);border-radius:14px;padding:16px;margin-bottom:14px}
h1{margin:0 0 6px;font-size:20px}
.muted{color:#94a3b8;font-size:13px}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
input,button{padding:9px 11px;border-radius:9px;border:1px solid rgba(148,163,184,.25);background:#020617;color:#f8fafc;font-size:13px}
button{background:#0284c7;border-color:#38bdf8;font-weight:700;cursor:pointer}
pre{background:#020617;padding:12px;border-radius:10px;overflow:auto;font-size:12.5px;border:1px solid rgba(148,163,184,.18)}
.item{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid rgba(148,163,184,.14);gap:8px;flex-wrap:wrap}
.badge{padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;background:rgba(16,185,129,.18);color:#34d399;border:1px solid rgba(16,185,129,.35)}
a{color:#38bdf8}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>🌐 Ludus Multi-Path Reverse Relay</h1>
    <div class="muted">Forward any private server (without port forwarding) through this Relay's IP &amp; Port under custom paths like <code>/ludus</code>, <code>/bot2</code>, or <code>/</code>.</div>
  </div>
  <div class="card">
    <strong>🔌 Connected Backend Servers</strong>
    <div id="list" class="muted" style="margin-top:8px">Loading...</div>
  </div>
  <div class="card">
    <strong>🛠️ Backend .env Config Generator</strong>
    <div class="muted">Paste these lines into your backend server's <code>.env</code> (e.g. Ludus Notifier) so it connects here automatically:</div>
    <div class="row">
      <input id="gName" value="Ludus Main" placeholder="Server Name">
      <input id="gMount" value="/ludus" placeholder="Mount path (e.g. / or /ludus)">
      <input id="gSec" placeholder="RELAY_SECRET">
      <button onclick="gen()">Generate .env</button>
    </div>
    <pre id="out"></pre>
  </div>
</div>
<script>
async function load(){
  try{
    const r = await fetch('/_relay/status');
    const d = await r.json();
    const list = document.getElementById('list');
    if(!d.backends.length){ list.innerHTML = '<div class="muted">No backend servers connected yet.</div>'; return; }
    list.innerHTML = d.backends.map(b => `
      <div class="item">
        <div><strong>${b.name}</strong> • <a href="${b.mount === '/' ? '/' : b.mount + '/'}" target="_blank">${b.mount}</a><div class="muted">From ${b.remote_ip} • Uptime ${b.uptime_sec}s • ${b.requests_total} reqs</div></div>
        <span class="badge">ONLINE</span>
      </div>`).join('');
  }catch(e){ document.getElementById('list').textContent = 'Auth required or offline'; }
}
function gen(){
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const mount = document.getElementById('gMount').value.trim() || '/';
  const name = document.getElementById('gName').value.trim() || 'Backend';
  const sec = document.getElementById('gSec').value.trim() || '<YOUR_RELAY_SECRET>';
  document.getElementById('out').textContent =
`RELAY_ENABLED=true
RELAY_URL=${proto}//${location.host}/_relay/connect
RELAY_SECRET=${sec}
RELAY_MOUNT_PATH=${mount}
RELAY_NAME=${name}`;
}
gen(); load(); setInterval(load, 5000);
</script>
</body>
</html>"""


async def handle_dashboard(request: web.Request) -> web.Response:
    return web.Response(text=_DASHBOARD_HTML, content_type="text/html")


async def handle_proxy(request: web.Request) -> web.StreamResponse:
    if request.path == "/_relay/connect":
        return await handle_relay_ws(request)
    if request.path == "/_relay/status":
        return await handle_relay_status(request)
    if request.path in ("/_relay", "/_relay/"):
        return await handle_dashboard(request)

    backend, stripped_path, matched_mount = _match_backend(request)
    if backend is None:
        if request.path == "/":
            return await handle_dashboard(request)
        return web.Response(status=502, text=f"No backend connected for path '{request.path}'. Open /_relay for status.")

    rid = uuid.uuid4().hex
    body_bytes = await request.read()
    headers_dict = {
        k: v for k, v in request.headers.items()
        if k.lower() not in ("host", "connection", "transfer-encoding", "content-length")
    }
    headers_dict["X-Forwarded-For"] = request.remote or ""
    headers_dict["X-Relay-Mount"] = matched_mount

    q: asyncio.Queue = asyncio.Queue()
    loop = asyncio.get_running_loop()
    hdr_fut = loop.create_future()
    backend.pending_headers[rid] = hdr_fut
    backend.stream_queues[rid] = q
    backend.requests_total += 1

    try:
        await backend.ws.send_json({
            "type": "req",
            "id": rid,
            "method": request.method,
            "path": stripped_path,
            "query": request.query_string,
            "headers": headers_dict,
            "body_b64": base64.b64encode(body_bytes).decode("ascii") if body_bytes else "",
        })
        start_meta = await asyncio.wait_for(hdr_fut, timeout=30.0)
        status = int(start_meta.get("status") or 200)
        resp_headers = {}
        for k, v in (start_meta.get("headers") or {}).items():
            if k.lower() not in ("transfer-encoding", "content-length", "connection"):
                resp_headers[k] = v

        resp = web.StreamResponse(status=status, headers=resp_headers)
        if matched_mount != "/":
            resp.set_cookie("relay_mount", matched_mount, path="/", max_age=86400, samesite="Lax")
        await resp.prepare(request)

        while True:
            chunk = await asyncio.wait_for(q.get(), timeout=60.0)
            if chunk is None:
                break
            if chunk:
                await resp.write(chunk)
        await resp.write_eof()
        return resp
    except asyncio.TimeoutError:
        return web.Response(status=504, text="Relay backend timed out.")
    except Exception as exc:
        return web.Response(status=502, text=f"Relay error: {exc}")
    finally:
        backend.pending_headers.pop(rid, None)
        backend.stream_queues.pop(rid, None)


def main() -> None:
    _auto_self_update()
    app = web.Application(client_max_size=32 * 1024 * 1024)
    app.router.add_route("*", "/{tail:.*}", handle_proxy)
    print(f"[relay] Starting Multi-Path Reverse Relay on http://{HOST}:{PORT}/ (Dashboard: /_relay)", flush=True)
    web.run_app(app, host=HOST, port=PORT)


if __name__ == "__main__":
    main()
