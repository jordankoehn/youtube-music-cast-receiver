'use strict';
const http = require('http');
const https = require('https');

// mpv requests streams with `Range: bytes=0-` (open-ended); MPD's curl input
// plugin fetches them with a plain GET. Some googlevideo URLs reject one or
// both (HTTP 403) even though the URL works for bounded ranges, so check the
// URL both ways and read only the response headers.
function probeUrl(url, headers, timeoutMs) {
  return new Promise(resolve => {
    let target;
    try { target = new URL(url); } catch (e) { resolve(false); return; }
    const mod = target.protocol === 'https:' ? https : http;
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let req;
    try {
      req = mod.request(target, { method: 'GET', headers }, res => {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        res.destroy();
        done(ok);
      });
    } catch (e) { resolve(false); return; }
    req.setTimeout(timeoutMs, () => {
      done(false);
      try { req.destroy(); } catch (e) {}
    });
    req.on('error', () => done(false));
    req.end();
  });
}

function probeOpenRange(url, timeoutMs = 3000) {
  return probeUrl(url, { Range: 'bytes=0-' }, timeoutMs);
}

function probePlainGet(url, timeoutMs = 3000) {
  return probeUrl(url, {}, timeoutMs);
}

// A URL is usable by every backend only if both request styles succeed.
async function probePlayable(url, timeoutMs = 3000) {
  if (!(await probeOpenRange(url, timeoutMs))) return false;
  return probePlainGet(url, timeoutMs);
}

module.exports = { probeOpenRange, probePlainGet, probePlayable };
