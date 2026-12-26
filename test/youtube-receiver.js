// RoomCurve - YouTube receiver: at natural end of track the phone/Chromecast must not
// see a PAUSED state (it reads as a user pause), it must see the track end (STOPPED)
// at the real end position, and the next track then starts from 0.
// Runs the real MPVPlayer with a stub yt-cast-receiver (same Player state machine)
// and a fake mpv (JSON IPC over a temp socket). No network, no real mpv.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomcurve-ytrec-'));

// Stub yt-cast-receiver: Player.play/pause/stop/next/getState follow the real
// library (dist/lib/Player.js) closely enough to see the emitted states.
const pkg = path.join(dir, 'node_modules', 'yt-cast-receiver');
fs.mkdirSync(pkg, { recursive: true });
fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'yt-cast-receiver', main: 'index.js' }));
fs.writeFileSync(path.join(pkg, 'index.js'), `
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
`);

// Fake mpv: speaks just enough JSON IPC for the receiver.
const mpvScript = path.join(dir, 'fake-mpv.js');
fs.writeFileSync(mpvScript, `
const net = require('net'), fs = require('fs');
const sockPath = process.argv.find(a => a.startsWith('--input-ipc-server=')).split('=')[1];
try { fs.unlinkSync(sockPath); } catch (e) {}
const srv = net.createServer(sock => {
  let buf = '', entry = 0, duration = 0, paused = true, pos = 0, timer = null;
  // Playlist as mpv sees it: [{ entryId, url }], current = index of the playing entry.
  const playlist = []; let current = -1;
  const send = o => sock.write(JSON.stringify(o) + '\\n');
  const playEntry = (i) => {
    current = i; duration = 2; pos = 0; paused = true; clearInterval(timer); timer = null;
    const thisEntry = playlist[i].entryId;
    send({ event: 'start-file', playlist_entry_id: thisEntry });
    setTimeout(() => send({ event: 'file-loaded' }), 5);
    return thisEntry;
  };
  sock.on('data', d => {
    buf += d; let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1); let m;
      try { m = JSON.parse(line); } catch (e) { continue; }
      const [cmd, ...a] = m.command; const rid = m.request_id;
      if (process.env.FAKE_MPV_LOG) { try { fs.appendFileSync(process.env.FAKE_MPV_LOG, JSON.stringify(m.command) + '\\n'); } catch (e) {} }
      if (cmd === 'loadfile') {
        entry++;
        const url = a[0], mode = a[1] || 'replace';
        if (mode === 'append' || mode === 'append-play') {
          playlist.push({ entryId: entry, url });
          send({ request_id: rid, error: 'success', data: { playlist_entry_id: entry } });
        } else {
          playlist.length = 0; playlist.push({ entryId: entry, url });
          const thisEntry = playEntry(0);
          send({ request_id: rid, error: 'success', data: { playlist_entry_id: thisEntry } });
        }
      } else if (cmd === 'playlist-next') {
        if (current < 0 || current + 1 >= playlist.length) { send({ request_id: rid, error: 'no such entry' }); continue; }
        clearInterval(timer); timer = null;
        send({ event: 'end-file', reason: 'stop', playlist_entry_id: playlist[current].entryId });
        playEntry(current + 1);
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'playlist-remove') {
        const idx = Number(a[0]);
        if (idx >= 0 && idx < playlist.length) { playlist.splice(idx, 1); if (idx < current) current--; }
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'set_property') {
        if (a[0] === 'pause') {
          paused = !!a[1];
          if (!paused && !timer) timer = setInterval(() => { pos += 0.25; if (pos >= duration) { clearInterval(timer); timer = null; pos = duration; send({ event: 'end-file', reason: 'eof', playlist_entry_id: current >= 0 ? playlist[current].entryId : entry }); } }, 50);
        }
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'get_property') {
        let data = null;
        if (a[0] === 'duration') data = duration;
        else if (a[0] === 'time-pos') data = paused && pos === 0 ? null : pos;
        else if (a[0] === 'playlist') data = playlist.map((e, i) => ({ id: e.entryId, current: i === current, playing: i === current }));
        send({ request_id: rid, error: 'success', data });
      } else if (cmd === 'stop') {
        clearInterval(timer); timer = null; paused = true; pos = 0; playlist.length = 0; current = -1;
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'seek') { pos = Number(a[0]) || 0; send({ request_id: rid, error: 'success', data: null }); }
      else send({ request_id: rid, error: 'success', data: null });
    }
  });
});
srv.listen(sockPath);
`);
const fakeMpv = path.join(dir, 'mpv');
fs.writeFileSync(fakeMpv, `#!/bin/sh\nexec "${process.execPath}" "${mpvScript}" "$@"\n`, { mode: 0o755 });
// Fake yt-dlp: prints a URL for any video id.
const fakeYtDlp = path.join(dir, 'yt-dlp');
fs.writeFileSync(fakeYtDlp, `#!/bin/sh\nif [ -n "$FAKE_YTDLP_FAIL" ]; then exit 1; fi\necho "http://127.0.0.1/fake.mp3"\n`, { mode: 0o755 });

