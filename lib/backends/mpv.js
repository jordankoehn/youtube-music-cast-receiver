'use strict';
const { EventEmitter } = require('events');
const { log } = require('../log.js');

const LOAD_TIMEOUT_MS = 8000;

/* ---------- mpv playback backend: persistent process over JSON IPC ----------
   Wraps the existing mpv playlist / event logic behind the backend interface
   used by CastPlayer: load(url, position, preload) resolves true/false once
   mpv has loaded (or failed to load) the file, and the backend emits 'ended'
   when the current file reaches its natural end. */
class MpvBackend extends EventEmitter {
  constructor(mpv) {
    super();
    this.name = 'mpv';
    this.mpv = mpv;
    this.durationWaitMs = 4000;
    // true while loading a new file: end-file events arriving then belong to
    // the previous file (replace) and must not count as "track ended".
    this.loading = false;
    // Playback entry that started/is playing (start-file / file-loaded events;
    // only start-file carries the id) and the last entry loaded.
    this.mpvEntry = null;
    this.fileLoadedEntry = null;
    this.loadedEntry = null;
    // Outcome of the current load (mpv 'file-loaded' or error) so a file mpv
    // could not open is not reported as "playing".
    this.loadResult = null;
    this.loadWaiter = null;
    // Which entry is allowed to emit 'ended'.
    this.activeEntry = null;
    this.loadGen = 0;
    this.eventsAttached = false;
  }
  _attachEvents() {
    if (this.eventsAttached) return;
    this.eventsAttached = true;
    this.mpv.onEvent = e => {
      if (e.event === 'start-file') {
        if (e.playlist_entry_id != null) this.mpvEntry = e.playlist_entry_id;
        return;
      }
      if (e.event === 'file-loaded') {
        this.fileLoadedEntry = this.mpvEntry;
        if (this.loading) {
          this.loadResult = 'ok';
          if (this.loadWaiter) { const w = this.loadWaiter; this.loadWaiter = null; w(true); }
        }
        return;
      }
      if (e.event === 'end-file' && e.playlist_entry_id != null && e.playlist_entry_id === this.mpvEntry) this.mpvEntry = null;
      // An error/EOF end-file counts as a load failure only if it belongs to
      // the entry being loaded: the previous (replaced) entry's error must not
      // fail the new one.
      const sameEntry = e.playlist_entry_id == null || this.loadedEntry == null || e.playlist_entry_id === this.loadedEntry;
      if (e.event === 'end-file' && this.loading && sameEntry && (e.reason === 'error' || e.reason === 'eof')) {
        this.loadResult = 'error';
        if (this.loadWaiter) { const w = this.loadWaiter; this.loadWaiter = null; w(false); }
        return;
      }
      if (e.event !== 'end-file' || this.loading) return;
      // end-file also fires for the replaced file: only count the current
      // playlist entry.
      if (e.playlist_entry_id != null && this.loadedEntry != null && e.playlist_entry_id !== this.loadedEntry) return;
      if (e.reason === 'stop' || e.reason === 'quit') return;   // stopped by us (stop / replace)
      if (this.activeEntry == null || (e.playlist_entry_id != null && e.playlist_entry_id !== this.activeEntry)) return;
      this.activeEntry = null;
      this.emit('ended', { reason: e.reason || 'eof' });
    };
  }
  async start() {
    this._attachEvents();
    await this.mpv.start();
  }
  async close() {
    this.loadGen++;
    this.cancelPendingLoad();
    this.loading = false;
    this.activeEntry = null;
    await this.mpv.kill();
  }
  cancelPendingLoad() {
    if (this.loadWaiter) { const w = this.loadWaiter; this.loadWaiter = null; w(false); }
  }
  async load(url, position, preload) {
    const gen = ++this.loadGen;
    const current = () => this.loadGen === gen;
    this.cancelPendingLoad();
    this.loading = true;
    this.activeEntry = null;
    this.loadResult = null;
    const usePreload = !!(preload && preload.token != null);
    let swapped = false;
    try {
      if (usePreload) {
        const pe = preload;
        // At end of track mpv moves BY ITSELF to the next playlist entry (the
        // preloaded one): look at which entry is current in mpv. If it is
        // already the new one, no playlist-next: file-loaded may have arrived.
        let cur = null;
        try { const pl = await this.mpv.cmd('get_property', 'playlist'); cur = Array.isArray(pl) ? pl.find(x => x && x.current) : null; } catch (e) {}
        if (!current()) return false;
        if (cur && cur.id === pe.token) {
          swapped = true;
          this.loadedEntry = pe.token;
          if (this.fileLoadedEntry === pe.token) this.loadResult = 'ok';
          log('[player] already on', pe.id);
        } else if (cur && cur.id === this.loadedEntry) {
          try { await this.mpv.cmd('playlist-next', 'weak'); swapped = true; } catch (e) { log('[player] playlist-next error:', e.message); }
          if (!current()) return false;
          this.loadedEntry = pe.token;
          // Removes the old entry left before the current one (playlist [old, new]).
          if (swapped) this.mpv.cmd('playlist-remove', 0).catch(() => {});
        }
      }
      if (!current()) return false;
      if (!swapped) {
        let r = null;
        try { r = await this.mpv.cmd('loadfile', url, 'replace', -1); } catch (e) { log('[player] loadfile slow/error:', e.message); }
        if (!current()) return false;
        this.loadedEntry = r && r.playlist_entry_id != null ? r.playlist_entry_id : null;
      }
      const loaded = await new Promise(resolveWait => {
        if (this.loadResult) return resolveWait(this.loadResult === 'ok');
        const timer = setTimeout(() => {
          if (this.loadWaiter) { this.loadWaiter = null; }
          resolveWait(null);
        }, LOAD_TIMEOUT_MS);
        this.loadWaiter = ok => { clearTimeout(timer); resolveWait(ok); };
      });
      if (!current()) return false;
      if (loaded === false) {
        this.loading = false;
        return false;
      }
      this.loading = false;
      this.activeEntry = this.loadedEntry;
      return true;
    } catch (e) {
      if (current()) { this.loading = false; this.activeEntry = null; }
      return false;
    }
  }
  async setPaused(paused) {
    try { await this.mpv.cmd('set_property', 'pause', !!paused); } catch (e) {}
  }
  async stop() {
    this.loadGen++;
    this.loading = false;
    this.activeEntry = null;
    this.loadedEntry = null;
    this.loadResult = null;
    this.cancelPendingLoad();
    try { await this.mpv.cmd('stop'); } catch (e) {}
  }
  async seek(position) {
    try { await this.mpv.cmd('seek', Math.max(0, Number(position) || 0), 'absolute'); } catch (e) {}
  }
  async getPosition() {
    try {
      const p = await this.mpv.cmd('get_property', 'time-pos');
      return p == null ? null : Number(p);
    } catch (e) { return null; }
  }
  async getDuration() {
    try {
      const d = Number(await this.mpv.cmd('get_property', 'duration'));
      return Number.isFinite(d) && d > 0 ? d : null;
    } catch (e) { return null; }
  }
  async setVolume(v) {
    const muted = !!(v && v.muted);
    const level = Math.max(0, Math.min(100, Math.round(Number(v && v.level) || 0)));
    try {
      await this.mpv.cmd('set_property', 'mute', muted);
      await this.mpv.cmd('set_property', 'volume', muted ? 0 : level);
    } catch (e) {}
  }
  async preload(url) {
    const r = await this.mpv.cmd('loadfile', url, 'append', -1);
    return r && r.playlist_entry_id != null ? r.playlist_entry_id : null;
  }
  async removePreload(token) {
    if (token == null || token === this.mpvEntry) return;
    try {
      const pl = await this.mpv.cmd('get_property', 'playlist');
      const i = Array.isArray(pl) ? pl.findIndex(x => x && x.id === token) : -1;
      if (i >= 0) await this.mpv.cmd('playlist-remove', String(i));
    } catch (e) {}
  }
}

module.exports = { MpvBackend };
