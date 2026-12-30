'use strict';
const { spawn } = require('child_process');
const { ytdlpBin, cookieFileInfo } = require('./config.js');
const { log } = require('./log.js');
const { YtDlpWorker } = require('./ytdlp-worker.js');
const { probePlayable } = require('./http-probe.js');

/* ---------- stream resolution: Innertube (volumio-yt-support) with a yt-dlp fallback ---------- */
function makeLoader() {
  const worker = new YtDlpWorker();
  worker.warmup().catch(() => {});
  let lib = null, wrapper = null;
  try { lib = require('volumio-yt-support'); } catch (e) { log('[youtube] volumio-yt-support not found, using yt-dlp'); }
  async function getWrapper() {
    if (!wrapper) {
      const cfg = {
        locale: { region: 'US', language: 'en' },
        logger: { info: m => log('[loader]', m), warn: m => log('[loader]', m), error: m => log('[loader]', m) }
      };
      const ck = cookieFileInfo();
      if (ck && ck.header) {
        cfg.account = { cookie: ck.header };
        log('[loader] YouTube account cookie active');
      }
      wrapper = await lib.InnertubeFactory.getWrappedInstance(cfg);
    }
    return wrapper;
  }
  async function innertubeUrl(video) {
    if (!lib) return null;
    try {
      const w = await getWrapper();
      const ib = w.getInnertube();
      let po = null; try { po = (await w.generatePoToken(video.id)).poToken; } catch (e) {}
      const musicClient = String((video.client && (video.client.key || video.client.name)) || '').toUpperCase().includes('MUSIC');
      // First attempt as before (phone's client and context); if it yields no
      // stream (e.g. uploaded YouTube Music tracks), retry with the plain
      // YTMUSIC player, without the sender's playlist/params/ctt.
      const attempts = [
        { client: musicClient ? 'YTMUSIC' : 'ANDROID_VR', withContext: true, withCtt: true },
        { client: 'YTMUSIC', withContext: false, withCtt: false }
      ];
      let lastErr = null;
      for (let i = 0; i < attempts.length; i++) {
        const a = attempts[i];
        try {
          if (a.withCtt && video.context && video.context.ctt) {
            ib.session.context.user = { enableSafetyMode: false, lockedSafetyMode: false, credentialTransferTokens: [{ scope: 'VIDEO', token: video.context.ctt }] };
          } else {
            ib.session.context.user = { enableSafetyMode: false, lockedSafetyMode: false };
          }
          const payload = {
            videoId: video.id, racyCheckOk: true, contentCheckOk: true, enableMdxAutoplay: true, isMdxPlayback: true,
            playbackContext: { contentPlaybackContext: { vis: 0, splay: false, lactMilliseconds: '-1', signatureTimestamp: ib.session.player?.signature_timestamp || 0 } }
          };
          if (po) payload.serviceIntegrityDimensions = { poToken: po };
          if (a.withContext && video.context?.playlistId) payload.playlistId = video.context.playlistId;
          if (a.withContext && video.context?.params) payload.params = video.context.params;
          if (a.withContext && video.context?.index !== undefined) payload.index = video.context.index;
          const res = await ib.actions.execute('/player', { ...payload, client: a.client });
          const info = new (require('volumio-yt-support/dist/innertube.js').YT.VideoInfo)([res], ib.actions, null);
          const fmt = info.chooseFormat({ type: 'audio', format: 'any', quality: 'best' });
          const url = fmt && await fmt.decipher(ib.session.player);
          if (!url) throw new Error('Streaming data not available');
          if (po) { const u = new URL(url); u.searchParams.set('pot', po); return u.toString(); }
          return url;
        } catch (e) {
          lastErr = e;
          if (i === 0) log('[loader] innertube first attempt failed:', e.message || e, '- retrying plain YTMUSIC');
        }
      }
      throw lastErr || new Error('Streaming data not available');
    } catch (e) { log('[loader] innertube failed:', e.message || e); return null; }
  }
  function ytDlpBinary(video) {
    return new Promise(resolvePromise => {
      const url = 'https://www.youtube.com/watch?v=' + encodeURIComponent(video.id);
      const args = [
        '-g', '-f', 'bestaudio/best', '--no-playlist', '--no-warnings',
        // Avoid yt-dlp's default TVHTML5 URLs, which reject MPD's plain GET
        // (and some videos reject mpv's range requests too).
        '--extractor-args', 'youtube:player_client=android_vr,web_music,tv'
      ];
      const ck = cookieFileInfo();
      if (ck && ck.netscape) args.push('--cookies', ck.file);
      else if (ck && ck.header) args.push('--add-header', 'Cookie: ' + ck.header);
      args.push(url);
      const p = spawn(ytdlpBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
      const timer = setTimeout(() => { try { p.kill(); } catch (e) {} resolvePromise(null); }, 60000);
      p.on('error', e => { clearTimeout(timer); log('[loader] yt-dlp not executable:', e.message); resolvePromise(null); });
      p.on('exit', code => {
        clearTimeout(timer);
        const line = out.trim().split('\n').filter(Boolean)[0] || '';
        if (code === 0 && line) return resolvePromise(line);
        log('[loader] yt-dlp failed:', err.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 300)); resolvePromise(null);
      });
    });
  }
  async function ytDlpUrl(video) {
    // Persistent worker: no per-track Python startup cost.
    const t0 = Date.now();
    const w = await worker.resolve(video.id);
    if (w) { log('[loader] resolved in', ((Date.now() - t0) / 1000).toFixed(1) + 's', video.id); return w; }
    return ytDlpBinary(video);
  }
  ytDlpUrl.kill = () => worker.kill();
  // Resolution cache: avoid running yt-dlp twice for the same track
  // (multiple doPlay calls or prefetch).
  const cache = new Map();   // id -> { promise, url, at }
  const CACHE_TTL = 4 * 60 * 1000;
  // options.forceYtDlp skips Innertube and goes straight to yt-dlp. Used as a
  // retry when a stream URL resolved via Innertube cannot be opened by the
  // player (some videos make googlevideo reject the player's HTTP range
  // requests with 403; yt-dlp's TVHTML5 URLs play fine).
  async function resolve(video, fresh, options) {
    const id = video && video.id;
    if (!id) return null;
    const forceYtDlp = !!(options && options.forceYtDlp);
    if (fresh || forceYtDlp) cache.delete(id);
    const hit = cache.get(id);
    if (!forceYtDlp && hit && (hit.promise || (hit.url && Date.now() - hit.at < CACHE_TTL))) {
      // In flight/resolved: the promise resolves to { url, ok }, not a string
      // (a caller arriving mid-flight must get the URL like everyone else).
      if (hit.promise) { const r = await hit.promise; return r ? r.url : null; }
      cache.delete(id); cache.set(id, hit);
      return hit.url;
    }
    const entry = {};
    entry.promise = (async () => {
      // Innertube first: once warm it answers in ~0.2 s and uses the phone's
      // token (ctt) for age-restricted tracks. yt-dlp stays as fallback.
      const t0 = Date.now();
      const viaInnertube = forceYtDlp ? null : await innertubeUrl(video);
      if (viaInnertube) {
        // Only accept an Innertube URL if both mpv's open-ended Range
        // request and MPD's plain GET can open it; otherwise resolve the
        // same track via yt-dlp.
        if (await probePlayable(viaInnertube)) {
          log('[loader] resolved in', ((Date.now() - t0) / 1000).toFixed(1) + 's (innertube)', video.id);
          return { url: viaInnertube, ok: true };
        }
        log('[loader] innertube URL rejected by compatibility probe; falling back to yt-dlp', video.id);
        const viaYt = await ytDlpUrl(video);
        if (viaYt) return { url: viaYt, ok: true };
        // Probe false positive/transient failure: keep the original URL so
        // the player can still try it instead of failing with no stream.
        log('[loader] yt-dlp fallback failed; using innertube URL anyway', video.id);
        return { url: viaInnertube, ok: true };
      }
      const viaYt = await ytDlpUrl(video);
      return { url: viaYt, ok: !!viaYt };
    })();
    cache.set(id, entry);
    const r = await entry.promise;
    // Only update the cache if this resolution is still the current one: a
    // fresh/forced retry may have replaced it while this promise was in flight.
    if (cache.get(id) === entry) {
      if (r.ok) {
        cache.set(id, { promise: null, url: r.url, at: Date.now() });
        if (cache.size > 32) { const first = cache.keys().next().value; cache.delete(first); }
      } else {
        cache.delete(id);
      }
    }
    return r.url;
  }
  resolve.prefetch = video => { if (video && video.id) resolve(video).catch(() => {}); };
  // Warm the Innertube/Deno service at startup (~25 s the first time).
  resolve.warmup = async () => {
    if (!lib) return;
    try {
      const w = await getWrapper();
      await w.getInnertube();
      await w.generatePoToken('dQw4w9WgXcQ');
      log('[loader] Innertube ready');
    } catch (e) { log('[loader] Innertube warmup failed:', e.message || e); }
  };
  return resolve;
}

const resolveStream = makeLoader();

module.exports = { makeLoader, resolveStream };
