#!/usr/bin/env node
'use strict';
/* CLI for youtube-music-cast-receiver. Parses a few options, exports them as
   YMCR_* environment variables, then starts the receiver core. */
const path = require('path');
const pkg = require('../package.json');

function usage() {
  return `Usage: youtube-music-cast-receiver [options]

Headless YouTube / YouTube Music cast receiver using yt-cast-receiver + mpv
or MPD. The default auto picks mpv when installed, otherwise MPD (native on
OpenWrt; connects to the running MPD daemon).

Options:
  --backend <auto|mpd|mpv>  Playback backend (default: auto = mpv if installed,
                            else mpd)
  --name <name>             Advertised name (default: YouTube Music Cast)
  --data-dir <dir>          Data dir for state/datastore/volume/cookies
                            (default: $XDG_DATA_HOME/youtube-music-cast-receiver)
  --state-file <file>       Status JSON path, e.g. /tmp/state.json on OpenWrt;
                            default is <data-dir>/state.json
  --audio-device <device>   mpv only: mpv --audio-device value, e.g.
                            pulse/roomcurve or alsa/default; omit for default output
  --mpd-socket <path>       MPD Unix socket (default: probe /run/mpd/socket,
                            /var/run/mpd/socket, else use host/port)
  --mpd-host <host>         MPD TCP host when no socket is used (default: 127.0.0.1)
  --mpd-port <port>         MPD TCP port when no socket is used (default: 6600)
  --mpd-password <pw>       MPD password, if configured
  --dial-port <port>        DIAL/SSDP port (default: 8099)
  --volume <0-100>          Initial cast volume reported to the phone (default: 100)
  --no-volume-persist       Every reconnect returns to --volume
  --no-volume-control       Ignore the phone volume bar, always stay at 100%
  --cookies <file>          Optional cookies.txt / Cookie header for uploaded
                            and private YouTube Music tracks
  --mpv-sock <path>         mpv JSON IPC socket path
  --ytdlp <bin>             yt-dlp executable (default: yt-dlp on PATH)
  --ytdlp-py <dir>          Directory containing the yt_dlp Python package
  --ytdlp-worker <file>     Path to ytdlp-worker.py
  --log-level <level>       yt-cast-receiver log level (default: info)
  --web-host <host>         Bind address for the status/pairing page (default: 127.0.0.1;
                            use 0.0.0.0 to open it from another device)
  --web-port <port>         Status/pairing page port (default: 8787, 0 = disabled)
  --no-web                  Disable the status/pairing web page
  -h, --help                Show this help
  -v, --version             Show version
`;
}

function parseArgs(args) {
  const env = {};
  const set = (k, v) => { env[k] = String(v); };
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    if (a === '-h' || a === '--help') { process.stdout.write(usage()); process.exit(0); }
    if (a === '-v' || a === '--version') { process.stdout.write(pkg.version + '\n'); process.exit(0); }
    let val = null;
    if (a.startsWith('--') && a.includes('=')) { const k = a.indexOf('='); val = a.slice(k + 1); a = a.slice(0, k); }
    const next = () => {
      if (val != null) return val;
      if (i + 1 >= args.length) throw new Error('missing value for ' + a);
      return args[++i];
    };
    switch (a) {
      case '--backend': {
        const b = String(next()).trim().toLowerCase();
        if (!['auto', 'mpd', 'mpv'].includes(b)) throw new Error('invalid backend: ' + b + ' (expected auto, mpd or mpv)');
        set('YMCR_BACKEND', b);
        break;
      }
      case '--name': set('YMCR_NAME', next()); break;
      case '--data-dir': set('YMCR_DATA_DIR', path.resolve(next())); break;
      case '--state-file': set('YMCR_STATE_FILE', path.resolve(next())); break;
      case '--audio-device': set('YMCR_AUDIO_DEVICE', next()); break;
      case '--mpd-socket': set('YMCR_MPD_SOCKET', path.resolve(next())); break;
      case '--mpd-host': set('YMCR_MPD_HOST', next()); break;
      case '--mpd-port': {
        const val = next();
        const port = Number(val);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('invalid MPD port: ' + val);
        set('YMCR_MPD_PORT', port);
        break;
      }
      case '--mpd-password': set('YMCR_MPD_PASSWORD', next()); break;
      case '--dial-port': set('YMCR_DIAL_PORT', next()); break;
      case '--volume': set('YMCR_VOLUME', next()); break;
      case '--volume-persist': set('YMCR_VOLUME_PERSIST', '1'); break;
      case '--no-volume-persist': set('YMCR_VOLUME_PERSIST', '0'); break;
      case '--volume-control': set('YMCR_VOLUME_CONTROL', '1'); break;
      case '--no-volume-control': set('YMCR_VOLUME_CONTROL', '0'); break;
      case '--cookies': set('YMCR_COOKIES', path.resolve(next())); break;
      case '--mpv-sock': set('YMCR_MPV_SOCK', path.resolve(next())); break;
      case '--ytdlp': set('YMCR_YTDLP', next()); break;
      case '--ytdlp-py': set('YMCR_YTDLP_PY', path.resolve(next())); break;
      case '--ytdlp-worker': set('YMCR_YTDLP_WORKER', path.resolve(next())); break;
      case '--log-level': set('YMCR_LOG_LEVEL', next()); break;
      case '--web-host': set('YMCR_WEB_HOST', next()); break;
      case '--web-port': set('YMCR_WEB_PORT', next()); break;
      case '--no-web': set('YMCR_WEB_PORT', '0'); break;
      default: throw new Error('unknown option: ' + args[i]);
    }
  }
  return env;
}

let opts;
try { opts = parseArgs(process.argv.slice(2)); }
catch (e) { process.stderr.write(e.message + '\n\n' + usage()); process.exit(2); }
Object.assign(process.env, opts);

const receiver = require('../lib/receiver.js');
receiver.start().catch(e => {
  console.error('youtube-music-cast-receiver: start failed:', e.message || e);
  process.exit(1);
});
