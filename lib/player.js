'use strict';
const { Constants } = require('./yt-cast.js');
const { PreloadPlayer } = require('./player-preload.js');
const { Mpv } = require('./mpv.js');
const { MpvBackend } = require('./backends/mpv.js');
const { MpdBackend } = require('./backends/mpd.js');
const { resolveStream } = require('./stream-resolver.js');
const { initialVolume, saveVolume, INITIAL_VOLUME, VOLUME_CONTROL, VOLUME_PERSIST, resolveBackend } = require('./config.js');
const { state, writeState } = require('./state.js');
const { log, delay } = require('./log.js');

// How long the backend keeps playing after a stop waiting for a track-change
// play() (yt-cast-receiver's stop + play): enough for the IPC round trip.
const SOFT_STOP_MS = 150;

/* ---------- CastPlayer: yt-cast-receiver Player backed by a playback backend ----------
   A backend (lib/backends/mpv.js or lib/backends/mpd.js) implements:
     name, durationWaitMs (optional)
     start(), close(), load(url, position, preload), setPaused(bool),
     stop(), seek(seconds), getPosition(), getDuration(),
     setVolume({ level, muted }), preload(url), removePreload(token)
   and emits 'ended' ({ reason }) when the active track ends naturally.
   Everything about the cast protocol (queue, state reporting, retries, soft
   stop, volume persistence, prefetch) lives in CastPlayer/PreloadPlayer. */
