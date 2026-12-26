'use strict';
/* youtube-music-cast-receiver - headless YouTube / YouTube Music cast receiver
   (yt-cast-receiver + mpv). It advertises itself on the network as a TV (DIAL +
   Lounge), prints/saves the pairing code and plays with mpv on the configured
   audio device (the system default PulseAudio/PipeWire sink by default). No
   Electron, no window. */
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const { spawn } = require('child_process');
const { startWebServer } = require('./web.js');

const DATA_DIR = process.env.YMCR_DATA_DIR || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'youtube-music-cast-receiver');
const MPV_SOCK = process.env.YMCR_MPV_SOCK || path.join(os.tmpdir(), 'youtube-music-cast-receiver-mpv.sock');
const NAME = process.env.YMCR_NAME || 'YouTube Music Cast';
const DIAL_PORT = Number(process.env.YMCR_DIAL_PORT || 8099);
// Optional mpv audio device (e.g. pulse/roomcurve or alsa/...). When empty mpv
// uses the system's default PulseAudio/PipeWire (or ALSA) output sink.
const AUDIO_DEVICE = process.env.YMCR_AUDIO_DEVICE || '';
// Path to a recent yt-dlp binary; defaults to `yt-dlp` on PATH.
function ytdlpBin() {
  if (process.env.YMCR_YTDLP) return process.env.YMCR_YTDLP;
  return 'yt-dlp';
}
const LOG_LEVEL = process.env.YMCR_LOG_LEVEL || 'info';
// Optional status/pairing web page (Node http, read-only). Bind localhost by
// default; use YMCR_WEB_HOST=0.0.0.0 to view it from another device. Set
// YMCR_WEB_PORT=0 to disable it.
const WEB_HOST = process.env.YMCR_WEB_HOST || '127.0.0.1';
const WEB_PORT = process.env.YMCR_WEB_PORT == null || process.env.YMCR_WEB_PORT === '' ? 8787 : Number(process.env.YMCR_WEB_PORT);
// Optional YouTube account cookie (Netscape cookies.txt file or one Cookie:
// header line): needed for uploaded/private YouTube Music tracks.
function cookiesFile() {
  const f = process.env.YMCR_COOKIES || path.join(DATA_DIR, 'cookies.txt');
  try { const st = fs.statSync(f); if (st.isFile() && st.size > 0) return f; } catch (e) {}
  return null;
}
function parseCookieText(text) {
  const raw = String(text || '').trim().replace(/^Cookie(?::\s*|\s+)/i, '');
  if (!raw) return null;
  // HTTP header cookie values must be ASCII: a "…" (or other non-ASCII char)
  // comes from a truncated copy and makes the header invalid.
  if (/[^\x09\x0A\x0D\x20-\x7E]/.test(raw)) return null;
  const rows = [];
  let tabbed = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const c = line.split('\t');
    if (c.length < 7) continue;
    tabbed = true;
    const domain = c[0];
    if (!/(^|\.)(youtube\.com|google\.com)$/i.test(domain)) continue;
    const exp = Number(c[4]);
    if (Number.isFinite(exp) && exp > 0 && exp * 1000 < Date.now()) continue;
    rows.push({ domain, name: c[5], value: c.slice(6).join('\t') });
  }
  if (tabbed) {
    if (!rows.length) return null;
    rows.sort((a, b) => {
      const ya = /(^|\.)youtube\.com$/i.test(a.domain) ? 0 : 1;
      const yb = /(^|\.)youtube\.com$/i.test(b.domain) ? 0 : 1;
      return ya - yb;
    });
    const seen = new Set(), out = [];
    for (const r of rows) {
      if (seen.has(r.name)) continue;
      seen.add(r.name);
      out.push(r.name + '=' + r.value);
    }
    return out.length ? out.join('; ') : null;
  }
  // Cookie header line: "name=value; name2=value2".
  if (/[\t\r\n]/.test(raw)) return null;
  return /^[^=\s;]+=[^;\r\n]*(;\s*[^=\s;]+=[^;\r\n]*)*$/.test(raw) ? raw : null;
}
let cookieWarned = false;
function cookieFileInfo() {
  const f = cookiesFile();
  if (!f) return null;
  try {
    const text = fs.readFileSync(f, 'utf8');
    const header = parseCookieText(text);
    if (!header) {
      if (!cookieWarned) {
        cookieWarned = true;
        log('[loader] invalid account cookie (format or non-ASCII characters): ignored');
      }
      return null;
    }
    const netscape = text.split(/\r?\n/).some(l => l && !l.startsWith('#') && l.split('\t').length >= 7);
    return { file: f, header, netscape };
  } catch (e) { return null; }
}
// Initial cast volume, in percent (0-100; the phone can still change it).
function parseVolume(v) {
  if (v == null || String(v).trim() === '') return 100;
  const n = Number(v);
  if (!Number.isFinite(n)) return 100;
  return Math.max(0, Math.min(100, Math.round(n)));
}
const INITIAL_VOLUME = parseVolume(process.env.YMCR_VOLUME);
// Phone volume bar: when disabled volume stays at max (100%) and sender
// requests are ignored.
function parseBool(v, dflt) {
  if (v == null || String(v).trim() === '') return dflt;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}
