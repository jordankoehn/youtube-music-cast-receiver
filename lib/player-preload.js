'use strict';
const { Player } = require('./yt-cast.js');
const { resolveStream } = require('./stream-resolver.js');
const { log } = require('./log.js');

/* ---------- preload/prefetch layer on top of the yt-cast-receiver Player ---------- */
class PreloadPlayer extends Player {
  constructor(backend) {
    super();
    this.backend = backend || null;
    // Next track appended to the backend's queue so it can be downloaded /
    // buffered ahead of time. `token` is the backend's opaque entry id
    // (mpv playlist entry id or MPD song id).
    this.preloaded = null;
    // queue handler with the cache (main() sets it): used by prefetchNext().
    this.queueHandler = null;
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
  // Removes from the backend queue the preloaded entry that is no longer
  // wanted (unless it is the one playing) and then preloads the right track.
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
  removePreload(p) {
    if (!p || p.token == null || !this.backend || typeof this.backend.removePreload !== 'function') return;
    Promise.resolve(this.backend.removePreload(p.token)).catch(() => {});
  }
  // Appends the next track to the backend's queue so it can be buffered in
  // the background while the current track plays.
  preloadTrack(video) {
    if (!this.backend || typeof this.backend.preload !== 'function') return;
    const wantId = video.id;
    resolveStream(video).then(url => {
      // If another track is loading or the queue changed, skip: loadUrl()
      // calls prefetchNext() when done.
      if (!url || this.loading || this.preloaded) return;
      const nextNow = this.nextToPreload();
      if (!nextNow || nextNow.id !== wantId) return;
      return Promise.resolve(this.backend.preload(url)).then(token => {
        const nextAfter = this.nextToPreload();
        if (!nextAfter || nextAfter.id !== wantId || this.loading || token == null) {
          // The queue changed while appending (or preload not supported):
          // remove it at once.
          if (token != null) {
            Promise.resolve(this.backend.removePreload(token)).catch(() => {});
          }
          return;
        }
        this.preloaded = { id: wantId, url, token };
        log('[player] preload', wantId);
      });
    }).catch(() => {});
  }
}

module.exports = { PreloadPlayer };
