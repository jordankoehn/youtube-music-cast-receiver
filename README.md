# youtube-music-cast-receiver

A headless **YouTube / YouTube Music cast target** for Linux PCs and OpenWrt,
built on [`yt-cast-receiver`](https://github.com/patrickkfkan/yt-cast-receiver)
with **mpv** (desktop) or **MPD** (native on OpenWrt) as the audio backend;
the default `auto` picks mpv when installed, otherwise MPD. It advertises itself on the home network as a TV (SSDP/DIAL + YouTube
Lounge), prints the TV pairing code, and plays the cast audio through the
selected backend.

It is designed both as a standalone tool (`youtube-music-cast-receiver` CLI)
and as a library: integrations can pass an `onState` hook and target their own
sink/UI. The RoomCurve OS add-on
[`roomcurve-os-youtube-music-cast-receiver`](https://github.com/jordankoehn/roomcurve-os-youtube-music-cast-receiver)
uses it with `--audio-device pulse/roomcurve` and publishes its state in the
RoomCurve receiver add-ons box.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the detailed design, request
flow, stream resolution, volume/cookies, state file and integration API.

> **Unofficial integration:** the YouTube Lounge/DIAL session, Innertube
> (`volumio-yt-support`) and `yt-dlp` stream resolution are not official
> YouTube APIs and can stop working or go against YouTube's terms. Use on a
> trusted home network at your own risk.

## Features

- Cast from the YouTube / YouTube Music phone app ("Watch on TV" / Cast).
- DIAL discovery (port 8099 by default) and TV pairing code.
- Two playback backends, selected with `--backend auto|mpd|mpv` / `YMCR_BACKEND`:
  - `auto` (default): uses mpv when an `mpv` executable is on PATH, otherwise
    MPD (so OpenWrt works without a flag).
  - `mpv`: spawns a private mpv process; configurable audio output via
    `--audio-device` (omitted = system default sink).
  - `mpd`: connects to a running MPD daemon (Unix socket or TCP, optional
    password). Its output is configured in `mpd.conf`; the receiver owns MPD's
    queue and volume while active. Never spawns or kills the system MPD.
- Optional account cookies for uploaded/private YouTube Music library tracks
  (Netscape `cookies.txt` for yt-dlp; a Cookie header is accepted too).
- Cast volume bar controls: initial volume (`--volume`, default 100%),
  remember last volume across sessions/restarts on by default
  (`--no-volume-persist` resets to `--volume` on every reconnect), and fixed
  max volume ignoring the phone bar (`--no-volume-control`).
- Gapless consecutive-track playback: the next track is queued ahead of time
  (mpv playlist with `--gapless-audio=weak`, or an MPD `addid` queue entry),
  so natural end-of-track transitions are gapless when the streams use
  compatible audio parameters / MPD output settings.
- Fast track changes: soft stop for manual Next/Previous, cached queue
  lookups, no `PAUSED`/`STOPPED` flash between tracks, and `LOADING` at the
  real end position at end of track.
- Innertube (with PoToken + `ctt`) first, persistent `yt-dlp` worker and
  binary fallback. Innertube URLs are checked with both the open-ended
  `Range: bytes=0-` request mpv uses and a plain GET like MPD's curl input; if
  either is rejected (HTTP 403 on some made-for-kids tracks), the track
  resolves via yt-dlp (using `android_vr`/`web_music` clients whose URLs work
  for both backends) during prefetch, so the preloaded next track is playable.
  A stream the player still cannot open is retried once via yt-dlp.
- Writes `state.json` with pairing code, status, senders, track and error; an
  `onState` hook is available for integrations.
- Built-in read-only status/pairing web page at `http://127.0.0.1:8787/`
  (configurable host/port, can be disabled with `--no-web` / `--web-port 0`):
  shows the TV code, status, connected senders, current track and errors.

## Requirements

- Linux or OpenWrt with **Node.js >= 20** (CI uses Node 22).
- A playback backend (the default `auto` picks mpv if installed, else MPD):
  - **mpv**: the `mpv` binary on PATH.
  - **MPD**: a running MPD daemon; on OpenWrt install `mpd-full` (with
    FFmpeg/Opus/AAC decoder support) rather than a minimal build without the
    codecs for YouTube streams. No mpv needed.
- `python3` with `yt-dlp` (`pip install --user yt-dlp` or distro/OpenWrt
  package) or `yt-dlp` on PATH for the fallback. On OpenWrt also install CA
  certificates and make sure NTP is enabled (TLS to YouTube fails with a
  wrong clock).
- `npm install` on a build host (the two dependencies are pinned in
  `package.json`: the `screenIdSecret` fork of `yt-cast-receiver` and
  `volumio-yt-support`). The project has no native modules; for OpenWrt ship
  prebuilt `node_modules` in the package instead of running `npm` on device.
- LAN access from the phone: allow **TCP 8099** (or `YMCR_DIAL_PORT`) and
  **UDP 1900** for DIAL/SSDP discovery, and allow outbound HTTPS to YouTube.

`yt-cast-receiver` builds its `dist/` during `npm install` (its `prepare`
script runs `tsc`). If your npm skips prepared scripts for git dependencies,
run `npx tsc -p node_modules/yt-cast-receiver/tsconfig.json` or install the
fork checkout manually.

### Firewall and LAN discovery

The phone discovers the receiver by its configured name (`YMCR_NAME`, default
`YouTube Music Cast`) through DIAL/SSDP and then talks to the DIAL HTTP
endpoint on TCP 8099. Open both on the receiver host's firewall:

- **UFW:**

  ```bash
  sudo ufw allow 1900/udp comment 'SSDP/DIAL discovery'
  sudo ufw allow 8099/tcp comment 'YouTube cast receiver DIAL'
  ```

- **firewalld:**

  ```bash
  sudo firewall-cmd --permanent --add-port=1900/udp
  sudo firewall-cmd --permanent --add-port=8099/tcp
  sudo firewall-cmd --reload
  ```

If you change `--dial-port` / `YMCR_DIAL_PORT`, allow that TCP port instead of
8099. Phone and receiver must be on the same LAN without client isolation or
VLAN separation for SSDP multicast to work. If discovery cannot be enabled,
you can still connect manually with **Link with TV code** using the code
printed in the log; outbound HTTPS to YouTube is required either way. Keep
these ports on the trusted LAN and do not expose the receiver to the public
internet.

## Run

```bash
npm install
node bin/youtube-music-cast-receiver.js
# or: npm start
```

By default it plays on the system default PulseAudio/PipeWire sink, data lives
in `~/.local/share/youtube-music-cast-receiver/`, the status/pairing page is at
`http://127.0.0.1:8787/` (use `--web-host 0.0.0.0` to view it from another
device on the LAN, or `--no-web` to disable it), and the pairing code is
printed in the log:

```
=== PAIRING CODE === 123 456 789 012
```

On the phone: YouTube / YouTube Music → Cast / Watch on TV → Enter TV code.
The code also rotates and is saved in `state.json`.

Useful options (see `--help` for all):

```bash
youtube-music-cast-receiver \
  --name "Living Room" \
  --audio-device pulse/roomcurve \
  --data-dir /var/lib/roomcurve/youtube \
  --volume 50 \
  --cookies /path/to/cookies.txt
```

Every option has a `YMCR_*` environment equivalent (also handy for systemd
units):

| Variable | Default | Meaning |
|---|---|---|
| `YMCR_BACKEND` | `auto` | Playback backend: `auto` (mpv if installed, else mpd), `mpd` or `mpv` |
| `YMCR_NAME` | `YouTube Music Cast` | Advertised name in the Cast list |
| `YMCR_DATA_DIR` | `$XDG_DATA_HOME/youtube-music-cast-receiver` | State/datastore/volume/cookie directory |
| `YMCR_STATE_FILE` | `$YMCR_DATA_DIR/state.json` | Status JSON path (point at tmpfs on flash-based devices) |
| `YMCR_AUDIO_DEVICE` | empty | mpv only: `--audio-device` value; empty = system default sink |
| `YMCR_MPD_SOCKET` | auto (`/run/mpd/socket`, `/var/run/mpd/socket`) | MPD Unix socket; if absent, use host/port |
| `YMCR_MPD_HOST` | `127.0.0.1` | MPD TCP host when no socket is used |
| `YMCR_MPD_PORT` | `6600` | MPD TCP port when no socket is used |
| `YMCR_MPD_PASSWORD` | empty | MPD password, if configured |
| `YMCR_DIAL_PORT` | `8099` | DIAL/SSDP port |
| `YMCR_VOLUME` | `100` | Initial cast volume percentage (0–100) |
| `YMCR_VOLUME_PERSIST` | `1` | `0` = return to `YMCR_VOLUME` on every reconnect |
| `YMCR_VOLUME_CONTROL` | `1` | `0` = ignore phone volume bar, stay at 100% |
| `YMCR_COOKIES` | `$YMCR_DATA_DIR/cookies.txt` | Optional account cookie file |
| `YMCR_MPV_SOCK` | `$TMPDIR/youtube-music-cast-receiver-mpv.sock` | mpv JSON IPC socket |
| `YMCR_YTDLP` | `yt-dlp` | yt-dlp binary |
| `YMCR_YTDLP_WORKER` | bundled `ytdlp-worker.py` | Persistent Python worker |
| `YMCR_YTDLP_PY` | empty | Extra `PYTHONPATH` for the worker |
| `YMCR_LOG_LEVEL` | `info` | yt-cast-receiver log level |
| `YMCR_WEB_HOST` | `127.0.0.1` | Status/pairing page bind address (`0.0.0.0` for LAN access) |
| `YMCR_WEB_PORT` | `8787` | Status/pairing page port (`0` disables the page) |

### Playback backends and OpenWrt

With the default `--backend auto`, the receiver uses mpv when it is installed
and otherwise MPD. The MPD backend (`--backend mpd`, or automatic on OpenWrt)
connects to the already running MPD daemon — it never spawns or kills MPD, and
reconnects if MPD restarts. It probes common local sockets first, then `127.0.0.1:6600` (an
unreachable/stale auto-detected socket falls back to TCP); override with
`--mpd-socket` / `--mpd-host` / `--mpd-port` and optional `--mpd-password`. The receiver owns MPD's current queue and cast volume while
active (playback options like repeat/random/single/consume/crossfade are
disabled during use and restored on shutdown); use a dedicated MPD instance
if MPD is also used for local playback. Output selection, mixer and decoders
are configured in `mpd.conf`.

With `--backend mpv` the receiver controls its own persistent mpv process with
JSON IPC, using `--audio-device` if given.

For OpenWrt:

- Install `mpd-full` with FFmpeg/Opus/AAC decoders, `python3`/`yt-dlp`,
  CA certificates and a Node.js 20+ package; keep device time synced via NTP.
- Configure MPD's audio output in `/etc/mpd.conf` (MPD's normal package
  setup). A local Unix socket or `127.0.0.1:6600` is enough.
- Put the ephemeral status file on tmpfs, e.g. `--state-file /tmp/state.json`
  (or `YMCR_STATE_FILE`), while `--data-dir` remains on persistent storage for
  `datastore.json`, `volume.json` and cookies.
- Allow TCP `8099` and UDP `1900` on the LAN zone; if Wi-Fi multicast
  isolation/multicast-to-unicast blocks SSDP discovery, use the TV code
  instead. Outbound HTTPS to YouTube is required.
- Packaging: include prebuilt `node_modules`; `npm` is not needed at runtime.

### Volume

The volume bar in the YouTube / YouTube Music app is the receiver volume.
`--volume` / `YMCR_VOLUME` sets the starting value; a change from the phone is
applied to the backend (mpv `volume`/`mute`, or MPD `setvol`, with mute sent
as 0 and the remembered level restored on unmute) and saved to `volume.json`
(unless `--no-volume-persist`) and restored after restarts if the configured
default did not change. With `--no-volume-control` the phone value is ignored,
the backend stays at 100% unmuted and the receiver echoes 100% back; the app
still shows its slider, it just has no effect. If an MPD output cannot change
volume, playback continues and a warning is logged.

### Optional account cookies (uploaded music)

Uploaded YouTube Music tracks are private videos tied to the account; public
tracks work without a cookie. Copy the `Cookie` request header from your
browser's developer tools — no cookie export extension or Netscape file is
needed (a Netscape `cookies.txt` export is still accepted if you already have
one).

1. Open <https://music.youtube.com> while signed in (a private/incognito
   window works best).