const VOLUME_CONTROL = parseBool(process.env.YMCR_VOLUME_CONTROL, true);
// Remember volume across sessions/restarts: when false each reconnect starts
// from YMCR_VOLUME again (volume.json is not used).
const VOLUME_PERSIST = parseBool(process.env.YMCR_VOLUME_PERSIST, true);
// Last volume/mute chosen on the phone: remembered across restarts
// (volume.json) as long as the configured default has not changed.
const VOLUME_FILE = path.join(DATA_DIR, 'volume.json');
function readSavedVolume() {
  try {
    const d = JSON.parse(fs.readFileSync(VOLUME_FILE, 'utf8'));
    const level = Number(d && d.level);
    if (!Number.isFinite(level)) return null;
    return {
      level: Math.max(0, Math.min(100, Math.round(level))),
      muted: !!(d && d.muted),
      default: d && Number.isFinite(Number(d.default)) ? Number(d.default) : null
    };
  } catch (e) { return null; }
}
function saveVolume(v) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(VOLUME_FILE + '.tmp', JSON.stringify({ level: v.level, muted: v.muted, default: INITIAL_VOLUME }));
    fs.renameSync(VOLUME_FILE + '.tmp', VOLUME_FILE);
  } catch (e) {}
}
function initialVolume() {
  if (!VOLUME_CONTROL) return { level: 100, muted: false };
  if (!VOLUME_PERSIST) {
    try { fs.unlinkSync(VOLUME_FILE); } catch (e) {}
    return { level: INITIAL_VOLUME, muted: false };
  }
  const saved = readSavedVolume();
  if (saved && saved.default === INITIAL_VOLUME) return { level: saved.level, muted: saved.muted };
  return { level: INITIAL_VOLUME, muted: false };
}
// How long mpv keeps playing after a stop waiting for a track-change play()
// (yt-cast-receiver's stop + play): enough for the IPC round trip.
const SOFT_STOP_MS = 150;

function log(...a) { try { console.log(new Date().toISOString(), ...a); } catch (e) {} }
const delay = ms => new Promise(r => setTimeout(r, ms));

/* If yt-cast-receiver is not installed, fail clearly (run npm install in the
   project folder). */
let yt;
try { yt = require('yt-cast-receiver'); }
catch (e) {
  // Package whose package.json points to dist/index.js: explicit fallback.
  try { yt = require('yt-cast-receiver/dist/index.js'); }
  catch (e2) { log('[youtube] yt-cast-receiver not found: run npm install'); process.exit(1); }
}
const YouTubeCastReceiver = yt.default || yt.YouTubeCastReceiver;
const { Player, Constants, DataStore, PlaylistRequestHandler, DefaultPlaylistRequestHandler } = yt;

class FileDataStore extends DataStore {
  constructor(file) { super(); this.file = file; }
  async set(key, value) { const d = await this.read(); d[key] = value; await fs.promises.writeFile(this.file, JSON.stringify(d)); }
  async get(key) { return (await this.read())[key] ?? null; }
  async clear() { await fs.promises.writeFile(this.file, '{}'); }
  async read() { try { return JSON.parse(await fs.promises.readFile(this.file, 'utf8')); } catch (e) { return {}; } }
}

/* ---------- mpv: persistent process, JSON IPC over a Unix socket ---------- */
class Mpv {
  constructor() { this.proc = null; this.sock = null; this.buf = ''; this.seq = 0; this.pending = new Map(); this.onEvent = () => {}; try { fs.unlinkSync(MPV_SOCK); } catch (e) {} }
  async start() {
    if (this.proc && this.proc.exitCode === null) return;
    const args = ['--no-video', '--idle=yes', '--no-terminal', '--audio-display=no', '--ytdl=no'];
    if (AUDIO_DEVICE) args.push('--audio-device=' + AUDIO_DEVICE);
    args.push('--input-ipc-server=' + MPV_SOCK, '--cache=yes', '--demuxer-max-bytes=64MiB');
    this.proc = spawn('mpv', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc.stderr.on('data', d => { const l = String(d).trim(); if (l && !/pw\.conf|PipeWire/i.test(l)) log('[mpv]', l); });
    this.proc.on('exit', (c, s) => { log('[mpv] exit', c, s); this.proc = null; for (const p of this.pending.values()) p.reject(new Error('mpv exited')); this.pending.clear(); if (this.sock) { try { this.sock.destroy(); } catch (e) {} this.sock = null; } });
    for (let i = 0; i < 300; i++) {
      try { this.sock = net.createConnection(MPV_SOCK); await new Promise((res, rej) => { this.sock.once('connect', res); this.sock.once('error', rej); }); this.attach(); return; }
      catch (e) { try { this.sock && this.sock.destroy(); } catch (x) {} this.sock = null; if (!this.proc) throw new Error('mpv failed to start'); await delay(100); }
    }
    throw new Error('mpv IPC socket unavailable');
  }
  attach() {
    const s = this.sock; this.buf = '';
    s.on('data', d => {
      this.buf += d.toString(); let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); let m;
        try { m = JSON.parse(line); } catch (e) { continue; }
        if (m.request_id != null && this.pending.has(m.request_id)) {
          const p = this.pending.get(m.request_id); this.pending.delete(m.request_id);
          if (m.error && m.error !== 'success') p.reject(new Error(m.error)); else p.resolve(m.data);
        } else if (m.event) { try { this.onEvent(m); } catch (e) {} }
      }
    });
    s.on('error', () => {}); s.on('close', () => { if (this.sock === s) this.sock = null; });
  }
  async cmd(command, ...args) {
    await this.start();
    return new Promise((resolve, reject) => {
      const id = ++this.seq; this.pending.set(id, { resolve, reject });
      this.sock.write(JSON.stringify({ command: [command, ...args], request_id: id }) + '\n');
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); log('[ipc] timeout', id, command); reject(new Error('mpv timeout ' + command)); } }, 20000);
    });
  }
  async kill() { try { this.sock && this.sock.destroy(); } catch (e) {} this.sock = null; if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGTERM'); this.proc = null; }
}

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

