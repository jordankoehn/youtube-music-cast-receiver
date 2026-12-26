'use strict';
const { PlaylistRequestHandler } = require('./yt-cast.js');
const { log } = require('./log.js');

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

module.exports = { CachedPlaylistRequestHandler, QUEUE_CACHE_TTL };
