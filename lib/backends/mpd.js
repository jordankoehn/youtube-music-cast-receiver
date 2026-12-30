'use strict';
const fs = require('fs');
const { EventEmitter } = require('events');
const { MpdClient, toObject, toSongList } = require('../mpd-client.js');
const { MPD_SOCKET, MPD_HOST, MPD_PORT, MPD_PASSWORD } = require('../config.js');
const { log, delay } = require('../log.js');

const DEFAULT_MPD_PORT = 6600;
const COMMAND_TIMEOUT_MS = 20000;
const CONNECT_TIMEOUT_MS = 10000;
const DURATION_WAIT_MS = 1200;
const LOAD_START_TIMEOUT_MS = 8000;
const LOAD_POLL_MS = 100;
const LOAD_STABLE_MS = 2000;
const SEEK_ATTEMPTS = 4;
const SEEK_RETRY_MS = 100;
const IDLE_BACKOFF_MIN_MS = 200;
const IDLE_BACKOFF_MAX_MS = 5000;
const AUTO_SOCKET_PATHS = ['/run/mpd/socket', '/var/run/mpd/socket'];
// Playback modes saved before taking over MPD's queue and restored on close.
const PLAYER_OPTIONS = ['repeat', 'random', 'single', 'consume', 'crossfade'];

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// MPD status reports `elapsed`/`duration` on newer versions and `time`
// ("elapsed:duration") on older ones.
function statusTime(st, field) {
  if (!st) return null;
  let value = numberOrNull(st[field]);
  if (value == null && st.time) {
    const parts = String(st.time).split(':');
    if (parts.length === 2) value = numberOrNull(parts[field === 'duration' ? 1 : 0]);
  }
  return value;
}
function statusDuration(st) {
  const d = statusTime(st, 'duration');
  return d != null && d > 0 ? d : null;
}
function statusElapsed(st) {
  return statusTime(st, 'elapsed');
}
function isActiveState(state) {
  return state === 'play' || state === 'pause';
}

function findAutoSocket() {
  for (const p of AUTO_SOCKET_PATHS) {
    try { if (fs.statSync(p).isSocket()) return p; } catch (e) {}
  }
  return '';
}

function endpointLabel(opts) {
  return opts.socket ? opts.socket : (opts.host + ':' + opts.port);
}

// Connection candidates in priority order. An explicit socket (--mpd-socket /
// YMCR_MPD_SOCKET) is used exclusively; an auto-detected socket can be stale
// (left behind by a stopped MPD), so TCP host/port is tried as a fallback.
function buildConnectionAttempts(opts) {
  const port = Number(opts.port != null ? opts.port : MPD_PORT);
  const base = {
    host: opts.host || MPD_HOST,
    port: Number.isFinite(port) ? port : DEFAULT_MPD_PORT,
    password: opts.password != null ? opts.password : MPD_PASSWORD,
    timeoutMs: COMMAND_TIMEOUT_MS,
    connectTimeout: CONNECT_TIMEOUT_MS
  };
  const configuredSocket = opts.socket != null ? String(opts.socket) : MPD_SOCKET;
  if (configuredSocket) return [{ ...base, socket: configuredSocket }];
  const autoSocket = findAutoSocket();
  const attempts = [];
  if (autoSocket) attempts.push({ ...base, socket: autoSocket });
  attempts.push({ ...base, socket: '' });
  return attempts;
}

/* ---------- MpdBackend: playback through an existing MPD daemon ----------
   The receiver never spawns or kills MPD. It owns MPD's queue and cast volume
   while active: the next URL is queued with `addid` so MPD can preload and
   advance to it without a gap, and a separate `idle player` connection
   detects end-of-track and automatic preload advance.
   Events: 'ended' { reason } when the active track ends naturally.
   Backend interface (see CastPlayer in lib/player.js):
     start(), close(), load(url, position, preload),
     setPaused(bool), stop(), seek(sec), getPosition(), getDuration(),
     setVolume({level,muted}), preload(url), removePreload(token). */
