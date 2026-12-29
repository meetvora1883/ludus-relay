require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { WebSocketServer } = require('ws');

const HOST = (process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';
const PORT = parseInt(process.env.PORT || '9339', 10) || 9339;
const RELAY_SECRET = (process.env.RELAY_SECRET || '').trim();
const RELAY_ADMIN_TOKEN = (process.env.RELAY_ADMIN_TOKEN || '').trim();
const RELAY_ADMIN_PATH = normMount(process.env.RELAY_ADMIN_PATH || '/_relay');

const BACKENDS = new Map();

function normMount(raw) {
  const m = '/' + String(raw || '').trim().replace(/^\/+|\/+$/g, '');
  return m === '/' ? '/' : m;
}

function parseCookies(cookieHdr) {
  const out = {};
  if (!cookieHdr) return out;
  for (const part of String(cookieHdr).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function matchBackend(reqUrl, headers) {
  const path = reqUrl.pathname || '/';
  const prefixes = [...BACKENDS.keys()].filter((k) => k !== '/').sort((a, b) => b.length - a.length);
  for (const pref of prefixes) {
    if (path === pref || path.startsWith(pref + '/')) {
      return { backend: BACKENDS.get(pref), strippedPath: path.slice(pref.length) || '/', mount: pref };
    }
  }
  const isAssetOrApi = /^\/(api|shared|web|assets|favicon)(\/|$|\.)/i.test(path);
  if (isAssetOrApi) {
    const cookies = parseCookies(headers.cookie);
    const cm = normMount(cookies.relay_mount || '');
    if (cm !== '/' && BACKENDS.has(cm)) {
      return { backend: BACKENDS.get(cm), strippedPath: path, mount: cm };
    }
    const ref = String(headers.referer || '');
    if (ref) {
      for (const pref of prefixes) {
        if (ref.includes('/' + pref.slice(1) + '/') || ref.replace(/\/+$/, '').endsWith(pref)) {
          return { backend: BACKENDS.get(pref), strippedPath: path, mount: pref };
        }
      }
    }
  }
  if (BACKENDS.has('/')) return { backend: BACKENDS.get('/'), strippedPath: path, mount: '/' };
  return { backend: null, strippedPath: path, mount: '' };
}

function fmtBytes(b) {
  if (!b || b < 1024) return `${b || 0} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(2)} MB`;
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ludus Multi-Path Reverse Relay</title>
<style>
:root{--bg:#040711;--card:#0b1222;--line:rgba(56,189,248,.22);--acc:#38bdf8;--ok:#34d399;--txt:#f1f5f9;--mut:#94a3b8}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(circle at 15% 0%,rgba(56,189,248,.12),transparent 45%),var(--bg);color:var(--txt);font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:18px}
.wrap{max-width:960px;margin:0 auto}
.card{background:rgba(11,18,34,.92);backdrop-filter:blur(12px);border:1px solid var(--line);border-radius:16px;padding:18px;margin-bottom:16px;box-shadow:0 12px 32px rgba(0,0,0,.45);animation:fadeUp .35s ease both}
@keyframes fadeUp{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.5;transform:scale(1.25)}}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--ok);margin-right:6px;animation:pulse 1.8s infinite}
h1{margin:0 0 6px;font-size:21px;letter-spacing:-.02em}
.muted{color:var(--mut);font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-top:12px}
label{display:block;font-size:11.5px;color:var(--mut);margin-bottom:4px;font-weight:600}
input,select,button{width:100%;padding:10px 12px;border-radius:10px;border:1px solid rgba(148,163,184,.25);background:#020617;color:var(--txt);font-size:13px;outline:none;transition:border-color .2s,transform .15s}
input:focus,select:focus{border-color:var(--acc)}
button{width:auto;background:linear-gradient(135deg,#0284c7,#2563eb);border:1px solid rgba(56,189,248,.5);font-weight:700;cursor:pointer}
button:active{transform:scale(.97)}
.btn-ghost{background:rgba(15,23,42,.9);border-color:rgba(148,163,184,.28)}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0 8px}
.tab{padding:7px 12px;border-radius:9px;font-size:12px;font-weight:700;background:#020617;border:1px solid rgba(148,163,184,.22);color:var(--mut);cursor:pointer}
.tab.active{background:rgba(56,189,248,.16);color:#7dd3fc;border-color:var(--acc)}
pre{background:#020617;padding:13px;border-radius:11px;overflow:auto;font-size:12.5px;line-height:1.45;border:1px solid rgba(148,163,184,.2);margin:0;color:#e2e8f0}
.item{display:flex;justify-content:space-between;align-items:center;padding:12px;border-radius:12px;background:rgba(2,6,23,.65);border:1px solid rgba(148,163,184,.15);margin-bottom:8px;gap:10px;flex-wrap:wrap}
.badge{padding:4px 10px;border-radius:999px;font-size:11px;font-weight:800;background:rgba(16,185,129,.16);color:var(--ok);border:1px solid rgba(16,185,129,.4)}
a{color:var(--acc);text-decoration:none;font-weight:600}
a:hover{text-decoration:underline}
.top-row{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.toast{position:fixed;bottom:18px;right:18px;background:#0f172a;border:1px solid var(--acc);color:#fff;padding:10px 14px;border-radius:10px;font-size:13px;font-weight:700;display:none;z-index:99}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <div class="top-row">
      <div>
        <h1>🌐 Ludus Multi-Path Reverse Relay</h1>
        <div class="muted">Tunnel multiple private servers behind <strong>one public IP:Port</strong> using custom paths like <code>/ludus</code>, <code>/bot2</code>, or <code>/</code>.</div>
      </div>
      <span class="badge"><span class="dot"></span>RELAY ONLINE</span>
    </div>
    <div class="grid" style="margin-top:12px">
      <div class="item" style="margin:0"><div><div class="muted">Relay Endpoint</div><strong id="rHost">—</strong></div></div>
      <div class="item" style="margin:0"><div><div class="muted">Dashboard Path</div><strong><code>${RELAY_ADMIN_PATH}</code></strong></div></div>
      <div class="item" style="margin:0"><div><div class="muted">Connected Backends</div><strong id="rCount">0</strong></div></div>
    </div>
  </div>

  <div class="card">
    <div class="top-row" style="margin-bottom:10px">
      <strong>🔌 Connected Backend Servers</strong>
      <button class="btn-ghost" onclick="load()">↻ Refresh</button>
    </div>
    <div id="list" class="muted">Loading backends...</div>
  </div>

  <div class="card">
    <strong>🛠️ Connect a New Server — Config &amp; Demo Scripts</strong>
    <div class="muted">Fill in the boxes below (auto-cached in your browser) to generate ready-to-run connection configs &amp; demo scripts:</div>
    <div class="grid">
      <div><label>Server Name</label><input id="gName" value="Ludus Main" placeholder="e.g. Ludus Main" oninput="saveGen()"></div>
      <div><label>Mount Path</label><input id="gMount" value="/ludus" placeholder="/ludus or /" oninput="saveGen()"></div>
      <div><label>Relay Secret</label><input id="gSec" placeholder="RELAY_SECRET" oninput="saveGen()"></div>
      <div><label>Backend Local Port</label><input id="gLocalPort" value="3227" placeholder="e.g. 3227" oninput="saveGen()"></div>
      <div><label>Custom Admin Path</label><input id="gAdminPath" value="${RELAY_ADMIN_PATH}" placeholder="/_relay" oninput="saveGen()"></div>
    </div>
    <div class="tabs">
      <button type="button" class="tab active" onclick="setTab('env', this)">📄 .env (Ludus Notifier)</button>
      <button type="button" class="tab" onclick="setTab('node', this)">🟩 Node.js Demo</button>
      <button type="button" class="tab" onclick="setTab('python', this)">🐍 Python Demo</button>
      <button type="button" class="tab" onclick="setTab('curl', this)">🧪 Test Commands</button>
      <button type="button" style="margin-left:auto" onclick="copyScript()">📋 Copy Script</button>
    </div>
    <pre id="out"></pre>
  </div>
</div>
<div id="toast" class="toast"></div>
<script>
const CACHE_KEY = 'ludus_relay_ui_cache_v1';
let curTab = 'env';
function showToast(m){ const t=document.getElementById('toast'); t.textContent=m; t.style.display='block'; setTimeout(()=>t.style.display='none',2200); }
function restoreCache(){
  try{
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    if(c.name) gName.value = c.name;
    if(c.mount) gMount.value = c.mount;
    if(c.sec !== undefined) gSec.value = c.sec;
    if(c.port) gLocalPort.value = c.port;
    if(c.adminPath) gAdminPath.value = c.adminPath;
  }catch(_){}
}
function saveGen(){
  try{
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      name: gName.value, mount: gMount.value, sec: gSec.value, port: gLocalPort.value, adminPath: gAdminPath.value
    }));
  }catch(_){}
  renderScript();
}
function setTab(t, btn){
  curTab = t;
  document.querySelectorAll('.tab').forEach(b=>b.classList.remove('active'));
  if(btn) btn.classList.add('active');
  renderScript();
}
function renderScript(){
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const httpProto = location.protocol;
  const host = location.host;
  let mount = '/' + (gMount.value || '').trim().replace(/^\\/+|\\/+$/g, '');
  if(!mount) mount = '/';
  const name = (gName.value || 'My Server').trim();
  const sec = (gSec.value || '<YOUR_RELAY_SECRET>').trim();
  const lport = (gLocalPort.value || '3227').trim();
  const apath = '/' + (gAdminPath.value || '_relay').trim().replace(/^\\/+|\\/+$/g, '');
  const baseHttp = httpProto + '//' + host + (mount === '/' ? '' : mount);
  let txt = '';
  if(curTab === 'env'){
    txt = \`# Paste into your Backend Server .env
RELAY_ENABLED=true
RELAY_URL=\${proto}//\${host}/_relay/connect
RELAY_SECRET=\${sec}
RELAY_MOUNT_PATH=\${mount}
RELAY_NAME=\${name}
PUBLIC_DASHBOARD_URL=\${baseHttp}

# Optional on Relay Server .env:
# RELAY_ADMIN_PATH=\${apath}\`;
  } else if(curTab === 'node'){
    txt = \`// npm install ws
const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');
const ws = new WebSocket('\${proto}//\${host}/_relay/connect', {
  headers: { 'X-Relay-Secret': '\${sec}', 'X-Relay-Mount': '\${mount}', 'X-Relay-Name': '\${name}' }
});
ws.on('open', () => console.log('Connected to Relay at \${mount}'));
ws.on('message', (raw) => {
  const req = JSON.parse(raw.toString());
  if (req.type !== 'req') return;
  const r = http.request({ host: '127.0.0.1', port: \${lport}, path: req.path + (req.query ? '?' + req.query : ''), method: req.method, headers: req.headers }, (resp) => {
    ws.send(JSON.stringify({ type: 'resp_start', id: req.id, status: resp.statusCode, headers: resp.headers }));
    resp.on('data', (c) => ws.send(JSON.stringify({ type: 'resp_chunk', id: req.id, b64: c.toString('base64') })));
    resp.on('end', () => ws.send(JSON.stringify({ type: 'resp_end', id: req.id })));
  });
  if (req.body_b64) r.write(Buffer.from(req.body_b64, 'base64'));
  r.end();
});\`;
  } else if(curTab === 'python'){
    txt = \`# pip install aiohttp
import asyncio, base64, json, aiohttp

async def connect_relay():
    async with aiohttp.ClientSession() as s:
        async with s.ws_connect('\${proto}//\${host}/_relay/connect', headers={
            'X-Relay-Secret': '\${sec}', 'X-Relay-Mount': '\${mount}', 'X-Relay-Name': '\${name}'
        }) as ws:
            async for m in ws:
                d = json.loads(m.data)
                if d.get('type') == 'req':
                    url = f'http://127.0.0.1:\${lport}{d["path"]}' + (f'?{d["query"]}' if d.get('query') else '')
                    async with s.request(d['method'], url, headers=d.get('headers')) as resp:
                        await ws.send_json({'type':'resp_start','id':d['id'],'status':resp.status,'headers':dict(resp.headers)})
                        async for ch in resp.content.iter_chunked(32768):
                            await ws.send_json({'type':'resp_chunk','id':d['id'],'b64':base64.b64encode(ch).decode()})
                        await ws.send_json({'type':'resp_end','id':d['id']})
asyncio.run(connect_relay())\`;
  } else {
    txt = \`# 1. Check Relay Status
curl \${httpProto}//\${host}/_relay/status

# 2. Check Mounted Backend Health
curl \${baseHttp}/api/health

# 3. Open App & Owner Panel in Browser
# App:   \${baseHttp}/
# Owner: \${baseHttp}/owner\`;
  }
  document.getElementById('out').textContent = txt;
}
async function copyScript(){
  const txt = document.getElementById('out').textContent;
  try{ await navigator.clipboard.writeText(txt); showToast('Copied to clipboard!'); }
  catch(_){ showToast('Select & copy from box'); }
}
async function load(){
  document.getElementById('rHost').textContent = location.host;
  try{
    const r = await fetch('/_relay/status');
    const d = await r.json();
    document.getElementById('rCount').textContent = d.backends.length;
    const list = document.getElementById('list');
    if(!d.backends.length){ list.innerHTML = '<div class="muted">No backend servers connected yet. Use the generator below to connect one!</div>'; return; }
    list.innerHTML = d.backends.map(b => {
      const href = b.mount === '/' ? '/' : b.mount + '/';
      return \`<div class="item">
        <div>
          <strong>\${b.name}</strong> • <a href="\${href}" target="_blank">\${b.mount}</a>
          <div class="muted">From \${b.remote_ip} • Uptime \${b.uptime_sec}s • \${b.requests_total} reqs • \${b.bytes_str || ''}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          <a href="\${href}" target="_blank">Open App ↗</a>
          <span class="badge"><span class="dot"></span>ONLINE</span>
        </div>
      </div>\`;
    }).join('');
  }catch(e){ document.getElementById('list').textContent = 'Admin token required or relay offline'; }
}
restoreCache(); renderScript(); load(); setInterval(load, 5000);
</script>
</body>
</html>`;

function render404Html() {
  try {
    return fs.readFileSync(path.join(__dirname, '404.html'), 'utf8');
  } catch {
    return '<!doctype html><html><body><h1>404 Not Found</h1></body></html>';
  }
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (u.pathname === `${RELAY_ADMIN_PATH}/status`) {
    if (RELAY_ADMIN_TOKEN) {
      const tok = req.headers['x-relay-admin'] || u.searchParams.get('token') || '';
      if (tok !== RELAY_ADMIN_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        return res.end('Admin token required');
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const backends = [...BACKENDS.values()].map((b) => ({
      mount: b.mount,
      name: b.name,
      remote_ip: b.remoteIp,
      uptime_sec: Math.max(0, now - b.connectedTs),
      requests_total: b.requestsTotal,
      bytes_forwarded: b.bytesForwarded,
      bytes_str: fmtBytes(b.bytesForwarded),
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, port: PORT, admin_path: RELAY_ADMIN_PATH, backends }));
  }
  if (u.pathname === RELAY_ADMIN_PATH || u.pathname === `${RELAY_ADMIN_PATH}/`) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(DASHBOARD_HTML);
  }

  const { backend, strippedPath, mount } = matchBackend(u, req.headers);
  if (!backend || backend.ws.readyState !== 1) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(render404Html());
  }

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const rid = crypto.randomBytes(16).toString('hex');
    const bodyBuf = Buffer.concat(chunks);
    const hdrs = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!['host', 'connection', 'transfer-encoding', 'content-length'].includes(k.toLowerCase())) {
        hdrs[k] = Array.isArray(v) ? v.join(', ') : String(v);
      }
    }
    hdrs['X-Forwarded-For'] = req.socket.remoteAddress || '';
    hdrs['X-Relay-Mount'] = mount;

    const timer = setTimeout(() => {
      if (backend.pending.has(rid)) {
        backend.pending.delete(rid);
        if (!res.headersSent) {
          res.writeHead(504, { 'Content-Type': 'text/plain' });
          res.end('Relay backend timed out.');
        } else {
          res.end();
        }
      }
    }, 35000);

    backend.pending.set(rid, { res, mount, timer, headersSent: false });
    backend.requestsTotal += 1;

    res.on('close', () => {
      if (!res.writableEnded) {
        const p = backend.pending.get(rid);
        if (p) {
          clearTimeout(p.timer);
          backend.pending.delete(rid);
        }
      }
    });

    backend.ws.send(JSON.stringify({
      type: 'req',
      id: rid,
      method: req.method || 'GET',
      path: strippedPath,
      query: u.search ? u.search.slice(1) : '',
      headers: hdrs,
      body_b64: bodyBuf.length ? bodyBuf.toString('base64') : '',
    }));
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (u.pathname !== '/_relay/connect') {
    socket.destroy();
    return;
  }
  const secret = String(req.headers['x-relay-secret'] || u.searchParams.get('secret') || '');
  if (RELAY_SECRET && secret !== RELAY_SECRET) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const mount = normMount(req.headers['x-relay-mount'] || u.searchParams.get('mount') || '/');
    const name = String(req.headers['x-relay-name'] || u.searchParams.get('name') || mount).trim();
    const old = BACKENDS.get(mount);
    if (old && old.ws && old.ws.readyState === 1) {
      try { old.ws.close(4001, 'Replaced'); } catch (_) {}
    }
    const backend = {
      mount,
      name,
      ws,
      remoteIp: req.socket.remoteAddress || '',
      connectedTs: Math.floor(Date.now() / 1000),
      requestsTotal: 0,
      bytesForwarded: 0,
      pending: new Map(),
    };
    BACKENDS.set(mount, backend);
    console.log(`[relay] Connected backend '${name}' at mount '${mount}' from ${backend.remoteIp}`);

    ws.on('message', (raw) => {
      let data;
      try { data = JSON.parse(raw.toString()); } catch (_) { return; }
      const rid = String(data.id || '');
      const item = backend.pending.get(rid);
      if (!item) return;
      if (data.type === 'resp_start') {
        clearTimeout(item.timer);
        const outHdrs = {};
        for (const [k, v] of Object.entries(data.headers || {})) {
          if (!['transfer-encoding', 'content-length', 'connection'].includes(k.toLowerCase())) {
            outHdrs[k] = v;
          }
        }
        if (item.mount !== '/') {
          const prev = outHdrs['set-cookie'] || outHdrs['Set-Cookie'];
          const ck = `relay_mount=${encodeURIComponent(item.mount)}; Path=/; Max-Age=86400; SameSite=Lax`;
          outHdrs['Set-Cookie'] = prev ? (Array.isArray(prev) ? [...prev, ck] : [prev, ck]) : ck;
        }
        item.headersSent = true;
        item.res.writeHead(Number(data.status || 200), outHdrs);
      } else if (data.type === 'resp_chunk') {
        if (data.b64) {
          const buf = Buffer.from(data.b64, 'base64');
          backend.bytesForwarded += buf.length;
          item.res.write(buf);
        }
      } else if (data.type === 'resp_end') {
        clearTimeout(item.timer);
        backend.pending.delete(rid);
        item.res.end();
      } else if (data.type === 'resp_err') {
        clearTimeout(item.timer);
        backend.pending.delete(rid);
        if (!item.res.headersSent) {
          item.res.writeHead(502, { 'Content-Type': 'text/plain' });
          item.res.end(`Relay error: ${data.error || 'Backend error'}`);
        } else {
          item.res.end();
        }
      }
    });

    ws.on('close', () => {
      if (BACKENDS.get(mount) === backend) BACKENDS.delete(mount);
      for (const item of backend.pending.values()) {
        clearTimeout(item.timer);
        try {
          if (!item.res.headersSent) item.res.writeHead(502);
          item.res.end('Tunnel disconnected');
        } catch (_) {}
      }
      backend.pending.clear();
      console.log(`[relay] Disconnected backend '${name}' at mount '${mount}'`);
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[relay] Multi-Path Reverse Relay listening on http://${HOST}:${PORT}/ (Dashboard: ${RELAY_ADMIN_PATH})`);
});
