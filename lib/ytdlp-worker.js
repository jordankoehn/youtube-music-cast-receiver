'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { cookieFileInfo } = require('./config.js');
const { log } = require('./log.js');

/* ---------- persistent yt-dlp worker ----------
   On slow boards starting yt-dlp per track costs ~4-5 s (Python import).
   One Python process imports yt_dlp once and answers on stdin/stdout. */
class YtDlpWorker {
  constructor() {
    this.proc = null; this.pending = new Map(); this.seq = 0; this.buf = ''; this.ready = false;
    this.starting = null; this.dead = false;
  }
  workerScript() {
    if (process.env.YMCR_YTDLP_WORKER) return process.env.YMCR_YTDLP_WORKER;
    const cands = [path.join(__dirname, '..', 'ytdlp-worker.py'), path.join(__dirname, 'ytdlp-worker.py')];
    for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch (e) {} }
    return null;
  }
  warmup() {
    return this.start().then(ok => {
      if (!ok || !this.proc || !this.proc.stdin.writable) return false;
      try { this.proc.stdin.write(JSON.stringify({ warmup: true }) + '\n'); return true; } catch (e) { return false; }
    });
  }
  start() {
    if (this.starting) return this.starting;
    const script = this.workerScript();
    if (!script) return Promise.resolve(false);
    const pyLib = process.env.YMCR_YTDLP_PY || '';
    const env = { ...process.env };
    if (fs.existsSync(pyLib)) env.PYTHONPATH = pyLib + (env.PYTHONPATH ? ':' + env.PYTHONPATH : '');
    this.starting = new Promise(resolve => {
      const p = spawn('python3', ['-u', script], { stdio: ['pipe', 'pipe', 'pipe'], env });
      this.proc = p; this.buf = ''; this.ready = false; this.dead = false;
      p.stdout.on('data', d => {
        this.buf += d.toString(); let i;
        while ((i = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); let m;
          try { m = JSON.parse(line); } catch (e) { continue; }
          if (m.fatal) { log('[loader] yt-dlp worker fatal:', m.fatal); this.dead = true; continue; }
          if (m.warmup) { log('[loader] yt-dlp worker ready'); continue; }
          if (m.id && this.pending.has(m.id)) {
            const r = this.pending.get(m.id); this.pending.delete(m.id);
            if (m.url) r.resolve(m.url); else r.resolve(null);
          }
        }
      });
      p.stderr.on('data', d => { const l = String(d).trim(); if (l) log('[loader] yt-dlp worker:', l.slice(0, 200)); });
      p.on('error', e => { log('[loader] yt-dlp worker not executable:', e.message); this.fail(); });
      p.on('exit', (c, s) => { log('[loader] yt-dlp worker exited', c, s); this.fail(); });
      // Ready once the process is up (the warmup reply comes right after the
      // yt_dlp import); if it exits early the promise resolves false.
      setTimeout(() => { if (this.proc === p) { this.ready = true; resolve(true); } else resolve(false); }, 50);
    });
    return this.starting;
  }
  fail() {
    this.ready = false; this.dead = true; this.starting = null;
    for (const r of this.pending.values()) r.resolve(null);
    this.pending.clear();
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch (e) {} this.proc = null; }
  }
  resolve(videoId) {
    return this.start().then(ok => {
      if (!ok || !this.proc || !this.proc.stdin.writable) return null;
      return new Promise(resolvePromise => {
        const timer = setTimeout(() => {
          this.pending.delete(videoId);
          log('[loader] yt-dlp worker timeout for', videoId, '- restarting worker');
          // A stuck worker must not stall later tracks: restart it.
          this.fail(); resolvePromise(null);
        }, 20000);
        this.pending.set(videoId, { resolve: u => { clearTimeout(timer); resolvePromise(u); } });
        const req = { id: videoId };
        const ck = cookieFileInfo();
        if (ck && ck.netscape) req.cookies = ck.file;
        else if (ck && ck.header) req.cookie_header = ck.header;
        try { this.proc.stdin.write(JSON.stringify(req) + '\n'); }
        catch (e) { clearTimeout(timer); this.pending.delete(videoId); resolvePromise(null); }
      });
    });
  }
  kill() { try { if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify({ quit: true }) + '\n'); } catch (e) {} setTimeout(() => { try { this.proc && this.proc.kill('SIGTERM'); } catch (e) {} }, 200); }
}

module.exports = { YtDlpWorker };