/* ---------- stream resolution: Innertube (volumio-yt-support) with a yt-dlp fallback ---------- */
function makeLoader() {
  const worker = new YtDlpWorker();
  worker.warmup().catch(() => {});
  let lib = null, wrapper = null;
  try { lib = require('volumio-yt-support'); } catch (e) { log('[youtube] volumio-yt-support not found, using yt-dlp'); }
  async function getWrapper() {
    if (!wrapper) {
      const cfg = {
        locale: { region: 'US', language: 'en' },
        logger: { info: m => log('[loader]', m), warn: m => log('[loader]', m), error: m => log('[loader]', m) }
      };
      const ck = cookieFileInfo();
      if (ck && ck.header) {
        cfg.account = { cookie: ck.header };
        log('[loader] YouTube account cookie active');
      }
      wrapper = await lib.InnertubeFactory.getWrappedInstance(cfg);
    }
    return wrapper;
  }
  async function innertubeUrl(video) {
    if (!lib) return null;
    try {
      const w = await getWrapper();
      const ib = w.getInnertube();
      let po = null; try { po = (await w.generatePoToken(video.id)).poToken; } catch (e) {}
      const musicClient = String((video.client && (video.client.key || video.client.name)) || '').toUpperCase().includes('MUSIC');
      // First attempt as before (phone's client and context); if it yields no
      // stream (e.g. uploaded YouTube Music tracks), retry with the plain
      // YTMUSIC player, without the sender's playlist/params/ctt.
      const attempts = [
        { client: musicClient ? 'YTMUSIC' : 'ANDROID_VR', withContext: true, withCtt: true },
        { client: 'YTMUSIC', withContext: false, withCtt: false }
      ];
      let lastErr = null;
      for (let i = 0; i < attempts.length; i++) {
        const a = attempts[i];
        try {
          if (a.withCtt && video.context && video.context.ctt) {
            ib.session.context.user = { enableSafetyMode: false, lockedSafetyMode: false, credentialTransferTokens: [{ scope: 'VIDEO', token: video.context.ctt }] };
          } else {
            ib.session.context.user = { enableSafetyMode: false, lockedSafetyMode: false };
          }
          const payload = {
            videoId: video.id, racyCheckOk: true, contentCheckOk: true, enableMdxAutoplay: true, isMdxPlayback: true,
            playbackContext: { contentPlaybackContext: { vis: 0, splay: false, lactMilliseconds: '-1', signatureTimestamp: ib.session.player?.signature_timestamp || 0 } }
          };
          if (po) payload.serviceIntegrityDimensions = { poToken: po };
          if (a.withContext && video.context?.playlistId) payload.playlistId = video.context.playlistId;
          if (a.withContext && video.context?.params) payload.params = video.context.params;
          if (a.withContext && video.context?.index !== undefined) payload.index = video.context.index;
          const res = await ib.actions.execute('/player', { ...payload, client: a.client });
          const info = new (require('volumio-yt-support/dist/innertube.js').YT.VideoInfo)([res], ib.actions, null);
          const fmt = info.chooseFormat({ type: 'audio', format: 'any', quality: 'best' });
          const url = fmt && await fmt.decipher(ib.session.player);
          if (!url) throw new Error('Streaming data not available');
          if (po) { const u = new URL(url); u.searchParams.set('pot', po); return u.toString(); }
          return url;
        } catch (e) {
          lastErr = e;
          if (i === 0) log('[loader] innertube first attempt failed:', e.message || e, '- retrying plain YTMUSIC');
        }
      }
      throw lastErr || new Error('Streaming data not available');
    } catch (e) { log('[loader] innertube failed:', e.message || e); return null; }
  }
  function ytDlpBinary(video) {
    return new Promise(resolvePromise => {
      const url = 'https://www.youtube.com/watch?v=' + encodeURIComponent(video.id);
      const args = ['-g', '-f', 'bestaudio/best', '--no-playlist', '--no-warnings'];
      const ck = cookieFileInfo();
      if (ck && ck.netscape) args.push('--cookies', ck.file);
      else if (ck && ck.header) args.push('--add-header', 'Cookie: ' + ck.header);
      args.push(url);
      const p = spawn(ytdlpBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
      const timer = setTimeout(() => { try { p.kill(); } catch (e) {} resolvePromise(null); }, 60000);
      p.on('error', e => { clearTimeout(timer); log('[loader] yt-dlp not executable:', e.message); resolvePromise(null); });
      p.on('exit', code => {
        clearTimeout(timer);
        const line = out.trim().split('\n').filter(Boolean)[0] || '';
        if (code === 0 && line) return resolvePromise(line);
        log('[loader] yt-dlp failed:', err.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 300)); resolvePromise(null);
      });
    });
  }
  async function ytDlpUrl(video) {
    // Persistent worker: no per-track Python startup cost.
    const t0 = Date.now();
    const w = await worker.resolve(video.id);
    if (w) { log('[loader] resolved in', ((Date.now() - t0) / 1000).toFixed(1) + 's', video.id); return w; }
    return ytDlpBinary(video);
  }
  ytDlpUrl.kill = () => worker.kill();
  // Resolution cache: avoid running yt-dlp twice for the same track
  // (multiple doPlay calls or prefetch).
  const cache = new Map();   // id -> { promise, url, at }
  const CACHE_TTL = 4 * 60 * 1000;
  async function resolve(video, fresh) {
    const id = video && video.id;
    if (!id) return null;
    if (fresh) cache.delete(id);
    const hit = cache.get(id);
    if (hit && (hit.promise || (hit.url && Date.now() - hit.at < CACHE_TTL))) {
      // In flight/resolved: the promise resolves to { url, ok }, not a string
      // (a caller arriving mid-flight must get the URL like everyone else).
      if (hit.promise) { const r = await hit.promise; return r ? r.url : null; }
      cache.delete(id); cache.set(id, hit);
      return hit.url;
    }
    const promise = (async () => {
      // Innertube first: once warm it answers in ~0.2 s and uses the phone's
      // token (ctt) for age-restricted tracks. yt-dlp stays as fallback.
      const t0 = Date.now();
      const viaInnertube = await innertubeUrl(video);
      if (viaInnertube) { log('[loader] resolved in', ((Date.now() - t0) / 1000).toFixed(1) + 's (innertube)', video.id); return { url: viaInnertube, ok: true }; }
      const viaYt = await ytDlpUrl(video);
      return { url: viaYt, ok: !!viaYt };
    })();
    cache.set(id, { promise });
    const r = await promise;
    if (r.ok) {
      cache.set(id, { promise: null, url: r.url, at: Date.now() });
      if (cache.size > 32) { const first = cache.keys().next().value; cache.delete(first); }
    } else {
      cache.delete(id);
    }
    return r.url;
  }
  resolve.prefetch = video => { if (video && video.id) resolve(video).catch(() => {}); };
  // Warm the Innertube/Deno service at startup (~25 s the first time).
  resolve.warmup = async () => {
    if (!lib) return;
    try {
      const w = await getWrapper();
      await w.getInnertube();
      await w.generatePoToken('dQw4w9WgXcQ');
      log('[loader] Innertube ready');
    } catch (e) { log('[loader] Innertube warmup failed:', e.message || e); }
  };
  return resolve;
}