2. Press `F12` (`Ctrl+Shift+I` / `Cmd+Option+I` also works) to open Chrome
   DevTools or Firefox Web Developer Tools, open the **Network** tab, and
   reload the page.
3. Select a request named `browse` or `next` (filter by `browse`/`next` if the
   list is long, or choose **Fetch/XHR** in Chrome).
4. Open **Headers** → **Request Headers**, find **Cookie**, right-click it and
   copy its value: **Copy value** in Chrome, **Copy → Value** in Firefox.
   Copy the whole line; it must include `SAPISID` and `__Secure-3PAPISID`.
   Don't use the per-cookie rows from the Application/Storage panel.
5. Save that single line as `cookies.txt` or pass it with `--cookies`. A
   leading `Cookie:` prefix is accepted and the receiver strips it.

Cookies are credentials and expire; keep the file private (`0600`) and copy a
fresh header when playback stops working.

## State file and integration API

The receiver writes `<YMCR_DATA_DIR>/state.json` atomically:

```json
{
  "code": "123 456 789 012",
  "updated": 1790000000000,
  "status": "running",
  "senders": ["Phone"],
  "track": { "id": "...", "title": "...", "artist": "..." },
  "pos": 0,
  "dur": 0,
  "error": null,
  "name": "YouTube Music Cast"
}
```

