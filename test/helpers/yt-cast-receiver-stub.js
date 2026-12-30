
const { EventEmitter } = require('events');
const PLAYER_STATUSES = { IDLE: -1, PLAYING: 1, PAUSED: 2, LOADING: 3, STOPPED: 4 };
class Playlist {
  constructor() { this.current = null; this.nextVideo = null; this.handler = null; this.isUpdating = false; }
  setRequestHandler(h) { this.handler = h; }
  setAsCurrent(v) { this.current = v; }
  async next() {
    if (!this.nextVideo) return null;
    this.current = this.nextVideo;
    if (this.handler) { try { await this.handler.getPreviousNextVideosAbortable(this.current, this, new AbortController().signal); } catch (e) {} }
    return this.current;
  }
  getState() { return { current: this.current, next: this.nextVideo, autoplay: null }; }
}
class Player extends EventEmitter {
  constructor() { super(); this.status = PLAYER_STATUSES.IDLE; this.queue = new Playlist(); this.prev = null; this.logger = { info() {}, warn() {}, error() {}, debug() {} }; }
  setLogger(l) { this.logger = l; }
  async getState() { return { status: this.status, queue: this.queue.getState(), position: await this.doGetPosition(), duration: await this.doGetDuration(), volume: await this.doGetVolume(), cpn: 'test' }; }
  async setStatus(s) { if (s) this.status = s; const current = this.prev = await this.getState(); this.emit('state', { current, previous: this.prev && undefined }); }
  async play(video, position) {
    if (this.status === PLAYER_STATUSES.PLAYING) await this.stop();
    this.queue.setAsCurrent(video);
    await this.setStatus(PLAYER_STATUSES.LOADING);
    const ok = await this.doPlay(video, position || 0);
    await this.setStatus(ok ? PLAYER_STATUSES.PLAYING : PLAYER_STATUSES.STOPPED);
    return ok;
  }
  async pause() { if (this.status !== PLAYER_STATUSES.PLAYING) return false; const ok = await this.doPause(); if (ok) await this.setStatus(PLAYER_STATUSES.PAUSED); return ok; }
  async resume() { if (this.status !== PLAYER_STATUSES.PAUSED) return false; const ok = await this.doResume(); if (ok) await this.setStatus(PLAYER_STATUSES.PLAYING); return ok; }
  async seek(position) { if (this.status !== PLAYER_STATUSES.PLAYING && this.status !== PLAYER_STATUSES.PAUSED) return false; const ok = await this.doSeek(position); if (ok) await this.notifyExternalStateChange(); return ok; }
  async getPosition() { return this.doGetPosition(); }
  async setVolume(volume, AID) {
    const v = { ...volume };
    const previous = await this.getState();
    const ok = await this.doSetVolume(v);
    if (ok) { const current = await this.getState(); this.emit('state', { current, previous, AID }); }
    return ok;
  }
  async stop() { if (this.status === PLAYER_STATUSES.STOPPED || this.status === PLAYER_STATUSES.IDLE) return true; const ok = await this.doStop(); if (ok) await this.setStatus(PLAYER_STATUSES.STOPPED); return ok; }
  async next() { const v = await this.queue.next(); if (!v) { await this.stop(); return false; } return this.play(v); }
  async notifyExternalStateChange(s) { return this.setStatus(s); }
}
class DataStore { async set() {} async get() { return null; } async clear() {} }
class PlaylistRequestHandler {
  setLogger(l) { this._logger = l; }
  reset() {}
  get logger() { return this._logger || { debug() {}, warn() {}, info() {}, error() {} }; }
  async getPreviousNextVideosAbortable(target, playlist, abortSignal) {
    const check = () => { if (abortSignal && abortSignal.aborted) { const e = Error('aborted'); e.name = 'AbortError'; throw e; } };
    check(); const r = await this.getPreviousNextVideos(target, playlist); check(); return r;
  }
}
class DefaultPlaylistRequestHandler extends PlaylistRequestHandler {
  constructor(opts) { super(); this.opts = opts; this.calls = 0; }
  async getPreviousNextVideos(target) { this.calls++; await new Promise(r => setTimeout(r, 150)); return { previous: null, next: { id: target.id + '-next', client: target.client, context: target.context } }; }
}
class YouTubeCastReceiver { constructor() {} async start() {} async stop() {} getConnectedSenders() { return []; } getPairingCodeRequestService() { const e = new EventEmitter(); e.start = () => {}; e.stop = () => {}; return e; } on() {} }
const Constants = { PLAYER_STATUSES, AUTOPLAY_MODES: { ENABLED: 'ENABLED', DISABLED: 'DISABLED' }, RESET_PLAYER_ON_DISCONNECT_POLICIES: { ALL_EXPLICITLY_DISCONNECTED: 'ALL_EXPLICITLY_DISCONNECTED' } };
module.exports = { default: YouTubeCastReceiver, Player, Constants, DataStore, PLAYER_STATUSES, PlaylistRequestHandler, DefaultPlaylistRequestHandler };