/* ---------- Player: yt-cast-receiver Player backed by mpv ---------- */
const resolveStream = makeLoader();
class MPVPlayer extends Player {
  constructor() {
    super();
    this.mpv = new Mpv();
    this.volume = initialVolume();
    this.duration = 0; this.paused = false; this.playingId = null;
    // Playlist entry being played/loaded: end-file events of an already replaced
    // entry must not count as "track ended".
    this.loadedEntry = null;
    // true while loading a new file: end-file events arriving then belong to the
    // previous file (replace) and must not count as "track ended".
    this.loading = false;
    // Outcome of the current load (mpv 'file-loaded' or error) so a file mpv
    // could not open is not reported as "playing".
    this.loadResult = null; this.loadWaiter = null;
    // Last sought/known position: right after a seek mpv can briefly return null
    // for a moment and the phone would jump back to 0.
    this.lastPos = 0; this.posT = null; this.seekGen = 0;
    // true while moving from one track to the next (end of track): the LOADING
    // sent at track end stays until play() loads the new one.
    this.switching = false;
    // "Soft" stop: yt-cast-receiver does stop() then play() for a track change
    // in the same queue (next/previous or a track picked on the phone). For a
    // moment the stop is not sent to the phone and mpv keeps playing: if
    // play() arrives at once the new file replaces the old one with no STOPPED
    // and no silence; if no play arrives (a real stop), STOPPED is sent and mpv
    // stops when the grace time expires.
    this.softStop = null;   // { timer, AID } pending
    // Next track appended to mpv's playlist with "loadfile append": mpv
    // downloads it in the background (--prefetch-playlist) while the current
    // one plays, so at track end / manual next "playlist-next" starts it at
    // once (file-loaded in ~10 ms instead of ~250 ms opening the stream).
    this.preloaded = null;   // { id, url, entryId }
    // mpv playlist entry that started/is playing (start-file / file-loaded
    // events; only start-file carries the id) and the last entry loaded.
    this.mpvEntry = null;
    this.fileLoadedEntry = null;
    // queue handler with the cache (main() sets it): used by prefetchNext().
    this.queueHandler = null;
  }
  async start() {
    // The queue changes (track added/removed/picked): the track preloaded in
    // mpv may no longer be the next one: remove it and redo the preload.
    const onQueueChange = () => { try { this.refreshPreload(); } catch (e) {} };
    for (const ev of ['playlistUpdated', 'playlistCleared', 'playlistSet', 'playlistAdded', 'videoSelected', 'videoAdded', 'videoRemoved', 'autoplayModeChange']) {
      try { this.queue && this.queue.on && this.queue.on(ev, onQueueChange); } catch (e) {}
    }
    this.mpv.onEvent = e => {
      if (e.event === 'start-file') { if (e.playlist_entry_id != null) this.mpvEntry = e.playlist_entry_id; return; }
      if (e.event === 'file-loaded') {
        this.fileLoadedEntry = this.mpvEntry;
        if (this.loading) { this.loadResult = 'ok'; if (this.loadWaiter) { const w = this.loadWaiter; this.loadWaiter = null; w(true); } }
        return;
      }
      if (e.event === 'end-file' && e.playlist_entry_id != null && e.playlist_entry_id === this.mpvEntry) this.mpvEntry = null;
      // An error/EOF end-file counts as a load failure only if it belongs to the
      // entry being loaded: the previous (replaced) entry's error must not fail
      // the new one.
      const sameEntry = e.playlist_entry_id == null || this.loadedEntry == null || e.playlist_entry_id === this.loadedEntry;
      if (e.event === 'end-file' && this.loading && sameEntry && (e.reason === 'error' || e.reason === 'eof')) {
        this.loadResult = 'error'; if (this.loadWaiter) { const w = this.loadWaiter; this.loadWaiter = null; w(false); }
        return;
      }
      if (e.event !== 'end-file' || !this.playingId || this.loading) return;
      // end-file also fires for the replaced file: only count the current playlist entry.
      if (e.playlist_entry_id != null && this.loadedEntry != null && e.playlist_entry_id !== this.loadedEntry) return;
      if (e.reason === 'stop' || e.reason === 'quit') return;   // stopped by us (stop / replace)
      const id = this.playingId; this.playingId = null;
      // After eof mpv has no time-pos: without this the state sent
      // before next() would show the last 5s-timer position (seconds early).
      if (e.reason === 'eof' && this.duration > 0) this.lastPos = this.duration;
      log('[player] end of track', id, e.reason || '');
      // Natural end of track: move to the next one in LOADING (buffering), not
      // PAUSED. A PAUSED (the user's pause) or STOPPED here, for a moment before
      // next(), stays as "paused" until the next track starts; a real TV stays
      // playing/loading. LOADING stops the phone's timeline at once: in PLAYING
      // it would run past the end while next() waits on the queue.
      this.switching = true;
      this.notifyExternalStateChange(Constants.PLAYER_STATUSES.LOADING)
        .then(() => {
          // If a new play arrived meanwhile (user picked another track), leave
          // next() alone: the newer play is in charge.
          if (!this.switching) return;
          this.switching = false;
          return this.next();
        })
        .catch(() => { this.switching = false; });
    };
    await this.mpv.start();
    this.mpv.cmd('set_property', 'mute', this.volume.muted).catch(() => {});
    this.mpv.cmd('set_property', 'volume', this.volume.muted ? 0 : this.volume.level).catch(() => {});
    // Like a real TV: push the real position to the phone every ~5 s.
    if (this.posT) clearInterval(this.posT);
    this.posT = setInterval(() => {
      if (!(this.playingId && !this.paused && !this.loading)) return;
      this.notifyExternalStateChange().catch(e => log('[player] position update failed:', e.message || e));
    }, 5000);
  }
  // Prefetch the next track: hides the ~8s yt-dlp delay behind current playback.
  prefetchNext() {
    try {
      const st = this.queue && typeof this.queue.getState === 'function' ? this.queue.getState() : null;
      if (!st || this.queue.isUpdating) return;
      const next = st.next || st.autoplay;
      if (next && next.id && next.id !== this.playingId && typeof resolveStream.prefetch === 'function') {
        log('[player] prefetch', next.id);
        resolveStream.prefetch(next);
        // and the queue's previous/next lookup for the same track, so next() does
        // not wait on the network at track end (see CachedPlaylistRequestHandler).
        if (this.queueHandler && typeof this.queueHandler.prefetch === 'function') this.queueHandler.prefetch(next, this.queue);
        if (next.id !== (this.preloaded && this.preloaded.id)) this.refreshPreload();
      }
    } catch (e) {}
  }
  // What should be preloaded right now: the current track's next one (next or
  // autoplay), if any and different from the playing one.
  nextToPreload() {
    try {
      const st = this.queue && typeof this.queue.getState === 'function' ? this.queue.getState() : null;
      if (!st) return null;
      const n = st.next || st.autoplay;
      return n && n.id && n.id !== this.playingId ? n : null;
    } catch (e) { return null; }
  }
  // Removes from mpv's playlist the preloaded entry that is no longer wanted
  // (unless it is the one playing) and then preloads the right track.
  refreshPreload() {
    const want = this.nextToPreload();
    const p = this.preloaded;
    // The preloaded entry is the track about to start (the phone picked that
    // one: setPlaylist changes current and plays the track): keep it.
    let cur = null;
    try { const st = this.queue && this.queue.getState && this.queue.getState(); cur = st && st.current; } catch (e) {}
    const isNextCurrent = p && cur && cur.id === p.id;
    if (p && !isNextCurrent && (!want || want.id !== p.id)) {
      this.preloaded = null;
      this.removePreload(p);
      log('[player] preload removed (queue changed)', p.id);
    }
    if (want && !isNextCurrent && (!this.preloaded || this.preloaded.id !== want.id)) this.preloadTrack(want);
  }
  // Removes the preloaded entry from mpv's playlist (unless it is the one
  // playing): playlist-remove wants an index, not an id, so ask for the
  // playlist and look the id up.
  removePreload(p) {
    if (!p || p.entryId == null || p.entryId === this.mpvEntry) return;
    this.mpv.cmd('get_property', 'playlist').then(pl => {
      const i = Array.isArray(pl) ? pl.findIndex(x => x && x.id === p.entryId) : -1;
      if (i >= 0) return this.mpv.cmd('playlist-remove', String(i));
    }).catch(() => {});
  }
  // Appends the next track to mpv's playlist so mpv downloads it in the
  // background while the current track plays (--prefetch-playlist): at track
  // end / manual next "playlist-next" is enough.
  preloadTrack(video) {
    const wantId = video.id;
    resolveStream(video).then(url => {
      // If another track is loading (loadfile replace empties the playlist)
      // or the queue changed, skip: loadUrl() calls prefetchNext() when done.
      if (!url || this.loading || this.preloaded) return;
      const nextNow = this.nextToPreload();
      if (!nextNow || nextNow.id !== wantId) return;
      return this.mpv.cmd('loadfile', url, 'append', -1).then(r => {
        const nextAfter = this.nextToPreload();
        if (!nextAfter || nextAfter.id !== wantId || this.loading) {
          // The queue changed while appending: remove it at once.
          const entryId = r && r.playlist_entry_id;
          if (entryId != null) this.removePreload({ entryId });
          return;
        }
        this.preloaded = { id: wantId, url, entryId: r && r.playlist_entry_id != null ? r.playlist_entry_id : null };
        log('[player] preload', wantId);
      });
    }).catch(() => {});
  }
  // The phone gets the LOADING state before doPlay loads the new file: it must
  // report the new track's start position, not the old file still in mpv.
  async play(video, position, AID) {
    this.switching = false;
    // The new track takes the place of the softly stopped one: mpv must not
    // be stopped, loadfile replace swaps the file. The soft stop stays until
    // super.play() meets it in stop() (which then cancels it), so no STOPPED
    // is emitted.
    const gen = (this.playGen || 0) + 1;
    this.playGen = gen;
    this.pendingStart = Math.max(0, Number(position) || 0);
    this.lastPos = this.pendingStart;
    this.loading = true;
    // super.play()/doPlay returns true at once (stale) for a superseded play,
    // emitting no further states: LOADING/PLAYING/STOPPED stay with the
    // newest play.
    const p = super.play(video, position, AID);
    this.pendingStart = null;
    return p;
  }
  async doPlay(video, position) {
    const gen = this.playGen || 0;
    const stale = () => (this.playGen || 0) !== gen;
    this.duration = 0;
    // If the first stream fails to load (flaky googlevideo host), retry once
    // with a fresh link.
    let url = await resolveStream(video);
    if (stale()) { log('[player] play superseded (cancelled)', video.id); return true; }
    if (!url) {
      log('[player] no stream for', video.id);
      state.error = 'stream unavailable for ' + video.id; writeState();
      return false;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const ok = await this.loadUrl(video, url, position, gen);
      if (stale()) { log('[player] play superseded during loading', video.id); return true; }
      if (ok) return true;
      if (attempt === 0) {
        log('[player] load failed for', video.id, '- retrying with a fresh link');
        url = await resolveStream(video, true);
        if (stale()) return true;
        if (!url) break;
      }
    }
    state.error = 'mpv failed to load ' + video.id; writeState();
    return false;
  }
  async loadUrl(video, url, position, gen) {
    this.playingId = video.id;
    this.loading = true;
    this.mpv.cmd('set_property', 'pause', true).catch(() => {});
    this.loadResult = null;
    // Clear the entry being loaded before loadfile (entry id returned by
    // loadfile, mpv >= 0.36): events from the previous entry (arriving before
    // the reply) must not match the new one.
    // Track already appended to mpv's playlist (preloadTrack) and from the
    // start: "playlist-next" starts it without reopening the stream (mpv has
    // already downloaded it in the background). Otherwise loadfile replace.
    const usePreload = this.preloaded && this.preloaded.id === video.id && (Number(position) || 0) === 0;
    let r = null;
    let swapped = false;
    if (usePreload) {
      const pe = this.preloaded;
      // At end of track mpv moves BY ITSELF to the next playlist entry (the
      // preloaded one): look at which entry is current in mpv. If it is
      // already the new one, no playlist-next: file-loaded may have arrived.
      let cur = null;
      try { const pl = await this.mpv.cmd('get_property', 'playlist'); cur = Array.isArray(pl) ? pl.find(x => x && x.current) : null; } catch (e) {}
      if (cur && cur.id === pe.entryId) {
        swapped = true;
        this.loadedEntry = pe.entryId;
        this.preloaded = null;
        if (this.fileLoadedEntry === pe.entryId) this.loadResult = 'ok';
        log('[player] already on', video.id);
      } else if (cur && cur.id === this.loadedEntry) {
        try { await this.mpv.cmd('playlist-next', 'weak'); swapped = true; } catch (e) { log('[player] playlist-next error:', e.message); }
        this.loadedEntry = pe.entryId;
        this.preloaded = null;
        // Removes the old entry left before the current one (playlist [old, new]).
        if (swapped) this.mpv.cmd('playlist-remove', 0).catch(() => {});
      } else {
        this.preloaded = null;   // falls back to loadfile replace
      }
    }
    if (!swapped) {
      try { r = await this.mpv.cmd('loadfile', url, 'replace', -1); } catch (e) { log('[player] loadfile slow/error:', e.message); }
      this.preloaded = null;   // loadfile replace empties the playlist
      this.loadedEntry = r && r.playlist_entry_id != null ? r.playlist_entry_id : null;
    }
    if (gen != null && (this.playGen || 0) !== gen) { this.loading = false; return false; }
    // Wait for mpv to say whether the file loaded (or failed) before claiming
    // playback. Up to ~8 s, then start anyway (slow network).
    const loaded = await new Promise(resolveWait => {
      if (this.loadResult) return resolveWait(this.loadResult === 'ok');
      const timer = setTimeout(() => { if (this.loadWaiter) { this.loadWaiter = null; } resolveWait(null); }, 8000);
      this.loadWaiter = ok => { clearTimeout(timer); resolveWait(ok); };
    });
    if (gen != null && (this.playGen || 0) !== gen) { this.loading = false; return false; }
    if (loaded === false) {
      this.loading = false; this.playingId = null;
      log('[player] mpv failed to load', video.id);
      state.error = 'mpv failed to load ' + video.id; writeState();
      return false;
    }
    const deadline = Date.now() + 4000;
    for (;;) {
      const t = await this.mpv.cmd('get_property', 'duration').catch(() => null);
      if (t != null && Number(t) > 0) { this.duration = Number(t); break; }
      if (Date.now() > deadline) break;
      await delay(250);
    }
    this.loading = false;
    this.lastPos = Math.max(0, Number(position) || 0);
    if (position > 0) { try { await this.mpv.cmd('seek', position, 'absolute'); } catch (e) {} }
    await this.mpv.cmd('set_property', 'mute', this.volume.muted);
    await this.mpv.cmd('set_property', 'volume', this.volume.muted ? 0 : this.volume.level);
    await this.mpv.cmd('set_property', 'pause', false);
    this.paused = false;
    this.loading = false;
    if (state.error) { state.error = null; writeState(); }
    log('[player] playing', video.id, 'position', position, 'duration', this.duration);
    this.prefetchNext();
    return true;
  }
  async doPause() { this.cancelSoftStop(); try { await this.mpv.cmd('set_property', 'pause', true); this.paused = true; } catch (e) {} return true; }
  async doResume() { this.cancelSoftStop(); try { await this.mpv.cmd('set_property', 'pause', false); this.paused = false; } catch (e) {} return true; }
  // Stop: if a file is playing, yt-cast-receiver's stop may be only the first
  // half of a track change (setPlaylist does stop() then play()). Wait a
  // moment before stopping mpv and sending STOPPED: if play() arrives at once,
  // the new track replaces the file with loadfile replace (no STOPPED, no
  // silence). If no play arrives, STOPPED is sent and mpv stops when the grace
  // time expires: the user's stop works as before, just ~150 ms later.
  cancelSoftStop() {
    if (this.softStop) { clearTimeout(this.softStop.timer); this.softStop = null; }
  }
  async stop(AID) {
    // A soft stop already pending: the play() that cancels it goes through
    // super.play(), which calls stop() again because the status is still
    // PLAYING. No STOPPED here: cancel the pending stop and let play() go on.
    if (this.softStop) { this.cancelSoftStop(); this.playingId = null; return true; }
    if (!this.playingId) return super.stop(AID);   // nothing playing
    this.switching = false;
    const wasPlaying = this.playGen || 0;
    this.playGen = wasPlaying + 1;   // cancels in-flight loads
    this.loading = false;
    const id = this.playingId; this.playingId = null;
    if (this.loadWaiter) { const w = this.loadWaiter; this.loadWaiter = null; w(false); }
    log('[yt-cast-receiver] soft stop (waiting for play)', id);
    this.cancelSoftStop();
    const entry = { AID };
    entry.timer = setTimeout(() => {
      if (this.softStop !== entry) return;
      this.softStop = null;
      this.doStop().then(() => this.notifyExternalStateChange(Constants.PLAYER_STATUSES.STOPPED, AID)).catch(() => {});
    }, SOFT_STOP_MS);
    if (entry.timer.unref) entry.timer.unref();
    this.softStop = entry;
    return true;
  }
  async doStop() {
    // A stop also cancels any in-flight load.
    this.switching = false;
    this.playGen = (this.playGen || 0) + 1;
    this.playingId = null;
    this.loading = false; this.lastPos = 0;
    if (this.loadWaiter) { const w = this.loadWaiter; this.loadWaiter = null; w(false); }
    this.cancelSoftStop();
    this.preloaded = null;   // mpv stop empties the playlist
    try { await this.mpv.cmd('stop'); } catch (e) {}
    return true;
  }
  async doSeek(position) {
    const target = Math.max(0, Number(position) || 0);
    // Each seek has its own generation: a newer seek supersedes the wait and
    // the old one stops waiting without overwriting lastPos.
    const gen = ++this.seekGen;
    this.lastPos = target;
    try { await this.mpv.cmd('seek', target, 'absolute'); } catch (e) {}
    // Let mpv actually land there: getState() runs right after doSeek.
    for (let i = 0; i < 20 && gen === this.seekGen; i++) {
      const p = Number(await this.mpv.cmd('get_property', 'time-pos').catch(() => NaN));
      if (Number.isFinite(p) && Math.abs(p - target) < 3) break;
      await delay(100);
    }
    return true;
  }
  // Phone volume bar disabled (YMCR_VOLUME_CONTROL=false): always max; ignore
  // the requested value and report 100% back to the sender (with a different
  // 'previous' so yt-cast-receiver emits OnVolumeChanged).
  async setVolume(volume, AID) {
    if (VOLUME_CONTROL) return super.setVolume(volume, AID);
    const requested = {
      level: Math.max(0, Math.min(100, Math.round(Number(volume && volume.level) || 0))),
      muted: !!(volume && volume.muted)
    };
    await this.doSetVolume(requested);
    const current = await this.getState();
    this.emit('state', { current, previous: { ...current, volume: requested }, AID });
    return true;
  }
  // Resets volume to the configured value (YMCR_VOLUME, unmuted):
  // used between sessions when persistence is off.
  async resetVolume() {
    const target = VOLUME_CONTROL ? INITIAL_VOLUME : 100;
    const changed = this.volume.level !== target || this.volume.muted;
    this.volume = { level: target, muted: false };
    if (changed) {
      try { await this.mpv.cmd('set_property', 'mute', false); await this.mpv.cmd('set_property', 'volume', target); } catch (e) {}
    }
    return this.volume;
  }
  async doSetVolume(v) {
    if (!VOLUME_CONTROL) {
      this.volume = { level: 100, muted: false };
    } else {
      this.volume = { level: Math.max(0, Math.min(100, Math.round(Number(v.level) || 0))), muted: !!v.muted };
      if (VOLUME_PERSIST) saveVolume(this.volume);
    }
    try { await this.mpv.cmd('set_property', 'mute', this.volume.muted); await this.mpv.cmd('set_property', 'volume', this.volume.muted ? 0 : this.volume.level); } catch (e) {}
    return true;
  }
  async doGetVolume() { return this.volume; }
  async doGetPosition() {
    // While loading a new track, report the requested position, not the old
    // file's time-pos still in mpv. After a soft stop (mpv still playing while
    // waiting for a play) the position is 0.
    if (this.loading || this.pendingStart != null || this.softStop) return this.lastPos || 0;
    try {
      const p = await this.mpv.cmd('get_property', 'time-pos');
      if (p != null && Number.isFinite(Number(p))) { this.lastPos = Number(p); return this.lastPos; }
    } catch (e) {}
    return this.lastPos || 0;
  }
  async doGetDuration() { try { return Number(await this.mpv.cmd('get_property', 'duration')) || this.duration || 0; } catch (e) { return this.duration || 0; } }
}

