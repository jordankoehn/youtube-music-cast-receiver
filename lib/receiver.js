'use strict';
/* youtube-music-cast-receiver - headless YouTube / YouTube Music cast receiver
   (yt-cast-receiver + mpv). It advertises itself on the network as a TV (DIAL +
   Lounge), prints/saves the pairing code and plays with mpv on the configured
   audio device (the system default PulseAudio/PipeWire sink by default). No
   Electron, no window. */
const fs = require('fs');
const path = require('path');
const { startWebServer } = require('./web.js');
const {
  DATA_DIR, NAME, DIAL_PORT, LOG_LEVEL, WEB_HOST, WEB_PORT, VOLUME_PERSIST,
  parseVolume, parseCookieText
} = require('./config.js');
const {
  YouTubeCastReceiver, Constants, DefaultPlaylistRequestHandler
} = require('./yt-cast.js');
const { FileDataStore } = require('./datastore.js');
const { state, setStateHook, writeState, formatCode } = require('./state.js');
const { MPVPlayer } = require('./player.js');
const { Mpv } = require('./mpv.js');
const { CachedPlaylistRequestHandler } = require('./queue-handler.js');
const { resolveStream } = require('./stream-resolver.js');
const { log } = require('./log.js');

async function start(opts) {
  opts = opts || {};
  setStateHook(opts.onState);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let web = null;
  try { web = await startWebServer({ state, host: WEB_HOST, port: WEB_PORT, log }); }
  catch (e) { log('[web] page not started:', e.message || e); }
  const player = new MPVPlayer();
  // Queue: the default handler (network to YouTube) wrapped by the cache; the
  // connected senders are used for the request's mdxContext.
  let receiverRef = null;
  const queueInner = new DefaultPlaylistRequestHandler({ getConnectedSendersFn: () => (receiverRef ? receiverRef.getConnectedSenders() : []) });
  const queueHandler = new CachedPlaylistRequestHandler(queueInner);
  player.queueHandler = queueHandler;
  const receiver = new YouTubeCastReceiver(player, {
    dial: { port: DIAL_PORT },
    device: { name: NAME, screenName: NAME },
    app: {
      resetPlayerOnDisconnectPolicy: Constants.RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_EXPLICITLY_DISCONNECTED,
      enableAutoplayOnConnect: true,
      playlistRequestHandler: queueHandler
    },
    dataStore: new FileDataStore(path.join(DATA_DIR, 'datastore.json')),
    logLevel: LOG_LEVEL
  });
  receiverRef = receiver;
  const syncSenders = () => { state.senders = receiver.getConnectedSenders().map(s => s.name || (s.client && s.client.name) || 'device'); writeState(); };
  receiver.on('senderConnect', s => { log('[receiver] sender connected:', s.name, s.client && s.client.name); syncSenders(); });
  receiver.on('senderDisconnect', (s, implicit) => {
    log('[receiver] sender disconnected:', s.name, implicit ? '(implicit)' : '');
    syncSenders();
    // With volume persistence off, reset to the configured volume at the end
    // of the session for the next connection.
    if (!VOLUME_PERSIST && receiver.getConnectedSenders().length === 0) player.resetVolume().catch(() => {});
  });
  receiver.on('error', e => { log('[receiver] error:', e.message || e); state.error = e.message || String(e); writeState(); });
  receiver.on('terminate', e => { log('[receiver] terminated:', e.message || e); state.status = 'error'; state.error = e.message || String(e); writeState(); process.exit(1); });
  player.on('state', ({ current }) => {
    const q = current && current.queue && current.queue.current;
    state.status = current.status === Constants.PLAYER_STATUSES.PLAYING ? 'playing' : current.status === Constants.PLAYER_STATUSES.PAUSED ? 'paused' : current.status === Constants.PLAYER_STATUSES.LOADING ? 'loading' : 'idle';
    state.track = q ? { id: q.id, title: q.title || null, artist: q.artist || null } : state.track;
    if (!q && state.status === 'idle') state.track = null;
    state.pos = current && Number.isFinite(Number(current.position)) ? Math.round(Number(current.position) * 10) / 10 : null;
    state.dur = current && Number.isFinite(Number(current.duration)) ? Math.round(Number(current.duration) * 10) / 10 : null;
    writeState();
  });

  await player.start();
  resolveStream.warmup && resolveStream.warmup().catch(() => {});
  await receiver.start();
  state.status = 'running'; state.error = null; writeState();
  log('[receiver] started, DIAL port', DIAL_PORT, 'name', NAME);

  const svc = receiver.getPairingCodeRequestService();
  svc.on('request', () => log('[receiver] requesting pairing code'));
  svc.on('response', code => { state.code = formatCode(code); state.error = null; writeState(); log('\n=== PAIRING CODE === ' + state.code); });
  svc.on('error', e => { log('[receiver] code error:', e.message || e); state.error = 'pairing: ' + (e.message || e); writeState(); });
  svc.start();

  const shutdown = async () => {
    try { svc.stop(); await receiver.stop(); } catch (e) {}
    try { resolveStream.kill && resolveStream.kill(); } catch (e) {}
    try { if (web) await web.stop(); } catch (e) {}
    await player.mpv.kill();
    state.status = 'stopped'; state.error = null; writeState();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
}

// Exported for the CLI, integrations and tests.
module.exports = { MPVPlayer, Mpv, CachedPlaylistRequestHandler, state, writeState, formatCode, parseVolume, parseCookieText, start };
if (require.main === module) start().catch(e => { log('[receiver] startup failed:', e.message || e); state.status = 'error'; state.error = e.message || String(e); writeState(); process.exit(1); });
