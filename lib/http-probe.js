'use strict';
const http = require('http');
const https = require('https');

// mpv's HTTP clients request streams with `Range: bytes=0-` (open-ended).
// Some googlevideo URLs (seen for made-for-kids tracks) answer that request
// with HTTP 403 but work for bounded ranges, so test the URL the way mpv will
// use it and only read the response headers.
function probeOpenRange(url, timeoutMs = 3000) {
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
      req = mod.request(target, { method: 'GET', headers: { Range: 'bytes=0-' } }, res => {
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

module.exports = { probeOpenRange };
