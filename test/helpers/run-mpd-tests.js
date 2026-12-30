'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MPDPlayer, MpdBackend, parseVolume, CachedPlaylistRequestHandler, state, writeState } = require(process.env.YMCR_TEST_RECEIVER);
const name = s => ({ [-1]: 'IDLE', 1: 'PLAYING', 2: 'PAUSED', 3: 'LOADING', 4: 'STOPPED' })[s];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function cmdLog() {
  try {
    return fs.readFileSync(process.env.FAKE_MPD_LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch (e) { return []; }
}
(async () => {
  assert.deepEqual(parseVolume('42.6'), 43);
  assert.equal(typeof MpdBackend, 'function');
  const p = new MPDPlayer();
  p.setLogger({ info() {}, warn() {}, error() {}, debug() {} });
  assert.deepEqual(p.volume, { level: 35, muted: false }, 'initial volume from YMCR_VOLUME: ' + JSON.stringify(p.volume));
  const a = { id: 'trackA', client: { key: 'YT' }, context: { index: 0 } };
  const b = { id: 'trackB', client: { key: 'YT' }, context: { index: 1 } };
  const { DefaultPlaylistRequestHandler } = require('yt-cast-receiver');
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
  await sleep(80);
  assert.deepEqual(await p.doGetVolume(), { level: 35, muted: false }, 'initial volume reported to the phone');
  {
    const cmds = cmdLog();
    assert.ok(cmds.some(c => c[0] === 'setvol' && Number(c[1]) === 35), 'MPD starts at configured volume: ' + JSON.stringify(cmds.slice(0, 30)));
    assert.ok(cmds.some(c => c[0] === 'repeat' && String(c[1]) === '0'), 'MPD playback options disabled while active');
  }
  await p.play(a, 0);
  await sleep(250);
  assert.equal(inner.calls, 1, 'queue prefetch for the next track at the start of the track');
  {
    const cmds = cmdLog();
    const addids = cmds.filter(c => c[0] === 'addid');
    assert.ok(addids.length >= 2, 'next track appended ahead of time: ' + JSON.stringify(cmds.slice(-20)));
    for (const c of addids) assert.match(String(c[1]), /^https?:\/\//, 'valid URL added: ' + JSON.stringify(c));
    assert.ok(cmds.some(c => c[0] === 'playid'), 'first track started with playid');
  }
  // Let the fake MPD reach the end of trackA (2 s simulated at 25x); MPD
  // advances to the queued preloaded entry directly.
  await sleep(500);
  assert.equal(callsWhenBPlaying, 1, 'at end of track the queue request comes from the cache');
  assert.ok(queueHandler.saved >= 1, 'cache used for the next track');
  {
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
    assert.equal(playB.pos, 0, 'the next track starts at 0');
  }
  // Pause/resume and seek.
  await p.pause();
  assert.ok(seq.some(x => x.s === 'PAUSED'), 'user pause emits PAUSED');
  await p.seek(0.5);
  {
    const pos = await p.getPosition();
    assert.ok(pos >= 0.4 && pos <= 1.2, 'seek moved position (paused): ' + pos);
  }
  await p.resume();
  assert.equal(seq[seq.length - 1].s, 'PLAYING', 'resume emits PLAYING');
  // User stop still emits STOPPED at 0 after the soft-stop grace time.
  await p.stop();
  await sleep(250);
  const lastStop = [...seq].reverse().find(x => x.s === 'STOPPED');
  assert.ok(lastStop, 'user stop emits STOPPED');
  assert.equal(lastStop.pos, 0, 'user stop reports position 0');
  {
    const cmds = cmdLog();
    assert.ok(cmds.some(c => c[0] === 'stop'), 'MPD stop sent after grace time');
    assert.ok(cmds.some(c => c[0] === 'clear'), 'MPD queue cleared on stop');
  }
  // Manual next (stop() then play()): no STOPPED, new track replaces old.
  {
    const a1 = { id: 'trackA', client: { key: 'YT' }, context: { playlistId: 'PL', index: 0 } };
    const b1 = { id: 'trackB', client: { key: 'YT' }, context: { playlistId: 'PL', index: 1 } };
    p.queue.next = async () => null;
    p.queue.setAsCurrent(a1);
    seq.length = 0;
    await p.play(a1, 0);
    await sleep(40);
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
    assert.ok(swapMs < 300, 'manual next is quick: ' + swapMs + ' ms');
    // A real stop (no play afterwards) sends STOPPED after the grace time.
    seq.length = 0;
    await p.stop();
    await sleep(250);
    assert.ok(seq.some(x => x.s === 'STOPPED'), 'real stop: STOPPED after the grace time: ' + JSON.stringify(seq));
  }
  // No next track: end of queue stops (STOPPED, not PAUSED).
  p.queue.next = async () => null;
  seq.length = 0;
  await p.play(a, 0);
  await sleep(800);
  assert.equal(seq.filter(x => x.s === 'PAUSED').length, 0, 'no PAUSED without a next track: ' + JSON.stringify(seq));
  assert.ok(seq.some(x => x.s === 'STOPPED'), 'without a next track it stops (STOPPED): ' + JSON.stringify(seq));
  // Phone volume: updates, saved to volume.json, MPD setvol 0 when muted.
  {
    await p.setVolume({ level: 42, muted: false }, 'aid');
    assert.deepEqual(await p.doGetVolume(), { level: 42, muted: false });
    assert.ok(cmdLog().some(c => c[0] === 'setvol' && Number(c[1]) === 42), 'MPD setvol 42');
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.YMCR_DATA_DIR, 'volume.json'), 'utf8'));
    assert.deepEqual(saved, { level: 42, muted: false, default: 35 });
    await p.setVolume({ level: 42, muted: true }, 'aid');
    assert.deepEqual(await p.doGetVolume(), { level: 42, muted: true });
    assert.ok(cmdLog().some(c => c[0] === 'setvol' && Number(c[1]) === 0), 'MPD setvol 0 when muted');
  }
  // Graceful close: stops/clears, restores playback options, does not kill MPD.
  await p.close();
  assert.equal(fs.existsSync(process.env.YMCR_MPD_SOCKET), true, 'MPD daemon socket still exists after receiver close');
  {
    // The fake MPD is still serving commands: a new client can connect.
    const net = require('node:net');
    await new Promise((resolve, reject) => {
      const s = net.createConnection(process.env.YMCR_MPD_SOCKET);
      let buf = '';
      s.once('error', reject);
      s.on('connect', () => s.write('status\n'));
      s.on('data', d => { buf += d; if (buf.includes('OK\n')) { s.end(); resolve(); } });
    });
  }
  // State file still works with the configured state file.
  {
    state.status = 'running'; state.code = '123 456 789 012'; state.senders = ['Pixel']; state.track = null; state.error = null;
    writeState();
    const a = JSON.parse(fs.readFileSync(process.env.YMCR_STATE_FILE, 'utf8'));
    assert.equal(a.code, '123 456 789 012');
    assert.equal(a.status, 'running');
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
