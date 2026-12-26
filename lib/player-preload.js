'use strict';
const { Player } = require('./yt-cast.js');
const { resolveStream } = require('./stream-resolver.js');
const { log } = require('./log.js');

/* ---------- preload/prefetch layer on top of the yt-cast-receiver Player ---------- */
class PreloadPlayer extends Player {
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
}

module.exports = { PreloadPlayer };