/* ---------- queue previous/next cache ----------
   At track end yt-cast-receiver calls Player.next(): the queue moves to the next
   track and THEN awaits getPreviousNextVideos for the new track (network to
   YouTube, ~1.6 s) before play(). That is the buffering-icon wait between
   tracks. The same request is made earlier, when the new track starts
   (prefetchNext), and served from the cache at track end: next() is instant and
   only the audio load remains (~0.4 s). */
const QUEUE_CACHE_TTL = 10 * 60 * 1000;
class CachedPlaylistRequestHandler extends PlaylistRequestHandler {
  // saved: cache-hit counter for tests
  constructor(inner) { super(); this.inner = inner; this.cache = new Map(); this.saved = 0; }
  setLogger(logger) { super.setLogger(logger); try { this.inner.setLogger(logger); } catch (e) {} }
  reset() { this.cache.clear(); try { this.inner.reset(); } catch (e) {} }
  key(target) {
    const c = (target && target.context) || {};
    const cl = (target && target.client) || {};
    return [target && target.id, cl.key || cl.name || cl, c.playlistId || '', c.index == null ? '' : c.index, c.params || '', c.ctt || ''].join('|');
  }
  // Asks for a track's previous/next in advance and keeps the result for the
  // real request (or joins a request already in flight).
  prefetch(target, playlist) {
    if (!target || !target.id) return;
    const k = this.key(target);
    if (this.cache.has(k)) return;
    const entry = {};
    this.cache.set(k, entry);
    const t = setTimeout(() => { if (this.cache.get(k) === entry) this.cache.delete(k); }, QUEUE_CACHE_TTL);
    if (t.unref) t.unref();
    entry.promise = Promise.resolve()
      .then(() => this.inner.getPreviousNextVideos(target, playlist))
      .then(r => { entry.result = r || { previous: null, next: null }; clearTimeout(t); }, e => { if (this.cache.get(k) === entry) this.cache.delete(k); clearTimeout(t); log('[queue] prefetch failed:', e.message || e); });
  }
  async getPreviousNextVideos(target, playlist) {
    const k = this.key(target);
    const entry = this.cache.get(k);
    if (entry) {
      this.cache.delete(k);   // once only
      if (entry.result) { this.saved++; log('[queue] cache used for', target.id); return entry.result; }
      if (entry.promise) {
        try { await entry.promise; } catch (e) {}
        if (entry.result) { this.saved++; log('[queue] cache used for', target.id); return entry.result; }
      }
    }
    return this.inner.getPreviousNextVideos(target, playlist);
  }
}

