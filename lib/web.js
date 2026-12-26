'use strict';
/* Minimal status/pairing web page for the generic receiver (built-in Node
   http, no frameworks). The static page lives in ./web; it only exposes the
   receiver's state and has no write/control endpoints. */
const fs = require('fs');
const path = require('path');
const http = require('http');

const WEB_DIR = path.join(__dirname, 'web');
const readAsset = name => fs.readFileSync(path.join(WEB_DIR, name), 'utf8');
const PAGE = readAsset('status.html');
const CSS = readAsset('status.css');
const SCRIPT = readAsset('status.js');

const NO_STORE = {
  'Cache-Control': 'no-store, no-transform',
  'X-Content-Type-Options': 'nosniff'
};
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  ...NO_STORE,
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'"
};
const CSS_HEADERS = { 'Content-Type': 'text/css; charset=utf-8', ...NO_STORE };
const JS_HEADERS = { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE };
const ASSETS = new Map([
  ['/status.css', { headers: CSS_HEADERS, body: CSS }],
  ['/status.js', { headers: JS_HEADERS, body: SCRIPT }]
]);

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
      res.writeHead(200, PAGE_HEADERS);
      res.end(req.method === 'HEAD' ? '' : PAGE);
      return;
    }
    const asset = ASSETS.get(url);
    if (asset) {
      res.writeHead(200, asset.headers);
      res.end(req.method === 'HEAD' ? '' : asset.body);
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
