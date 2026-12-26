#!/usr/bin/env node
'use strict';
/* CLI for youtube-music-cast-receiver. Parses a few options, exports them as
   YMCR_* environment variables, then starts the receiver core. */
const path = require('path');
const pkg = require('../package.json');

function usage() {
  return `Usage: youtube-music-cast-receiver [options]

Headless YouTube / YouTube Music cast receiver using yt-cast-receiver + mpv.
By default it plays to the system default PulseAudio/PipeWire sink.

Options:
  --name <name>             Advertised name (default: YouTube Music Cast)
  --data-dir <dir>          Data dir for state/datastore/volume/cookies
                            (default: $XDG_DATA_HOME/youtube-music-cast-receiver)
  --audio-device <device>   mpv --audio-device value, e.g. pulse/roomcurve or alsa/default;
                            omit to use the system default output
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
      case '--name': set('YMCR_NAME', next()); break;
      case '--data-dir': set('YMCR_DATA_DIR', path.resolve(next())); break;
      case '--audio-device': set('YMCR_AUDIO_DEVICE', next()); break;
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