class MpdBackend extends EventEmitter {
  constructor(opts) {
    super();
    opts = opts || {};
    this.name = 'mpd';
    this._connectionAttempts = buildConnectionAttempts(opts);
    const first = this._connectionAttempts[0];
    this.client = new MpdClient(first);
    this.idleClient = new MpdClient({ ...first, timeoutMs: 0 });
    this.endpoint = endpointLabel(first);
    // MPD can take a moment to report duration for HTTP streams; don't hold
    // PLAYING for the full mpv duration wait.
    this.durationWaitMs = DURATION_WAIT_MS;

    // Active playback/queue state. `activeId` is the MPD song id the receiver
    // considers playing; song ids are unique within MPD's queue.
    this.activeId = null;
    this.preloadedToken = null;
    this.endedFor = null;
    this.loadGen = 0;
    this.loading = false;
    this.stopping = false;
    this.closed = false;
    // Saved playback options and connection resources.
    this.savedOptions = null;
    this.idlePromise = null;
    this.volumeWarned = false;
  }

  _optionsFromStatus(st) {
    const out = {};
    for (const option of PLAYER_OPTIONS) {
      if (st && st[option] != null) out[option] = String(st[option]);
    }
    return out;
  }

  async _disablePlayerOptions() {
    for (const option of PLAYER_OPTIONS) {
      try { await this.client.cmd(option, '0'); } catch (e) {}
    }
  }

  async _restorePlayerOptions() {
    const saved = this.savedOptions || {};
    for (const option of Object.keys(saved)) {
      try { await this.client.cmd(option, saved[option]); } catch (e) {}
    }
  }

  async start() {
    const attempts = this._connectionAttempts;
    let lastErr = null;
    for (let i = 0; i < attempts.length; i++) {
      const opts = attempts[i];
      const label = endpointLabel(opts);
      if (i > 0) {
        const why = lastErr && lastErr.message ? lastErr.message : String(lastErr);
        log('[mpd]', endpointLabel(attempts[0]), 'unavailable (' + why + '); trying', label);
      }
      this.client = new MpdClient(opts);
      this.idleClient = new MpdClient({ ...opts, timeoutMs: 0 });
      try {
        await this.client.connect();
        const st = toObject(await this.client.cmd('status'));
        this.savedOptions = this._optionsFromStatus(st);
        await this._disablePlayerOptions();
        this.endpoint = label;
        this._startIdle();
        return;
      } catch (e) {
        lastErr = e;
        try { this.client.close(); } catch (x) {}
        try { this.idleClient.close(); } catch (x) {}
      }
    }
    this.closed = true;
    const err = lastErr || new Error('connection failed');
    throw new Error('cannot connect to MPD (' + this.endpoint + '): ' + (err.message || err)
      + ' — is MPD running? Check `systemctl status mpd` or `systemctl --user status mpd`'
      + ' (or `/etc/init.d/mpd status` on OpenWrt), or pass --mpd-socket / --mpd-host / --mpd-port');
  }

  // Background loop: wait for MPD player changes and re-check whether the
  // active song ended (including when MPD auto-advanced to a preloaded song).
  // Reconnects with backoff if MPD restarts.
  _startIdle() {
    if (this.idlePromise || this.closed) return;
    this.idlePromise = (async () => {
      let backoff = IDLE_BACKOFF_MIN_MS;
      while (!this.closed) {
        try {
          await this.idleClient.connect();
          backoff = IDLE_BACKOFF_MIN_MS;
          // Re-sync after a (re)connect: MPD may have restarted and stopped.
          await this._checkStatus();
          const lines = await this.idleClient.cmd('idle', 'player');
          if (this.closed) break;
          if (lines && lines.length) await this._checkStatus();
        } catch (e) {
          if (this.closed) break;
          this.idleClient.reset();
          log('[mpd] idle connection lost:', e.message || e);
          await delay(backoff);
          backoff = Math.min(IDLE_BACKOFF_MAX_MS, backoff * 2);
        }
      }
    })();
  }

  async _checkStatus() {
    if (this.loading || this.stopping || this.closed || this.activeId == null) return;
    let st;
    try { st = toObject(await this.client.cmd('status')); } catch (e) { return; }
    // Re-check after awaiting: a load/stop may have started meanwhile.
    if (this.loading || this.stopping || this.closed || this.activeId == null) return;
    const songid = numberOrNull(st.songid);
    if (isActiveState(st.state)) {
      // A different song id means MPD moved to the next/preloaded entry (or
      // was changed externally): the active track is over.
      if (songid != null && songid !== this.activeId) this._emitEnded('eof');
    } else if (st.state === 'stop' || !st.state) {
      this._emitEnded('eof');
    }
  }