/* ---------- published state (atomic file) ---------- */
let state = { code: null, updated: 0, status: 'stopped', senders: [], track: null, error: null, name: NAME };
let stateHook = null;
function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(value));
  fs.renameSync(file + '.tmp', file);
}
function writeState() {
  state.updated = Date.now();
  try { writeAtomic(path.join(DATA_DIR, 'state.json'), state); } catch (e) {}
  if (stateHook) { try { stateHook(state); } catch (e) {} }
  log('[state]', JSON.stringify(state));
}
const formatCode = c => String(c || '').replace(/(.{3})/g, '$1 ').trim();

async function start(opts) {
  opts = opts || {};
  stateHook = typeof opts.onState === 'function' ? opts.onState : null;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let web = null;
  try { web = await startWebServer({ state, host: WEB_HOST, port: WEB_PORT, log }); }
  catch (e) { log('[web] page not started:', e.message || e); }
  const player = new MPVPlayer();
  // Queue: the default handler (network to YouTube) wrapped by the cache; the
  // connected senders are used for the request's mdxContext.
  let receiverRef = null;
  const queueInner = new DefaultPlaylistRequestHandler({ getConnectedSendersFn: () => (receiverRef ? receiverRef.getConnectedSenders() : []) });
  const queueHandler = new CachedPlaylistRequestHandler(queueInner);
  player.queueHandler = queueHandler;
  const receiver = new YouTubeCastReceiver(player, {
    dial: { port: DIAL_PORT },
    device: { name: NAME, screenName: NAME },
    app: {
      resetPlayerOnDisconnectPolicy: Constants.RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_EXPLICITLY_DISCONNECTED,
      enableAutoplayOnConnect: true,
      playlistRequestHandler: queueHandler
    },
    dataStore: new FileDataStore(path.join(DATA_DIR, 'datastore.json')),
    logLevel: LOG_LEVEL
  });
  receiverRef = receiver;
  const syncSenders = () => { state.senders = receiver.getConnectedSenders().map(s => s.name || (s.client && s.client.name) || 'device'); writeState(); };
  receiver.on('senderConnect', s => { log('[receiver] sender connected:', s.name, s.client && s.client.name); syncSenders(); });
  receiver.on('senderDisconnect', (s, implicit) => {
    log('[receiver] sender disconnected:', s.name, implicit ? '(implicit)' : '');
    syncSenders();
    // With volume persistence off, reset to the configured volume at the end
    // of the session for the next connection.
    if (!VOLUME_PERSIST && receiver.getConnectedSenders().length === 0) player.resetVolume().catch(() => {});
  });
  receiver.on('error', e => { log('[receiver] error:', e.message || e); state.error = e.message || String(e); writeState(); });
  receiver.on('terminate', e => { log('[receiver] terminated:', e.message || e); state.status = 'error'; state.error = e.message || String(e); writeState(); process.exit(1); });
  player.on('state', ({ current }) => {
    const q = current && current.queue && current.queue.current;
    state.status = current.status === Constants.PLAYER_STATUSES.PLAYING ? 'playing' : current.status === Constants.PLAYER_STATUSES.PAUSED ? 'paused' : current.status === Constants.PLAYER_STATUSES.LOADING ? 'loading' : 'idle';
    state.track = q ? { id: q.id, title: q.title || null, artist: q.artist || null } : state.track;
    if (!q && state.status === 'idle') state.track = null;
    state.pos = current && Number.isFinite(Number(current.position)) ? Math.round(Number(current.position) * 10) / 10 : null;
    state.dur = current && Number.isFinite(Number(current.duration)) ? Math.round(Number(current.duration) * 10) / 10 : null;
    writeState();
  });

  await player.start();
  resolveStream.warmup && resolveStream.warmup().catch(() => {});
  await receiver.start();
  state.status = 'running'; state.error = null; writeState();
  log('[receiver] started, DIAL port', DIAL_PORT, 'name', NAME);

  const svc = receiver.getPairingCodeRequestService();
  svc.on('request', () => log('[receiver] requesting pairing code'));
  svc.on('response', code => { state.code = formatCode(code); state.error = null; writeState(); log('\n=== PAIRING CODE === ' + state.code); });
  svc.on('error', e => { log('[receiver] code error:', e.message || e); state.error = 'pairing: ' + (e.message || e); writeState(); });
  svc.start();

  const shutdown = async () => {
    try { svc.stop(); await receiver.stop(); } catch (e) {}
    try { resolveStream.kill && resolveStream.kill(); } catch (e) {}
    try { if (web) await web.stop(); } catch (e) {}
    await player.mpv.kill();
    state.status = 'stopped'; state.error = null; writeState();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
}
// Exported for the CLI, integrations and tests.
module.exports = { MPVPlayer, Mpv, CachedPlaylistRequestHandler, state, writeState, formatCode, parseVolume, parseCookieText, start };
if (require.main === module) start().catch(e => { log('[receiver] startup failed:', e.message || e); state.status = 'error'; state.error = e.message || String(e); writeState(); process.exit(1); });
