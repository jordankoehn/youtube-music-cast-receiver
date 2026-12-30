'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { log } = require('./log.js');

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
// Playback backend: auto (mpv if installed, else MPD), MPD, or mpv.
const BACKENDS = ['auto', 'mpd', 'mpv'];
const BACKEND = String(process.env.YMCR_BACKEND || 'auto').trim().toLowerCase();
function isExecutable(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (e) { return false; }
}
function mpvAvailable() {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir && isExecutable(path.join(dir, 'mpv'))) return true;
  }
  return false;
}
// Resolves auto by checking PATH: mpv on desktop, MPD on OpenWrt (no mpv).
function resolveBackend(name) {
  const b = String(name == null || name === '' ? 'auto' : name).trim().toLowerCase();
  if (b === 'mpd') return 'mpd';
  if (b === 'mpv') return 'mpv';
  if (b === 'auto') return mpvAvailable() ? 'mpv' : 'mpd';
  throw new Error('unknown playback backend: ' + name + ' (expected auto, mpd or mpv)');
}
// MPD connection: an explicit Unix socket, or host/port (default localhost).
const MPD_SOCKET = process.env.YMCR_MPD_SOCKET || '';
const MPD_HOST = process.env.YMCR_MPD_HOST || '127.0.0.1';
const MPD_PORT = Number(process.env.YMCR_MPD_PORT || 6600);
const MPD_PASSWORD = process.env.YMCR_MPD_PASSWORD || '';
// Ephemeral status file; OpenWrt can point this at tmpfs to avoid flash writes.
const STATE_FILE = process.env.YMCR_STATE_FILE || path.join(DATA_DIR, 'state.json');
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

module.exports = {
  DATA_DIR, MPV_SOCK, NAME, DIAL_PORT, AUDIO_DEVICE, ytdlpBin, LOG_LEVEL, WEB_HOST, WEB_PORT,
  BACKENDS, BACKEND, resolveBackend, MPD_SOCKET, MPD_HOST, MPD_PORT, MPD_PASSWORD, STATE_FILE,
  cookiesFile, parseCookieText, cookieFileInfo,
  parseVolume, parseBool, INITIAL_VOLUME, VOLUME_CONTROL, VOLUME_PERSIST, VOLUME_FILE,
  readSavedVolume, saveVolume, initialVolume
};