// Run the checks in a child process so NODE_PATH, env and the fake mpv are set before loading.
const child = spawn(process.execPath, ['-e', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MPVPlayer, parseVolume, parseCookieText, state, writeState } = require(${JSON.stringify(path.join(root, 'lib', 'receiver.js'))});
const name = s => ({ [-1]: 'IDLE', 1: 'PLAYING', 2: 'PAUSED', 3: 'LOADING', 4: 'STOPPED' })[s];
(async () => {
  // Configured initial volume (YMCR_VOLUME=35 in this test) and parsing.
  assert.equal(parseVolume(undefined), 100);
  assert.equal(parseVolume(''), 100);
  assert.equal(parseVolume('garbage'), 100);
  assert.equal(parseVolume('-4'), 0);
  assert.equal(parseVolume('150'), 100);
  assert.equal(parseVolume('42.6'), 43);
  // Cookie: Netscape cookies.txt -> Cookie header; only non-expired
  // youtube.com and google.com rows, youtube.com first, no duplicates; a raw
  // Cookie: ... line stays as-is.
  {
    const nc = '# Netscape HTTP Cookie File\\n'
      + '.google.com\\tTRUE\\t/\\tTRUE\\t2147483647\\tSAPISID\\tgoogle-val\\n'
      + '.youtube.com\\tTRUE\\t/\\tTRUE\\t2147483647\\tSAPISID\\tyt-val\\n'
      + '.youtube.com\\tTRUE\\t/\\tTRUE\\t2147483647\\tSID\\tsid-val\\n'
      + '.youtube.com\\tTRUE\\t/\\tTRUE\\t1\\tOLD\\told-val\\n'
      + '.example.com\\tTRUE\\t/\\tTRUE\\t2147483647\\tOTHER\\tx\\n';
    const header = parseCookieText(nc);
    assert.match(header, /^SAPISID=yt-val; SID=sid-val$/, 'cookie Netscape -> header: ' + header);
    assert.equal(parseCookieText('latest_version=1\\tTEST'), null, 'cookies.txt without valid cookies');
    assert.equal(parseCookieText('SAPISID=raw; __Secure-3PSID=raw2'), 'SAPISID=raw; __Secure-3PSID=raw2', 'valid raw Cookie line');
    assert.equal(parseCookieText('Cookie: SAPISID=raw'), 'SAPISID=raw', 'Cookie: prefix removed');
    assert.equal(parseCookieText('Cookie SAPISID=raw; SID=raw2'), 'SAPISID=raw; SID=raw2', 'Cookie prefix without colon removed');
    assert.equal(parseCookieText('SAPISID=raw; SID=abc…def'), null, 'non-ASCII cookie rejected');
    assert.equal(parseCookieText('not a cookie'), null);
  }
  const p = new MPVPlayer();
  p.setLogger({ info() {}, warn() {}, error() {}, debug() {} });
  assert.deepEqual(p.volume, { level: 35, muted: false }, 'initial volume from YMCR_VOLUME: ' + JSON.stringify(p.volume));
  const a = { id: 'trackA', client: { key: 'YT' }, context: { index: 0 } };
  const b = { id: 'trackB', client: { key: 'YT' }, context: { index: 1 } };
  const { CachedPlaylistRequestHandler } = require(${JSON.stringify(path.join(root, 'lib', 'receiver.js'))});
  const { DefaultPlaylistRequestHandler } = require('yt-cast-receiver');
  // Cached queue handler with a slow inner handler (150 ms network), like the
  // real /next lookup. Added as a listener too, so we can assert cache hits.
  const inner = new DefaultPlaylistRequestHandler();
  const queueHandler = new CachedPlaylistRequestHandler(inner);
  p.queueHandler = queueHandler;
  p.queue.setRequestHandler(queueHandler);
  p.queue.setAsCurrent(a);
  p.queue.nextVideo = b;
  const seq = [];
  let callsWhenBPlaying = null;
  p.on('state', ({ current }) => {
    const id = current.queue.current && current.queue.current.id;
    seq.push({ s: name(current.status), pos: +current.position.toFixed(2), dur: +current.duration.toFixed(2), id });
    if (id === 'trackB' && current.status === 1 && callsWhenBPlaying == null) callsWhenBPlaying = inner.calls;
  });
  await p.start();
  assert.deepEqual(await p.doGetVolume(), { level: 35, muted: false }, 'initial volume reported to the phone: ' + JSON.stringify(await p.doGetVolume()));
  await new Promise(r => setTimeout(r, 50));
  {
    const startCmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\\n').map(l => JSON.parse(l));
    assert.ok(startCmds.some(c => c[0] === 'set_property' && c[1] === 'volume' && Number(c[2]) === 35), 'mpv starts at configured volume: ' + JSON.stringify(startCmds));
    assert.ok(startCmds.some(c => c[0] === 'set_property' && c[1] === 'mute' && c[2] === false), 'mpv starts unmuted: ' + JSON.stringify(startCmds));
  }
  await p.play(a, 0);
  // The prefetch for trackB is started when trackA begins; let it finish
  // (like a track that plays for a while before ending).
  await new Promise(r => setTimeout(r, 250));
  assert.equal(inner.calls, 1, 'queue prefetch for the next track at the start of the track');
  // Let the fake mpv reach eof of trackA; trackB then starts playing.
  await new Promise(r => setTimeout(r, 450));
  assert.equal(callsWhenBPlaying, 1, 'at end of track the queue request comes from the cache (not the network)');
  assert.ok(queueHandler.saved >= 1, 'cache used for the next track');
  // At end of track the next track was preloaded (append) and the switch is
  // playlist-next, with no second loadfile replace. (The fake mpv does not
  // auto-advance to the next entry like real mpv does: there the branch is
  // "already moved".)
  {
    const cmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\\n').map(l => JSON.parse(l));
    const appends = cmds.filter(c => c[0] === 'loadfile' && c[2] === 'append');
    assert.ok(appends.length >= 1, 'next track appended ahead of time (append): ' + JSON.stringify(cmds));
    // The URL must be a string: an in-flight resolution returned the
    // {url, ok} object and mpv replied "invalid parameter".
    for (const c of appends) assert.match(String(c[1]), /^https?:\\/\\//, 'append with valid URL: ' + JSON.stringify(c));
    assert.ok(cmds.some(c => c[0] === 'playlist-next'), 'playlist-next at end of track (preloaded): ' + JSON.stringify(cmds));
  }
  // At end of track with a next track: no PAUSED and no STOPPED. The transition
  // goes through LOADING (buffering) at the real end position, so the phone
  // does not show "paused" and the timeline does not run past the end.
  const idxPlayA = seq.findIndex(x => x.s === 'PLAYING' && x.id === 'trackA');
  const idxB = seq.findIndex(x => x.id === 'trackB');
  const between = seq.slice(idxPlayA + 1, idxB);
  assert.equal(seq.filter(x => x.s === 'PAUSED').length, 0, 'no PAUSED at end of track: ' + JSON.stringify(seq));
  assert.equal(seq.filter(x => x.s === 'STOPPED').length, 0, 'no STOPPED at end of track with a next track: ' + JSON.stringify(seq));
  const endLoading = between.find(x => x.s === 'LOADING');
  assert.ok(endLoading, 'LOADING at end of track: ' + JSON.stringify(seq));
  assert.equal(endLoading.pos, endLoading.dur, 'end-of-track LOADING reports the real end: ' + JSON.stringify(endLoading));
  assert.equal(endLoading.dur, 2);
  assert.equal(endLoading.id, 'trackA');
  const playB = seq.find(x => x.s === 'PLAYING' && x.id === 'trackB');
  assert.ok(playB, 'the next track starts on its own: ' + JSON.stringify(seq));
  assert.equal(playB.pos, 0, 'the next track starts at 0: ' + JSON.stringify(playB));
  // User pause still emits PAUSED (unchanged behaviour).
  await p.play(a, 0);
  await new Promise(r => setTimeout(r, 80));
  await p.pause();
  assert.ok(seq.some(x => x.s === 'PAUSED'), 'user pause still emits PAUSED');
  // User stop still emits STOPPED at 0 (after the soft-stop grace time, so a
  // track-change play() arriving right after stop() can cancel it).
  await p.stop();
  await new Promise(r => setTimeout(r, 250));
  const lastStop = [...seq].reverse().find(x => x.s === 'STOPPED');
  assert.ok(lastStop, 'user stop emits STOPPED');
  assert.equal(lastStop.pos, 0, 'user stop reports position 0');
  // Manual next (the phone's Next button -> setPlaylist -> stop() then
  // play(next) in the same queue): the stop is soft, cancelled by the
  // immediate play(), so the phone sees no STOPPED and the old file is
  // replaced by loadfile without silence.
  {
    const a1 = { id: 'trackA', client: { key: 'YT' }, context: { playlistId: 'PL', index: 0 } };
    const b1 = { id: 'trackB', client: { key: 'YT' }, context: { playlistId: 'PL', index: 1 } };
    p.queue.next = async () => null;
    p.queue.setAsCurrent(a1);
    seq.length = 0;
    await p.play(a1, 0);
    await new Promise(r => setTimeout(r, 40));
    // stop() + play() like YouTubeApp setPlaylist (same playlist, other index)
    p.queue.setAsCurrent(b1);
    await p.stop();
    const t0 = Date.now();
    await p.play(b1, 0);
    const swapMs = Date.now() - t0;
    const idxA1 = seq.findIndex(x => x.s === 'PLAYING' && x.id === 'trackA');
    const idxB1 = seq.findIndex(x => x.s === 'PLAYING' && x.id === 'trackB');
    const between = seq.slice(idxA1 + 1, idxB1);
    assert.equal(between.filter(x => x.s === 'STOPPED').length, 0, 'no STOPPED on manual next: ' + JSON.stringify(between));
    assert.ok(between.some(x => x.s === 'LOADING' && x.id === 'trackB'), 'LOADING of the new track: ' + JSON.stringify(between));
    assert.equal(seq[idxB1].pos, 0, 'the new track starts at 0');
    assert.ok(swapMs < 100, 'manual next with no waits (only fake mpv loadfile): ' + swapMs + ' ms');
    // A real stop (no play afterwards) still sends STOPPED after the grace time.
    seq.length = 0;
    await p.stop();
    await new Promise(r => setTimeout(r, 250));
    assert.ok(seq.some(x => x.s === 'STOPPED'), 'real stop: STOPPED after the grace time: ' + JSON.stringify(seq));
  }
  // No next track (autoplay off, end of queue): it stops (STOPPED, not PAUSED).
  p.queue.next = async () => null;
  seq.length = 0;
  await p.play(a, 0);
  await new Promise(r => setTimeout(r, 800));
  assert.equal(seq.filter(x => x.s === 'PAUSED').length, 0, 'no PAUSED without a next track: ' + JSON.stringify(seq));
  assert.ok(seq.some(x => x.s === 'STOPPED'), 'without a next track it stops (STOPPED): ' + JSON.stringify(seq));
  // Queue cache: prefetch then the real request is served from the cache, one
  // network call only (the wait between tracks no longer waits on the network).
  {
    const { CachedPlaylistRequestHandler } = require(${JSON.stringify(path.join(root, 'lib', 'receiver.js'))});
    const { DefaultPlaylistRequestHandler } = require('yt-cast-receiver');
    const inner = new DefaultPlaylistRequestHandler();
    const h = new CachedPlaylistRequestHandler(inner);
    const target = { id: 'C', client: { key: 'YTMUSIC' }, context: { playlistId: 'L', index: 3 } };
    h.prefetch(target, {});
    await new Promise(r => setTimeout(r, 220));   // the prefetch completes while the track plays
    const t0 = Date.now();
    const r = await h.getPreviousNextVideosAbortable(target, {}, new AbortController().signal);
    assert.equal(r.next.id, 'C-next');
    assert.equal(inner.calls, 1, 'cache avoids a second network call');
    assert.ok(Date.now() - t0 < 50, 'cached request is immediate (does not wait for the 150 ms network): ' + (Date.now() - t0) + ' ms');
    // The next request for the same track goes back to the network (once only).
    const r2 = await h.getPreviousNextVideosAbortable(target, {}, new AbortController().signal);
    assert.equal(r2.next.id, 'C-next');
    assert.equal(inner.calls, 2);
    // reset() clears the cache: the request goes back to the network.
    h.prefetch(target, {});
    await new Promise(r => setTimeout(r, 220));
    const before = inner.calls;
    h.reset();
    await h.getPreviousNextVideosAbortable(target, {}, new AbortController().signal);
    assert.equal(inner.calls, before + 1);
  }
  // Phone volume: updates, is saved to volume.json and restored on restart; if
  // the Ansible default (YMCR_VOLUME) changed, the new default is used. The
  // sender gets OnVolumeChanged with the new level.
  {
    const volEvents = [];
    p.on('state', ({ current, previous }) => { if (current && current.volume) volEvents.push({ cur: current.volume, prev: previous && previous.volume }); });
    await p.setVolume({ level: 42, muted: false }, 'aid');
    assert.deepEqual(await p.doGetVolume(), { level: 42, muted: false }, 'volume applied: ' + JSON.stringify(await p.doGetVolume()));
    assert.ok(volEvents.some(e => e.cur.level === 42 && e.prev && e.prev.level === 35), 'setVolume notifies the sender of the new volume: ' + JSON.stringify(volEvents));
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.YMCR_DATA_DIR, 'volume.json'), 'utf8'));
    assert.deepEqual(saved, { level: 42, muted: false, default: 35 }, 'volume saved with the current default: ' + JSON.stringify(saved));
    await p.setVolume({ level: 42, muted: true }, 'aid');
    assert.deepEqual(await p.doGetVolume(), { level: 42, muted: true });
    const volCmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\\n').map(l => JSON.parse(l));
    assert.ok(volCmds.some(c => c[0] === 'set_property' && c[1] === 'mute' && c[2] === true), 'mpv muted: ' + JSON.stringify(volCmds.slice(-4)));
    assert.ok(volCmds.some(c => c[0] === 'set_property' && c[1] === 'volume' && Number(c[2]) === 0), 'mpv at volume 0 when muted: ' + JSON.stringify(volCmds.slice(-4)));
    // Simulate a receiver restart: same volume.json, same default 35.
    await p.mpv.kill();
    const p2 = new MPVPlayer();
    assert.deepEqual(p2.volume, { level: 42, muted: true }, 'volume remembered across restarts: ' + JSON.stringify(p2.volume));
    assert.deepEqual(await p2.doGetVolume(), { level: 42, muted: true });
    // Changed Ansible default (saved with default 80, now YMCR_VOLUME=35): the
    // new default wins, unmuted.
    fs.writeFileSync(path.join(process.env.YMCR_DATA_DIR, 'volume.json'), JSON.stringify({ level: 42, muted: true, default: 80 }));
    const p3 = new MPVPlayer();
    assert.deepEqual(p3.volume, { level: 35, muted: false }, 'default changed: restarts from the new default: ' + JSON.stringify(p3.volume));
  }
  // State file (atomic) with pairing code, senders, track and error.
  {
    const stateFile = path.join(process.env.YMCR_DATA_DIR, 'state.json');
    state.status = 'running'; state.code = '123 456 789 012'; state.senders = ['Pixel']; state.track = { title: 'Song', artist: 'Artist' }; state.error = null;
    writeState();
    let a = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(a.code, '123 456 789 012');
    assert.equal(a.status, 'running');
    assert.deepEqual(a.senders, ['Pixel']);
    assert.deepEqual(a.track, { title: 'Song', artist: 'Artist' });
    assert.equal(a.error, null);
    state.status = 'playing'; writeState();
    a = JSON.parse(fs.readFileSync(stateFile, 'utf8')); assert.equal(a.status, 'playing');
    state.status = 'error'; state.error = 'boom'; writeState();
    a = JSON.parse(fs.readFileSync(stateFile, 'utf8')); assert.equal(a.status, 'error'); assert.equal(a.error, 'boom');
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
`], {
  stdio: 'inherit',
  env: { ...process.env, NODE_PATH: path.join(dir, 'node_modules'), YMCR_DATA_DIR: path.join(dir, 'data'), YMCR_MPV_SOCK: path.join(dir, 'mpv.sock'), YMCR_DIAL_PORT: '0', YMCR_AUDIO_DEVICE: 'null', YMCR_YTDLP: fakeYtDlp, YMCR_YTDLP_WORKER: path.join(dir, 'nonexistent.py'), YMCR_VOLUME: '35', YMCR_VOLUME_PERSIST: '', YMCR_VOLUME_CONTROL: '1', FAKE_MPV_LOG: path.join(dir, 'mpv-cmds.log'), PATH: dir + path.delimiter + process.env.PATH }
});
child.on('exit', code => {
  if (code !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(code == null ? 1 : code);
  }
  // Volume bar disabled: always max, phone setVolume changes nothing and 100%
  // is reported back to the sender.
  const disabled = spawn(process.execPath, ['-e', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MPVPlayer } = require(${JSON.stringify(path.join(root, 'lib', 'receiver.js'))});
(async () => {
  fs.mkdirSync(process.env.YMCR_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.YMCR_DATA_DIR, 'volume.json'), JSON.stringify({ level: 40, muted: true, default: 35 }));
  const p = new MPVPlayer();
  p.setLogger({ info() {}, warn() {}, error() {}, debug() {} });
  assert.deepEqual(p.volume, { level: 100, muted: false }, 'volume bar disabled: starts at 100% unmuted: ' + JSON.stringify(p.volume));
  await p.start();
  const events = [];
  p.on('state', ({ current, previous }) => events.push({ cur: current && current.volume, prev: previous && previous.volume }));
  await p.setVolume({ level: 40, muted: true }, 'aid');
  assert.deepEqual(await p.doGetVolume(), { level: 100, muted: false }, 'phone volume ignored: ' + JSON.stringify(await p.doGetVolume()));
  assert.ok(events.some(e => e.cur && e.cur.level === 100 && e.cur.muted === false && e.prev && (e.prev.level === 40 || e.prev.muted === true)), 'OnVolumeChanged(100) echoed back to the sender: ' + JSON.stringify(events));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(process.env.YMCR_DATA_DIR, 'volume.json'), 'utf8')), { level: 40, muted: true, default: 35 }, 'volume.json untouched with the volume bar disabled');
  const cmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\\n').map(l => JSON.parse(l));
  assert.ok(cmds.some(c => c[0] === 'set_property' && c[1] === 'volume' && Number(c[2]) === 100), 'mpv at volume 100: ' + JSON.stringify(cmds));
  assert.ok(!cmds.some(c => c[0] === 'set_property' && c[1] === 'volume' && Number(c[2]) === 40), 'mpv does not receive volume 40: ' + JSON.stringify(cmds));
  await p.mpv.kill();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
`], {
    stdio: 'inherit',
    env: { ...process.env, NODE_PATH: path.join(dir, 'node_modules'), YMCR_DATA_DIR: path.join(dir, 'data-disabled'), YMCR_MPV_SOCK: path.join(dir, 'mpv-disabled.sock'), YMCR_DIAL_PORT: '0', YMCR_AUDIO_DEVICE: 'null', YMCR_YTDLP: fakeYtDlp, YMCR_YTDLP_WORKER: path.join(dir, 'nonexistent.py'), YMCR_VOLUME: '35', YMCR_VOLUME_PERSIST: '', YMCR_VOLUME_CONTROL: '0', FAKE_MPV_LOG: path.join(dir, 'mpv-cmds-disabled.log'), PATH: dir + path.delimiter + process.env.PATH }
  });
  disabled.on('exit', code2 => {
    if (code2 !== 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      process.exit(code2 == null ? 1 : code2);
    }
    // Persistence off: reconnecting returns to the configured volume (35) and
    // volume.json is neither read nor written.
    const noPersist = spawn(process.execPath, ['-e', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MPVPlayer } = require(${JSON.stringify(path.join(root, 'lib', 'receiver.js'))});
(async () => {
  fs.mkdirSync(process.env.YMCR_DATA_DIR, { recursive: true });
  const vf = path.join(process.env.YMCR_DATA_DIR, 'volume.json');
  fs.writeFileSync(vf, JSON.stringify({ level: 60, muted: true, default: 35 }));
  const p = new MPVPlayer();
  p.setLogger({ info() {}, warn() {}, error() {}, debug() {} });
  assert.deepEqual(p.volume, { level: 35, muted: false }, 'persist=false: starts at configured volume: ' + JSON.stringify(p.volume));
  assert.equal(fs.existsSync(vf), false, 'persist=false: old volume.json removed');
  await p.start();
  await p.setVolume({ level: 42, muted: true }, 'aid');
  assert.deepEqual(await p.doGetVolume(), { level: 42, muted: true }, 'persist=false: session volume applied');
  assert.equal(fs.existsSync(vf), false, 'persist=false: volume is not saved');
  await p.resetVolume();
  assert.deepEqual(await p.doGetVolume(), { level: 35, muted: false }, 'persist=false: reconnect returns to configured volume: ' + JSON.stringify(await p.doGetVolume()));
  const cmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\\n').map(l => JSON.parse(l));
  assert.deepEqual(cmds.slice(-2), [['set_property', 'mute', false], ['set_property', 'volume', 35]], 'mpv returns to configured volume: ' + JSON.stringify(cmds.slice(-4)));
  await p.mpv.kill();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
`], {
      stdio: 'inherit',
      env: { ...process.env, NODE_PATH: path.join(dir, 'node_modules'), YMCR_DATA_DIR: path.join(dir, 'data-nopersist'), YMCR_MPV_SOCK: path.join(dir, 'mpv-nopersist.sock'), YMCR_DIAL_PORT: '0', YMCR_AUDIO_DEVICE: 'null', YMCR_YTDLP: fakeYtDlp, YMCR_YTDLP_WORKER: path.join(dir, 'nonexistent.py'), YMCR_VOLUME: '35', YMCR_VOLUME_PERSIST: '0', YMCR_VOLUME_CONTROL: '1', FAKE_MPV_LOG: path.join(dir, 'mpv-cmds-nopersist.log'), PATH: dir + path.delimiter + process.env.PATH }
    });
    noPersist.on('exit', code3 => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (code3 === 0) console.log('youtube-receiver: PASS');
      process.exit(code3 == null ? 1 : code3);
    });
  });
});