  _emitEnded(reason) {
    if (this.activeId == null || this.endedFor === this.activeId) return;
    const id = this.activeId;
    this.endedFor = id;
    log('[mpd] end of track', id, reason || 'eof');
    this.emit('ended', { reason: reason || 'eof' });
  }

  _markPlaying(id) {
    this.activeId = id;
    this.endedFor = null;
    this.loading = false;
  }

  // MPD returns OK for playid before the stream is actually decoded. Wait for
  // the song to be playing with audio/elapsed evidence (or a stable playing
  // state on builds that omit those fields), up to LOAD_START_TIMEOUT_MS.
  async _waitStarted(id, gen) {
    const deadline = Date.now() + LOAD_START_TIMEOUT_MS;
    let playSince = null;
    while (Date.now() < deadline && this.loadGen === gen && !this.closed) {
      let st = null;
      try { st = toObject(await this.client.cmd('status')); } catch (e) {}
      if (this.loadGen !== gen || this.closed) return false;
      if (st) {
        const songid = numberOrNull(st.songid);
        if (st.state === 'stop') return false;
        if (isActiveState(st.state) && songid === id) {
          if (st.audio || (statusElapsed(st) || 0) > 0.05) return true;
          if (playSince == null) playSince = Date.now();
          if (Date.now() - playSince >= LOAD_STABLE_MS) return true;
        } else if (songid != null && songid !== id) {
          return false;
        }
      }
      await delay(LOAD_POLL_MS);
    }
    if (this.loadGen !== gen || this.closed) return false;
    // Slow decoder: if MPD still says it is playing the intended song, accept.
    try {
      const st = toObject(await this.client.cmd('status'));
      return isActiveState(st.state) && numberOrNull(st.songid) === id;
    } catch (e) { return false; }
  }

  // Use a preloaded entry if possible.
  // Returns true when the preloaded song is now playing, false to fall back
  // to a fresh load, or null if this load was superseded.
  async _tryUsePreload(preload, gen) {
    const token = Number(preload.token);
    const st = toObject(await this.client.cmd('status'));
    if (this.loadGen !== gen) return null;
    const songid = numberOrNull(st.songid);
    // Natural end of track: MPD already auto-advanced to the queued entry.
    if (isActiveState(st.state) && songid === token) {
      this._markPlaying(token);
      this.preloadedToken = null;
      log('[mpd] already on', preload.id);
      return true;
    }
    // Manual next: the preloaded entry is queued behind the current one.
    if (this.activeId != null && songid === this.activeId) {
      const songs = toSongList(await this.client.cmd('playlistinfo'));
      if (this.loadGen !== gen) return null;
      if (songs.some(s => numberOrNull(s.Id) === token)) {
        const oldId = this.activeId;
        await this.client.cmd('playid', token);
        if (this.loadGen !== gen) return null;
        try { await this.client.cmd('deleteid', oldId); } catch (e) {}
        this._markPlaying(token);
        this.preloadedToken = null;
        return true;
      }
    }
    // Stale preloaded token: remove it and fall back to a fresh load.
    if (this.preloadedToken === token) this.preloadedToken = null;
    try { await this.client.cmd('deleteid', token); } catch (e) {}
    return false;
  }

  async load(url, position, preload) {
    const gen = ++this.loadGen;
    const isCurrent = () => this.loadGen === gen && !this.closed;
    this.loading = true;
    this.endedFor = null;
    this.stopping = false;
    const targetPos = Number(position) || 0;
    try {
      if (preload && preload.token != null && targetPos === 0 && isCurrent()) {
        let used;
        try {
          used = await this._tryUsePreload(preload, gen);
        } catch (e) {
          log('[mpd] preload use failed:', e.message || e);
          used = false;
        }
        if (used === null) return false;
        if (used) return true;
        if (!isCurrent()) return false;
      }
      if (!isCurrent()) return false;
      // Fresh load: replace the queue with the single new stream.
      this.activeId = null;
      this.preloadedToken = null;
      try { await this.client.cmd('clear'); } catch (e) { log('[mpd] clear failed:', e.message || e); }
      if (!isCurrent()) return false;
      const added = toObject(await this.client.cmd('addid', url));
      if (!isCurrent()) return false;
      const id = numberOrNull(added.Id);
      if (id == null) { this.loading = false; return false; }
      await this.client.cmd('playid', id);
      if (!isCurrent()) return false;
      const ok = await this._waitStarted(id, gen);
      if (!isCurrent()) return false;
      this.loading = false;
      if (!ok) {
        this.activeId = null;
        log('[mpd] playback did not start', id);
        return false;
      }
      this._markPlaying(id);
      return true;
    } catch (e) {
      log('[mpd] load failed:', e.message || e);
      if (isCurrent()) { this.loading = false; this.activeId = null; }
      return false;
    }
  }

