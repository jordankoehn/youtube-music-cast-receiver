
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MPVPlayer, parseVolume, parseCookieText, state, writeState } = require(process.env.YMCR_TEST_RECEIVER);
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
    const nc = '# Netscape HTTP Cookie File\n'
      + '.google.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\tgoogle-val\n'
      + '.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\tyt-val\n'
      + '.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\tsid-val\n'
      + '.youtube.com\tTRUE\t/\tTRUE\t1\tOLD\told-val\n'
      + '.example.com\tTRUE\t/\tTRUE\t2147483647\tOTHER\tx\n';
    const header = parseCookieText(nc);
    assert.match(header, /^SAPISID=yt-val; SID=sid-val$/, 'cookie Netscape -> header: ' + header);
    assert.equal(parseCookieText('latest_version=1\tTEST'), null, 'cookies.txt without valid cookies');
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
  const { CachedPlaylistRequestHandler } = require(process.env.YMCR_TEST_RECEIVER);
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
  {
    const args = JSON.parse(fs.readFileSync(process.env.FAKE_MPV_ARGS, 'utf8'));
    assert.ok(args.includes('--prefetch-playlist=yes'), 'mpv prefetches the queued next track: ' + JSON.stringify(args));
    assert.ok(args.includes('--gapless-audio=weak'), 'mpv gapless audio enabled: ' + JSON.stringify(args));
  }
  assert.deepEqual(await p.doGetVolume(), { level: 35, muted: false }, 'initial volume reported to the phone: ' + JSON.stringify(await p.doGetVolume()));
  await new Promise(r => setTimeout(r, 50));
  {
    const startCmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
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
    const cmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const appends = cmds.filter(c => c[0] === 'loadfile' && c[2] === 'append');
    assert.ok(appends.length >= 1, 'next track appended ahead of time (append): ' + JSON.stringify(cmds));
    // The URL must be a string: an in-flight resolution returned the
    // {url, ok} object and mpv replied "invalid parameter".
    for (const c of appends) assert.match(String(c[1]), /^https?:\/\//, 'append with valid URL: ' + JSON.stringify(c));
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
    const { CachedPlaylistRequestHandler } = require(process.env.YMCR_TEST_RECEIVER);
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
    const volCmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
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
