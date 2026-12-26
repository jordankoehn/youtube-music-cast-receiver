'use strict';
const { Player, Constants } = require('./yt-cast.js');
const { Mpv } = require('./mpv.js');
const { resolveStream } = require('./stream-resolver.js');
const { initialVolume, saveVolume, INITIAL_VOLUME, VOLUME_CONTROL, VOLUME_PERSIST } = require('./config.js');
const { state, writeState } = require('./state.js');
const { log, delay } = require('./log.js');

// How long mpv keeps playing after a stop waiting for a track-change play()
// (yt-cast-receiver's stop + play): enough for the IPC round trip.
const SOFT_STOP_MS = 150;

/* ---------- Player: yt-cast-receiver Player backed by mpv ---------- */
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

module.exports = { MPVPlayer };