class CastPlayer extends PreloadPlayer {
  constructor(backend) {
    super(backend);
    this.volume = initialVolume();
    this.duration = 0;
    this.paused = false;
    this.playingId = null;
    // true while loading a new file: ended events arriving then belong to the
    // previous file (replace) and must not count as "track ended".
    this.loading = false;
    // Last sought/known position: right after a seek the backend can briefly
    // return null for a moment and the phone would jump back to 0.
    this.lastPos = 0;
    this.posT = null;
    this.seekGen = 0;
    // true while moving from one track to the next (end of track): the LOADING
    // sent at track end stays until play() loads the new one.
    this.switching = false;
    // "Soft" stop: yt-cast-receiver does stop() then play() for a track change
    // in the same queue (next/previous or a track picked on the phone). For a
    // moment the stop is not sent to the phone and the backend keeps playing:
    // if play() arrives at once the new file replaces the old one with no
    // STOPPED and no silence; if no play arrives (a real stop), STOPPED is sent
    // and the backend stops when the grace time expires.
    this.softStop = null;   // { timer, AID } pending
    this.pendingStart = null;
    this.playGen = 0;
  }
  async start() {
    // The queue changes (track added/removed/picked): the track preloaded in
    // the backend may no longer be the next one: remove it and redo preload.
    const onQueueChange = () => { try { this.refreshPreload(); } catch (e) {} };
    for (const ev of ['playlistUpdated', 'playlistCleared', 'playlistSet', 'playlistAdded', 'videoSelected', 'videoAdded', 'videoRemoved', 'autoplayModeChange']) {
      try { this.queue && this.queue.on && this.queue.on(ev, onQueueChange); } catch (e) {}
    }
    this.backend.on('ended', e => this.onBackendEnded(e));
    await this.backend.start();
    await this.applyVolume(this.volume);
    // Like a real TV: push the real position to the phone every ~5 s.
    if (this.posT) clearInterval(this.posT);
    this.posT = setInterval(() => {
      if (!(this.playingId && !this.paused && !this.loading)) return;
      this.notifyExternalStateChange().catch(e => log('[player] position update failed:', e.message || e));
    }, 5000);
  }
  async applyVolume(v) {
    try { await this.backend.setVolume({ level: v.level, muted: v.muted }); } catch (e) {}
  }
  // Wait briefly for the backend to report the stream duration (mpv reports
  // it quickly; MPD may not know yet for remote streams).
  async waitForDuration() {
    const wait = this.backend.durationWaitMs == null ? 4000 : this.backend.durationWaitMs;
    const deadline = Date.now() + wait;
    for (;;) {
      const t = await this.backend.getDuration().catch(() => null);
      if (t != null && Number(t) > 0) { this.duration = Number(t); return; }
      if (Date.now() > deadline) return;
      await delay(250);
    }
  }
  onBackendEnded(e) {
    if (!this.playingId || this.loading) return;
    const reason = (e && e.reason) || 'eof';
    if (reason === 'stop' || reason === 'quit') return;   // stopped by us (stop / replace)
    const id = this.playingId; this.playingId = null;
    // After eof there is no position: without this the state sent before
    // next() would show the last 5s-timer position (seconds early).
    if (reason === 'eof' && this.duration > 0) this.lastPos = this.duration;
    log('[player] end of track', id, reason);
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
  }
  // The phone gets the LOADING state before doPlay loads the new file: it must
  // report the new track's start position, not the old file still in the
  // backend.
  async play(video, position, AID) {
    this.switching = false;
    // The new track takes the place of the softly stopped one: the backend
    // must not be stopped, load replaces/switches the file. The soft stop
    // stays until super.play() meets it in stop() (which then cancels it), so
    // no STOPPED is emitted.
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
        // Retry with a fresh yt-dlp URL: re-running Innertube can return the
        // same kind of URL that the player just failed to open (e.g. some
        // made-for-kids tracks reject the player's unbounded Range request
        // with HTTP 403, while yt-dlp's TVHTML5 URL plays normally).
        log('[player] load failed for', video.id, '- retrying via yt-dlp');
        url = await resolveStream(video, true, { forceYtDlp: true });
        if (stale()) return true;
        if (!url) break;
      }
    }
    state.error = this.backend.name + ' failed to load ' + video.id; writeState();
    return false;
  }
  async loadUrl(video, url, position, gen) {
    this.playingId = video.id;
    this.loading = true;
    // Track already appended to the backend queue (preloadTrack) and from the
    // start: use it directly if possible (no need to pause the old track
    // first: the backend switches straight to the preloaded/new entry).
    const usePreload = this.preloaded && this.preloaded.id === video.id && (Number(position) || 0) === 0 ? this.preloaded : null;
    if (usePreload) this.preloaded = null;
    else { try { await this.backend.setPaused(true); } catch (e) {} }
    const loaded = await this.backend.load(url, position, usePreload);
    if (gen != null && (this.playGen || 0) !== gen) return false;
    if (loaded === false) {
      this.loading = false; this.playingId = null;
      log(`[player] ${this.backend.name} failed to load`, video.id);
      state.error = this.backend.name + ' failed to load ' + video.id; writeState();
      return false;
    }
    await this.waitForDuration();
    this.loading = false;
    this.lastPos = Math.max(0, Number(position) || 0);
    if (position > 0) { try { await this.backend.seek(position); } catch (e) {} }
    await this.applyVolume(this.volume);
    try { await this.backend.setPaused(false); } catch (e) {}
    this.paused = false;
    if (state.error) { state.error = null; writeState(); }
    log('[player] playing', video.id, 'position', position, 'duration', this.duration);
    this.prefetchNext();
    return true;
  }
  async doPause() {
    this.cancelSoftStop();
    try { await this.backend.setPaused(true); this.paused = true; } catch (e) {}
    return true;
  }
  async doResume() {
    this.cancelSoftStop();
    try { await this.backend.setPaused(false); this.paused = false; } catch (e) {}
    return true;
  }
  // Stop: if a file is playing, yt-cast-receiver's stop may be only the first
  // half of a track change (setPlaylist does stop() then play()). Wait a
  // moment before stopping the backend and sending STOPPED: if play() arrives
  // at once, the new track replaces the file with no STOPPED, no silence. If
  // no play arrives, STOPPED is sent and the backend stops when the grace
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
    this.playGen = (this.playGen || 0) + 1;   // cancels in-flight loads
    this.loading = false;
    const id = this.playingId; this.playingId = null;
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
    this.cancelSoftStop();
    this.preloaded = null;   // backend stop empties its queue
    try { await this.backend.stop(); } catch (e) {}
    return true;
  }
  async doSeek(position) {
    const target = Math.max(0, Number(position) || 0);
    // Each seek has its own generation: a newer seek supersedes the wait and
    // the old one stops waiting without overwriting lastPos.
    const gen = ++this.seekGen;
    this.lastPos = target;
    try { await this.backend.seek(target); } catch (e) {}
    // Let the backend actually land there: getState() runs right after doSeek.
    for (let i = 0; i < 20 && gen === this.seekGen; i++) {
      const raw = await this.backend.getPosition().catch(() => null);
      const p = raw == null ? NaN : Number(raw);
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
    if (changed) await this.applyVolume(this.volume);
    return this.volume;
  }
  async doSetVolume(v) {
    if (!VOLUME_CONTROL) {
      this.volume = { level: 100, muted: false };
    } else {
      this.volume = { level: Math.max(0, Math.min(100, Math.round(Number(v.level) || 0))), muted: !!v.muted };
      if (VOLUME_PERSIST) saveVolume(this.volume);
    }
    await this.applyVolume(this.volume);
    return true;
  }
  async doGetVolume() { return this.volume; }
  async doGetPosition() {
    // While loading a new track, report the requested position, not the old
    // file's time-pos still in the backend. After a soft stop (still playing
    // while waiting for a play) the position is 0.
    if (this.loading || this.pendingStart != null || this.softStop || this.switching) return this.lastPos || 0;
    try {
      const p = await this.backend.getPosition();
      if (p != null && Number.isFinite(Number(p))) { this.lastPos = Number(p); return this.lastPos; }
    } catch (e) {}
    return this.lastPos || 0;
  }
  async doGetDuration() {
    try {
      const d = Number(await this.backend.getDuration());
      return (Number.isFinite(d) && d > 0) ? d : (this.duration || 0);
    } catch (e) { return this.duration || 0; }
  }
  async close() {
    this.cancelSoftStop();
    if (this.posT) { clearInterval(this.posT); this.posT = null; }
    try { await this.backend.close(); } catch (e) {}
  }
}

/* ---------- MPVPlayer: mpv backend (desktop / development) ---------- */
class MPVPlayer extends CastPlayer {
  constructor() {
    const mpv = new Mpv();
    super(new MpvBackend(mpv));
    this.mpv = mpv;   // kept for tests and integrations
  }
}

/* ---------- MPDPlayer: MPD backend (OpenWrt / MPD daemon) ---------- */
class MPDPlayer extends CastPlayer {
  constructor(opts) {
    super(new MpdBackend(opts));
    this.mpd = this.backend;
  }
}

function createPlayer(backendName) {
  const name = resolveBackend(backendName);
  if (name === 'mpv') return new MPVPlayer();
  if (name === 'mpd') return new MPDPlayer();
  throw new Error('unknown playback backend: ' + backendName);
}

module.exports = { CastPlayer, MPVPlayer, MPDPlayer, createPlayer };
