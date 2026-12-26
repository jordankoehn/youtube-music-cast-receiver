'use strict';
/* Minimal status/pairing web page for the generic receiver (built-in Node
   http, no frameworks, no external assets). It only exposes the receiver's
   state; there are no write/control endpoints. */
const http = require('http');

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>YouTube Music Cast Receiver</title>
<style>
:root{color-scheme:dark;--bg:#121418;--p:#1a1e24;--p2:#242a32;--ln:#2e353f;--ink:#e8ecf1;--mu:#8e98a5;--blue:#4c9be8;--red:#ff6b6b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px}
main{width:min(560px,100%);background:var(--p);border:1px solid var(--ln);border-radius:14px;padding:24px}
h1{font-size:22px;margin:0 0 4px}
.status{color:var(--mu);font-size:14px;margin:0 0 18px}
.status.bad{color:var(--red)}
.pair{background:var(--p2);border:1px solid var(--ln);border-radius:12px;padding:18px;text-align:center;margin:0 0 16px}
.pair .label{font-size:13px;color:var(--mu);text-transform:uppercase;letter-spacing:.08em}
.code{font:600 clamp(28px,8vw,44px)/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;margin:8px 0;white-space:nowrap}
.hint{font-size:13.5px;color:var(--mu);margin:8px 0 0}
.meta{font-size:14px;color:var(--mu);margin:8px 0 0;overflow-wrap:anywhere}
.err{color:var(--red)}
</style>
</head>
<body>
<main>
<h1 id="name">YouTube Music Cast</h1>
<p class="status" id="status">Connecting…</p>
<section class="pair" id="pair" hidden>
  <div class="label">TV code</div>
  <div class="code" id="code"></div>
  <p class="hint" id="hint">On your phone: YouTube / YouTube Music → profile → Settings → Watch on TV → Enter TV code.</p>
</section>
<p class="meta" id="senders"></p>
<p class="meta" id="track"></p>
<p class="meta err" id="error" hidden></p>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var labels = {
    ready: 'Ready — choose “Watch on TV” on your phone',
    running: 'Ready — choose “Watch on TV” on your phone',
    playing: 'Playing',
    paused: 'Paused',
    loading: 'Buffering…',
    stopped: 'Stopped',
    idle: 'Stopped',
    error: 'Error'
  };
  function text(el, v) { el.textContent = v; el.hidden = !v; }
  async function refresh() {
    try {
      var r = await fetch('/api/state', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      var st = await r.json();
      text($('name'), st.name || 'YouTube Music Cast');
      var s = $('status');
      s.textContent = labels[st.status] || String(st.status || 'Waiting…');
      s.className = 'status' + (st.status === 'error' ? ' bad' : '');
      var pair = $('pair');
      if (st.code) {
        pair.hidden = false;
        $('code').textContent = String(st.code).replace(/\\s+/g, ' ');
      } else {
        pair.hidden = true;
      }
      text($('senders'), (st.senders && st.senders.length) ? 'Connected: ' + st.senders.join(', ') : '');
      text($('track'), (st.track && (st.track.title || st.track.artist)) ? [st.track.title, st.track.artist].filter(Boolean).join(' · ') : '');
      text($('error'), st.error ? String(st.error) : '');
    } catch (e) {
      var s = $('status');
      s.textContent = 'Receiver not reachable';
      s.className = 'status bad';
    }
  }
  refresh();
  setInterval(refresh, 2000);
})();
</script>
</body>
</html>`;

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'"
};

function startWebServer({ state, host = '127.0.0.1', port = 8787, log = () => {} }) {
  port = Number(port);
  if (!Number.isFinite(port) || port <= 0) return Promise.resolve(null);
  const snapshot = () => ({
    name: state.name || '',
    code: state.code || null,
    status: state.status || 'stopped',
    senders: Array.isArray(state.senders) ? state.senders : [],
    track: state.track || null,
    error: state.error || null,
    updated: state.updated || 0
  });
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method not allowed');
      return;
    }
    const url = (req.url || '/').split('?')[0];
    if (url === '/api/state' || url === '/state.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(req.method === 'HEAD' ? '' : JSON.stringify(snapshot()));
      return;
    }
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, HEADERS);
      res.end(req.method === 'HEAD' ? '' : PAGE);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const p = addr && typeof addr === 'object' ? addr.port : port;
      log(`[web] pairing/status page at http://${host}:${p}/`);
      resolve({
        server,
        url: `http://${host}:${p}/`,
        stop: () => new Promise(done => { try { server.close(() => done()); } catch (e) { done(); } })
      });
    });
  });
}

module.exports = { startWebServer, PAGE };
