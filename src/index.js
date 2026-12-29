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
const KNOWN_MOUNTS = new Map();
const OVERRIDES_FILE = path.join(__dirname, 'relay_mounts.json');
let MOUNT_OVERRIDES = {};
try {
  if (fs.existsSync(OVERRIDES_FILE)) {
    MOUNT_OVERRIDES = JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf8')) || {};
    for (const [origM, ov] of Object.entries(MOUNT_OVERRIDES)) {
      const m = normMount((ov && ov.mount) || origM);
      KNOWN_MOUNTS.set(m, { mount: m, name: (ov && ov.name) || m, lastSeenTs: Number(ov && ov.lastSeenTs) || 0 });
    }
  }
} catch (_) {
  MOUNT_OVERRIDES = {};
}
function saveOverrides() {
  try {
    fs.writeFileSync(OVERRIDES_FILE, JSON.stringify(MOUNT_OVERRIDES, null, 2));
  } catch (_) {}
}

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
  const isAssetOrApi = /^\/(api|auth|css|js|icons|images|uploads|socket\.io|shared|web|assets|favicon|manifest\.json|service-worker\.js|offline\.html|health)(\/|$|\.)/i.test(path);
  if (isAssetOrApi) {
    const ref = String(headers.referer || '');
    if (ref) {
      for (const pref of prefixes) {
        if (ref.includes('/' + pref.slice(1) + '/') || ref.replace(/\/+$/, '').endsWith(pref)) {
          return { backend: BACKENDS.get(pref), strippedPath: path, mount: pref };
        }
      }
    }
    const cookies = parseCookies(headers.cookie);
    const cm = normMount(cookies.relay_mount || '');
    if (cm !== '/' && BACKENDS.has(cm)) {
      return { backend: BACKENDS.get(cm), strippedPath: path, mount: cm };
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
.toast{position:fixed;bottom:18px;right:18px;background:#0f172a;border:1px solid var(--acc);color:#fff;padding:10px 14px;border-radius:10px;font-size:13px;font-weight:700;display:none;z-index:200}
.modal-bg{position:fixed;inset:0;background:rgba(2,6,23,.78);backdrop-filter:blur(6px);display:none;place-items:center;padding:16px;z-index:150}
.modal-bg.open{display:grid}
.modal{width:min(760px,100%);max-height:90vh;overflow:auto;background:#0b1222;border:1px solid var(--line);border-radius:16px;padding:20px;box-shadow:0 24px 60px rgba(0,0,0,.7)}
.btn-danger{background:rgba(239,68,68,.16);border-color:rgba(239,68,68,.45);color:#fca5a5}
.btn-sm{padding:6px 11px;font-size:12px;border-radius:8px}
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
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn-sm" onclick="openAddModal(true)">+ Add New Server</button>
        <button class="btn-ghost btn-sm" onclick="load()">↻ Refresh</button>
      </div>
    </div>
    <div id="list" class="muted">Loading backends...</div>
  </div>

  <div class="card">
    <div class="top-row" style="margin-bottom:10px">
      <strong>📁 Saved Server Configs</strong>
      <button class="btn-sm" onclick="openAddModal(true)">+ Create New</button>
    </div>
    <div id="savedList" class="muted">No saved configs yet. Click "+ Create New" to add one.</div>
  </div>
</div>

<!-- ADD / CREATE NEW SERVER MODAL -->
<div id="addModal" class="modal-bg" onclick="if(event.target===this)closeAddModal()">
  <div class="modal">
    <div class="top-row" style="margin-bottom:10px">
      <strong>🛠️ Add / Create New Server Connection</strong>
      <button class="btn-ghost btn-sm" onclick="closeAddModal()">✕ Close</button>
    </div>
    <div class="muted">Fill in the details below (cached in your browser) to generate connection configs &amp; save to your list:</div>
    <div class="grid">
      <div><label>Server Name</label><input id="gName" value="" placeholder="e.g. Ludus Main" oninput="saveGen()"></div>
      <div><label>Mount Path</label><input id="gMount" value="" placeholder="e.g. /ludus (auto-adds /)" oninput="autoSlashMount(this);saveGen()"></div>
      <div><label>Relay Secret</label><input id="gSec" value="" placeholder="e.g. RELAY_SECRET" oninput="saveGen()"></div>
      <div><label>Backend Local Port</label><input id="gLocalPort" value="" placeholder="e.g. 3227" oninput="saveGen()"></div>
    </div>
    <div class="tabs">
      <button type="button" class="tab active" onclick="setTab('env', this)">📄 .env</button>
      <button type="button" class="tab" onclick="setTab('node', this)">🟩 Node.js</button>
      <button type="button" class="tab" onclick="setTab('python', this)">🐍 Python</button>
      <button type="button" class="tab" onclick="setTab('curl', this)">🧪 Test</button>
      <button type="button" class="btn-sm" style="margin-left:auto" onclick="saveProfile()">💾 Save Config</button>
      <button type="button" class="btn-sm" onclick="copyScript()">📋 Copy Script</button>
    </div>
    <pre id="out"></pre>
  </div>
</div>

<!-- EDIT CONNECTED BACKEND MODAL -->
<div id="editModal" class="modal-bg" onclick="if(event.target===this)closeEditModal()">
  <div class="modal" style="max-width:460px">
    <div class="top-row" style="margin-bottom:10px">
      <strong>✏️ Edit Connected Backend</strong>
      <button class="btn-ghost btn-sm" onclick="closeEditModal()">✕ Close</button>
    </div>
    <input type="hidden" id="eOldMount">
    <div style="margin-bottom:10px"><label>Server Name</label><input id="eName" placeholder="Ludus Main"></div>
    <div style="margin-bottom:14px"><label>Mount Path (e.g. /ludus, /bot2, or /)</label><input id="eMount" placeholder="/ludus" oninput="autoSlashMount(this)"></div>
    <div class="top-row">
      <button type="button" class="btn-danger btn-sm" onclick="removeBackendFromModal()">🗑️ Remove</button>
      <div style="display:flex;gap:8px">
        <button type="button" class="btn-ghost btn-sm" onclick="closeEditModal()">Cancel</button>
        <button type="button" class="btn-sm" onclick="saveEditBackend()">💾 Save &amp; Refresh</button>
      </div>
    </div>
  </div>
</div>
<div id="toast" class="toast"></div>
<script>
const CACHE_KEY = 'ludus_relay_ui_cache_v1';
const PROFILES_KEY = 'ludus_relay_saved_profiles_v1';
const ADMIN_PATH = '${RELAY_ADMIN_PATH}';
let curTab = 'env';
function showToast(m){ const t=document.getElementById('toast'); t.textContent=m; t.style.display='block'; setTimeout(()=>t.style.display='none',2200); }
function openAddModal(clearFields){
  if(clearFields){
    gName.value=''; gMount.value=''; gSec.value=''; gLocalPort.value='';
  }
  renderScript();
  document.getElementById('addModal').classList.add('open');
}
function closeAddModal(){ document.getElementById('addModal').classList.remove('open'); }
function openEditModal(mount, name){
  document.getElementById('eOldMount').value = mount;
  document.getElementById('eMount').value = mount;
  document.getElementById('eName').value = name;
  document.getElementById('editModal').classList.add('open');
}
function closeEditModal(){ document.getElementById('editModal').classList.remove('open'); }
function getProfiles(){ try{ return JSON.parse(localStorage.getItem(PROFILES_KEY) || '[]'); }catch(_){ return []; } }
function setProfiles(arr){ try{ localStorage.setItem(PROFILES_KEY, JSON.stringify(arr)); }catch(_){} renderProfiles(); }
function autoSlashMount(el){
  const v = el.value.trim();
  if(v && !v.startsWith('/')) el.value = '/' + v;
}
function saveProfile(){
  let m = '/' + (gMount.value || '').trim().replace(/^\\/+|\\/+$/g, '');
  if(!m) m = '/';
  const item = { name: (gName.value || 'Server').trim(), mount: m, sec: gSec.value, port: gLocalPort.value || '3227' };
  const arr = getProfiles().filter(x => x.mount !== item.mount);
  arr.unshift(item);
  setProfiles(arr);
  showToast('Saved config for ' + item.mount);
}
function deleteProfile(mount){
  setProfiles(getProfiles().filter(x => x.mount !== mount));
  showToast('Removed saved config ' + mount);
}
function loadProfile(mount){
  const p = getProfiles().find(x => x.mount === mount);
  if(!p) return;
  gName.value = p.name || ''; gMount.value = p.mount || ''; gSec.value = p.sec || ''; gLocalPort.value = p.port || '';
  saveGen();
  openAddModal();
}
function renderProfiles(){
  const el = document.getElementById('savedList');
  const arr = getProfiles();
  if(!arr.length){ el.innerHTML = '<div class="muted">No saved configs yet. Click "+ Create New" to add one.</div>'; return; }
  el.innerHTML = arr.map(p => \`<div class="item">
    <div><strong>\${p.name}</strong> • <code>\${p.mount}</code><div class="muted">Local Port: \${p.port || '3227'}</div></div>
    <div style="display:flex;gap:8px;align-items:center">
      <button class="btn-ghost btn-sm" onclick="loadProfile('\${p.mount}')">📄 Open Script</button>
      <button class="btn-danger btn-sm" onclick="deleteProfile('\${p.mount}')">🗑️ Delete</button>
    </div>
  </div>\`).join('');
}
function restoreCache(){
  try{
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    if(c.name !== undefined) gName.value = c.name;
    if(c.mount !== undefined) gMount.value = c.mount;
    if(c.sec !== undefined) gSec.value = c.sec;
    if(c.port !== undefined) gLocalPort.value = c.port;
  }catch(_){}
}
function saveGen(){
  try{
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      name: gName.value, mount: gMount.value, sec: gSec.value, port: gLocalPort.value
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
  const baseHttp = httpProto + '//' + host + (mount === '/' ? '' : mount);
  let txt = '';
  if(curTab === 'env'){
    txt = \`# Paste into your Backend Server .env
RELAY_ENABLED=true
RELAY_URL=\${proto}//\${host}/_relay/connect
RELAY_SECRET=\${sec}
RELAY_MOUNT_PATH=\${mount}
RELAY_NAME=\${name}
PUBLIC_DASHBOARD_URL=\${baseHttp}\`;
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
  const txt = document.getElementById('out').textContent || '';
  if(navigator.clipboard && window.isSecureContext){
    try{ await navigator.clipboard.writeText(txt); showToast('Copied to clipboard!'); return; }catch(_){}
  }
  try{
    const ta = document.createElement('textarea');
    ta.value = txt;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if(ok){ showToast('Copied to clipboard!'); return; }
  }catch(_){}
  showToast('Select & copy from box');
}
async function saveEditBackend(){
  const oldMount = document.getElementById('eOldMount').value;
  const newMount = document.getElementById('eMount').value.trim();
  const name = document.getElementById('eName').value.trim();
  const r = await fetch(ADMIN_PATH + '/api/backends/update', {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ old_mount: oldMount, new_mount: newMount, name })
  });
  const d = await r.json();
  if(!d.ok){ showToast(d.error || 'Failed to update'); return; }
  closeEditModal();
  showToast('Updated path to ' + d.mount);
  await load();
}
async function removeBackend(mount){
  if(!confirm('Disconnect and remove backend at ' + mount + '?')) return;
  const r = await fetch(ADMIN_PATH + '/api/backends/remove', {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ mount })
  });
  const d = await r.json();
  if(d.ok){ showToast('Removed ' + mount); await load(); }
}
async function removeBackendFromModal(){
  const m = document.getElementById('eOldMount').value;
  closeEditModal();
  await removeBackend(m);
}
async function load(){
  document.getElementById('rHost').textContent = location.host;
  try{
    const r = await fetch(ADMIN_PATH + '/status');
    const d = await r.json();
    document.getElementById('rCount').textContent = d.backends.length;
    const list = document.getElementById('list');
    if(!d.backends.length){ list.innerHTML = '<div class="muted">No backend servers connected yet. Click "+ Add New Server" above to connect one!</div>'; return; }
    list.innerHTML = d.backends.map(b => {
      const href = b.mount === '/' ? '/' : b.mount + '/';
      const safeName = String(b.name || '').replace(/'/g, "\\\\'");
      return \`<div class="item">
        <div>
          <strong>\${b.name}</strong> • <a href="\${href}" target="_blank">\${b.mount}</a>
          <div class="muted">From \${b.remote_ip} • Uptime \${b.uptime_sec}s • \${b.requests_total} reqs • \${b.bytes_str || ''}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <a href="\${href}" target="_blank">Open App ↗</a>
          <button class="btn-ghost btn-sm" onclick="openEditModal('\${b.mount}', '\${safeName}')">✏️ Edit</button>
          <button class="btn-danger btn-sm" onclick="removeBackend('\${b.mount}')">🗑️ Remove</button>
          <span class="badge"><span class="dot"></span>ONLINE</span>
        </div>
      </div>\`;
    }).join('');
  }catch(e){ document.getElementById('list').textContent = 'Admin token required or relay offline'; }
}
restoreCache(); renderProfiles(); renderScript(); load(); setInterval(load, 5000);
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

function matchKnownOfflineMount(pathname) {
  const p = pathname || '/';
  const prefixes = [...KNOWN_MOUNTS.keys()].filter((k) => k !== '/').sort((a, b) => b.length - a.length);
  for (const pref of prefixes) {
    if (p === pref || p.startsWith(pref + '/')) return KNOWN_MOUNTS.get(pref);
  }
  return KNOWN_MOUNTS.get('/') || null;
}

function renderOfflineHtml(info) {
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lastStr = info.lastSeenTs
    ? `${Math.max(0, Math.floor(Date.now() / 1000) - info.lastSeenTs)}s ago`
    : 'Recently';
  try {
    let tpl = fs.readFileSync(path.join(__dirname, 'offline.html'), 'utf8');
    return tpl
      .replace(/\{\{SERVER_NAME\}\}/g, esc(info.name || 'Main Server'))
      .replace(/\{\{MOUNT_PATH\}\}/g, esc(info.mount || '/'))
      .replace(/\{\{LAST_SEEN\}\}/g, esc(lastStr))
      .replace(/\{\{ADMIN_PATH\}\}/g, esc(RELAY_ADMIN_PATH))
      .replace(/\{\{MOUNT_JSON\}\}/g, JSON.stringify(info.mount || '/'))
      .replace(/\{\{ADMIN_JSON\}\}/g, JSON.stringify(RELAY_ADMIN_PATH));
  } catch {
    return `<!doctype html><html><body><h1>${esc(info.name || 'Server')} is offline</h1></body></html>`;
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
  if (req.method === 'POST' && (u.pathname === `${RELAY_ADMIN_PATH}/api/backends/update` || u.pathname === `${RELAY_ADMIN_PATH}/api/backends/remove`)) {
    const bodyChunks = [];
    req.on('data', (c) => bodyChunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(bodyChunks).toString('utf8') || '{}'); } catch (_) {}
      res.setHeader('Content-Type', 'application/json');
      if (u.pathname.endsWith('/update')) {
        const oldMount = normMount(body.old_mount || '');
        const newMount = normMount(body.new_mount || oldMount);
        const newName = String(body.name || '').trim();
        const b = BACKENDS.get(oldMount);
        if (!b) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: 'Backend not found' })); }
        if (newMount !== oldMount && BACKENDS.has(newMount)) {
          res.writeHead(409); return res.end(JSON.stringify({ ok: false, error: `Mount ${newMount} already in use` }));
        }
        BACKENDS.delete(oldMount);
        b.mount = newMount;
        if (newName) b.name = newName;
        BACKENDS.set(newMount, b);
        MOUNT_OVERRIDES[b.origMount || oldMount] = { mount: newMount, name: b.name };
        saveOverrides();
        res.writeHead(200);
        return res.end(JSON.stringify({ ok: true, mount: b.mount, name: b.name }));
      }
      const rmMount = normMount(body.mount || '');
      const b = BACKENDS.get(rmMount);
      if (b) {
        BACKENDS.delete(rmMount);
        delete MOUNT_OVERRIDES[b.origMount || rmMount];
        saveOverrides();
        try { b.ws.close(4002, 'Removed by admin'); } catch (_) {}
      }
      res.writeHead(200);
      return res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  const { backend, strippedPath, mount } = matchBackend(u, req.headers);
  if (!backend || backend.ws.readyState !== 1) {
    const offlineInfo = matchKnownOfflineMount(u.pathname);
    if (offlineInfo) {
      const accept = String(req.headers.accept || '').toLowerCase();
      if (u.pathname.includes('/api/') || (!accept.includes('text/html') && accept.includes('application/json'))) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, offline: true, mount: offlineInfo.mount, name: offlineInfo.name, detail: 'Main server is currently offline' }));
      }
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderOfflineHtml(offlineInfo));
    }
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
    const origMount = normMount(req.headers['x-relay-mount'] || u.searchParams.get('mount') || '/');
    const origName = String(req.headers['x-relay-name'] || u.searchParams.get('name') || origMount).trim();
    const ov = MOUNT_OVERRIDES[origMount] || {};
    const mount = normMount(ov.mount || origMount);
    const name = String(ov.name || origName).trim();
    const old = BACKENDS.get(mount);
    if (old && old.ws && old.ws.readyState === 1) {
      try { old.ws.close(4001, 'Replaced'); } catch (_) {}
    }
    const backend = {
      mount,
      origMount,
      name,
      ws,
      remoteIp: req.socket.remoteAddress || '',
      connectedTs: Math.floor(Date.now() / 1000),
      requestsTotal: 0,
      bytesForwarded: 0,
      pending: new Map(),
    };
    BACKENDS.set(mount, backend);
    KNOWN_MOUNTS.set(mount, { mount, name, lastSeenTs: Math.floor(Date.now() / 1000) });
    MOUNT_OVERRIDES[origMount] = { ...(MOUNT_OVERRIDES[origMount] || {}), mount, name, lastSeenTs: Math.floor(Date.now() / 1000) };
    saveOverrides();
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
      if (BACKENDS.get(backend.mount) === backend) BACKENDS.delete(backend.mount);
      const nowSec = Math.floor(Date.now() / 1000);
      KNOWN_MOUNTS.set(backend.mount, { mount: backend.mount, name: backend.name, lastSeenTs: nowSec });
      if (MOUNT_OVERRIDES[backend.origMount || backend.mount]) {
        MOUNT_OVERRIDES[backend.origMount || backend.mount].lastSeenTs = nowSec;
        saveOverrides();
      }
      for (const item of backend.pending.values()) {
        clearTimeout(item.timer);
        try {
          if (!item.res.headersSent) item.res.writeHead(502);
          item.res.end('Tunnel disconnected');
        } catch (_) {}
      }
      backend.pending.clear();
      console.log(`[relay] Disconnected backend '${backend.name}' at mount '${backend.mount}'`);
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[relay] Multi-Path Reverse Relay listening on http://${HOST}:${PORT}/ (Dashboard: ${RELAY_ADMIN_PATH})`);
});