`status` is `running` (ready), `playing`, `paused`, `loading`, `idle`/`stopped`
or `error`. Integrations can load the library and pass a state hook:

```js
const receiver = require('./lib/receiver.js');
receiver.start({
  onState: state => {
    // called after every state.json write (pairing code, playback state, error)
    console.log(state.code, state.status, state.track);
  }
});
```

The receiver core is split into focused modules under `lib/`:
`receiver.js` wires everything and exposes `start({ onState })`, `player.js`
and `player-preload.js` implement `CastPlayer` with `MPVPlayer`/`MPDPlayer`
over `backends/mpv.js` and `backends/mpd.js`, `mpd-client.js` implements the
minimal MPD protocol client, `mpv.js` owns the persistent mpv IPC process,
`stream-resolver.js` and `ytdlp-worker.js` resolve streams,
`queue-handler.js` caches queue lookups, `state.js`/`config.js` handle state
and settings, and `web.js` plus `web/status.*` serve the optional status page.

The CLI itself configures the core through `YMCR_*` environment variables
(`bin/youtube-music-cast-receiver.js` sets them from its options), so a
wrapper can also spawn the CLI or set the environment itself.

## Running under systemd (example user unit)

```ini
[Unit]
Description=YouTube Music cast receiver
After=pipewire-pulse.service

[Service]
ExecStart=/usr/bin/node /opt/youtube-music-cast-receiver/bin/youtube-music-cast-receiver.js --name "Living Room"
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

## Tests

```bash
npm test
# or: node test/youtube-receiver.js && node test/mpd-receiver.js && node test/resolver.js && node test/web.js && node test/cli.js && node test/worker.js
```

The receiver tests run the real `MPVPlayer` / `MPDPlayer` with a stub
`yt-cast-receiver` and a fake mpv over a temp JSON IPC socket or a fake MPD
server over a temp Unix socket, covering the end-of-track sequence,
preload/soft-stop/queue cache, volume persistence and control, cookie parsing,
Innertube fallback and the state file. `test/youtube-receiver.js` and
`test/mpd-receiver.js` prepare the isolated temp environments and run the
child checks in `test/helpers/`. `test/resolver.js` checks the Range probe and
forced yt-dlp fallback/cache. `test/web.js` checks the status page/assets and
its JSON API; `test/worker.js` checks early-exiting/dead yt-dlp worker
handling; the CLI test checks help/version/backend/errors.

## License

GPL-3.0-or-later. See `LICENSE.txt`.