  async setPaused(paused) {
    try {
      const st = toObject(await this.client.cmd('status'));
      if (paused) {
        if (st.state === 'play') await this.client.cmd('pause', '1');
      } else if (st.state === 'pause') {
        await this.client.cmd('pause', '0');
      }
    } catch (e) {
      log('[mpd] pause failed:', e.message || e);
    }
  }

  async stop() {
    this.loadGen++;
    this.loading = false;
    this.stopping = true;
    this.activeId = null;
    this.preloadedToken = null;
    this.endedFor = null;
    try {
      try { await this.client.cmd('stop'); } catch (e) {}
      try { await this.client.cmd('clear'); } catch (e) {}
    } finally {
      this.stopping = false;
    }
  }

  async seek(position) {
    const pos = Math.max(0, Number(position) || 0);
    const arg = pos.toFixed(3);
    let lastErr = null;
    for (let attempt = 0; attempt < SEEK_ATTEMPTS && !this.closed; attempt++) {
      try { await this.client.cmd('seekcur', arg); return true; } catch (e) { lastErr = e; }
      try {
        if (this.activeId != null) { await this.client.cmd('seekid', this.activeId, arg); return true; }
      } catch (e) { lastErr = e; }
      await delay(SEEK_RETRY_MS);
    }
    if (lastErr) log('[mpd] seek failed:', lastErr.message || lastErr);
    return false;
  }

  async _status() {
    try { return toObject(await this.client.cmd('status')); } catch (e) { return null; }
  }

  async getPosition() {
    const st = await this._status();
    if (!st || st.state === 'stop') return null;
    return statusElapsed(st);
  }

  async getDuration() {
    const st = await this._status();
    if (!st) return null;
    let duration = statusDuration(st);
    if (duration == null) {
      try {
        const song = toObject(await this.client.cmd('currentsong'));
        duration = numberOrNull(song.duration);
        if (duration == null) duration = numberOrNull(song.Time);
      } catch (e) {}
    }
    return duration != null && duration > 0 ? duration : null;
  }

  async setVolume(v) {
    const muted = !!(v && v.muted);
    const level = Math.max(0, Math.min(100, Math.round(Number(v && v.level) || 0)));
    const target = muted ? 0 : level;
    try {
      await this.client.cmd('setvol', String(target));
    } catch (e) {
      if (!this.volumeWarned) {
        this.volumeWarned = true;
        log('[mpd] setvol failed (output without mixer?):', e.message || e);
      }
    }
  }

  async preload(url) {
    if (this.closed || this.activeId == null) return null;
    try {
      const st = toObject(await this.client.cmd('status'));
      if (!isActiveState(st.state)) return null;
      const added = toObject(await this.client.cmd('addid', url));
      const id = numberOrNull(added.Id);
      if (id == null) return null;
      this.preloadedToken = id;
      return id;
    } catch (e) {
      log('[mpd] preload failed:', e.message || e);
      return null;
    }
  }

  async removePreload(token) {
    if (token == null) return;
    const id = Number(token);
    if (this.preloadedToken === id) this.preloadedToken = null;
    if (this.activeId === id) return;
    try { await this.client.cmd('deleteid', id); } catch (e) {}
  }

  // Graceful shutdown: stop/clear the queue we used, restore MPD's original
  // playback options and close the sockets. The MPD daemon keeps running.
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.loadGen++;
    this.loading = false;
    this.stopping = true;
    this.activeId = null;
    this.preloadedToken = null;
    try {
      try { await this.client.cmd('stop'); } catch (e) {}
      try { await this.client.cmd('clear'); } catch (e) {}
      await this._restorePlayerOptions();
    } finally {
      this.stopping = false;
      this.idleClient.close();
      this.client.close();
      if (this.idlePromise) {
        try { await this.idlePromise; } catch (e) {}
      }
      this.idlePromise = null;
    }
  }
}

module.exports = { MpdBackend };
