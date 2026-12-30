# Architecture

This page explains how `youtube-music-cast-receiver` is built and how its
pieces fit together: a headless YouTube / YouTube Music cast target for Linux
PCs and OpenWrt using `yt-cast-receiver` and a playback backend: **mpv**
(desktop, with optional `--audio-device`) or **MPD** (native on OpenWrt). The
default `auto` picks mpv when installed, otherwise MPD.

> **Unofficial integration:** the YouTube Lounge/DIAL protocol session,
> Innertube (`volumio-yt-support`) and `yt-dlp` stream resolution are not
> official YouTube APIs. They can break when YouTube changes and can conflict
> with YouTube's terms; use on a trusted home network at your own risk.

## The big picture

```
 phone (YouTube / YouTube Music app)
        │  Cast / "Watch on TV" (Lounge API over HTTPS)
        ▼
 yt-cast-receiver  ──SSDP / DIAL :8099──▶  "YouTube Music Cast" appears in the Cast list
        │
        │  Player interface (play, pause, stop, seek, volume, next, previous)
        ▼
 CastPlayer  (lib/player.js + lib/player-preload.js)
        │  resolve stream URL: volumio-yt-support (Innertube) → yt-dlp worker → yt-dlp
        ├── MpvBackend (lib/backends/mpv.js) ──▶ persistent mpv process (JSON IPC)
        └── MpdBackend (lib/backends/mpd.js) ──▶ existing MPD daemon (protocol socket/TCP)
        │
        ▼
 audio output: mpv --audio-device / system sink, or MPD output configured in mpd.conf
```

Everything runs as one ordinary Node.js process, usually in the foreground
from the CLI or as a user service. There is no Electron, no browser window and
no fixed installation path. The receiver only writes audio into the selected
sink; anything downstream (room correction, mixing, routing) is independent.

## Components

| Piece | Where | Role |
|---|---|---|
| CLI | [`bin/youtube-music-cast-receiver.js`](bin/youtube-music-cast-receiver.js) | Parses options (`--backend`, `--name`, `--data-dir`, `--state-file`, `--mpd-*`, `--audio-device`, `--volume`, `--cookies`, …), exports them as `YMCR_*` and starts the core. |
| Receiver entry | [`lib/receiver.js`](lib/receiver.js) | Orchestrates the receiver and exports `MPVPlayer`, `MPDPlayer`, `CastPlayer`, `MpvBackend`, `MpdBackend`, `createPlayer`, `Mpv`, `CachedPlaylistRequestHandler`, `parseVolume`, `parseCookieText`, `state`, `writeState`, `formatCode` and `start({ onState })`. Creates `YouTubeCastReceiver`, wires state/dial/senders and the pairing-code service. |
| Player | [`lib/player.js`](lib/player.js), [`lib/player-preload.js`](lib/player-preload.js) | `CastPlayer` shared cast logic (playback state, preload/soft stop/queue integration, volume and position) with backend-neutral preloading; `MPVPlayer`/`MPDPlayer` bind the backends. |
| MPD backend | [`lib/backends/mpd.js`](lib/backends/mpd.js), [`lib/mpd-client.js`](lib/mpd-client.js) | `MpdBackend` + minimal serialized MPD protocol client (`MpdClient`, command quoting/parsing). Connects to a running MPD (socket/TCP with stale-socket fallback, optional password), owns its queue/volume while active, uses `addid` preloading and `idle player` end-of-track detection; never spawns/kills MPD. |
| mpv backend | [`lib/backends/mpv.js`](lib/backends/mpv.js), [`lib/mpv.js`](lib/mpv.js) | `MpvBackend` maps the cast operations/events onto mpv JSON IPC and its playlist; `Mpv` owns the persistent mpv process and Unix socket. |
| Stream resolver | [`lib/stream-resolver.js`](lib/stream-resolver.js), [`lib/http-probe.js`](lib/http-probe.js) | Innertube via `volumio-yt-support` first, validated for mpv's open-ended Range request, then the yt-dlp worker and binary fallback; in-flight/shared URL cache. |
| Queue cache | [`lib/queue-handler.js`](lib/queue-handler.js) | `CachedPlaylistRequestHandler`: preloaded previous/next queue lookups. |
| State and config | [`lib/state.js`](lib/state.js), [`lib/config.js`](lib/config.js) | Atomic `state.json` writer, `formatCode`, `YMCR_*` config, cookie parsing and volume persistence. |
| yt-cast-receiver loader | [`lib/yt-cast.js`](lib/yt-cast.js), [`lib/datastore.js`](lib/datastore.js) | `yt-cast-receiver` dependency loader and file-backed `FileDataStore`. |
| Persistent yt-dlp worker | [`lib/ytdlp-worker.js`](lib/ytdlp-worker.js), [`ytdlp-worker.py`](ytdlp-worker.py) | Manages the Python worker that imports `yt_dlp` once and answers JSON lines `{"id": "VIDEO_ID", "cookies"?: path, "cookie_header"?: header}` on stdin/stdout with `{"id", "url", "error"}`. Avoids the ~4–5 s Python import on every fallback resolution (important on slow ARM boards). |
| mpv | system package | Actual audio decoder/output. One long-lived process with `--idle=yes`; the receiver sends JSON commands over a Unix socket (`Mpv` class). |
| State file | `YMCR_STATE_FILE` (default `<YMCR_DATA_DIR>/state.json`) | Atomic JSON snapshot of the pairing code, status, senders, track, position/duration and error. Optional `onState` callback gives integrations every update without reading the file. On flash-based OpenWrt devices point this at tmpfs. |
| Web page | [`lib/web.js`](lib/web.js), [`lib/web/`](lib/web/) | Tiny built-in, read-only HTTP server (Node `http`) serving the static status page (`status.html`, `status.css`, `status.js`): `GET /` pairing page, `GET /api/state` JSON snapshot; no control endpoints. Bound to `YMCR_WEB_HOST`:`YMCR_WEB_PORT` (default `127.0.0.1:8787`, `0` disables). |
| Tests | [`test/youtube-receiver.js`](test/youtube-receiver.js), [`test/mpd-receiver.js`](test/mpd-receiver.js), [`test/web.js`](test/web.js), [`test/worker.js`](test/worker.js), [`test/cli.js`](test/cli.js) | Real `MPVPlayer`/`MPDPlayer` state machines with stub `yt-cast-receiver` and fake mpv JSON IPC / fake MPD protocol server; web page/API; yt-dlp worker failure handling; CLI option parsing. |

`start(opts)` accepts `{ onState(state) }`. The core writes `state.json` and
then invokes the hook with the same plain object; exceptions in a hook are
ignored. Integrations can set `YMCR_*` environment variables before loading
the library (as the CLI does) or configure the process environment in a
systemd unit.

## Libraries

- **[yt-cast-receiver](https://github.com/patrickkfkan/yt-cast-receiver)**
  (pinned fork `kennycoder/yt-cast-receiver`, branch
  `fix/support-for-screenIdSecret`, commit `83c94c8`
  in `package.json`) — the cast protocol side: SSDP/DIAL advertisement
  (`@patrickkfkan/peer-dial`, Express on `YMCR_DIAL_PORT`, default 8099), the
  Lounge session to YouTube, sender messages (`play`, `pause`, `stop`,
  `setPlaylist`, …), the pairing-code service
  (`getPairingCodeRequestService()`), and the abstract `Player` class this
  project implements. Upstream `yt-cast-receiver` 2.1.1 does not send the
  `screenIdSecret` field YouTube now requires to establish a session; the fork
  adds it. Once
  [patrickkfkan/yt-cast-receiver PR #13](https://github.com/patrickkfkan/yt-cast-receiver/pull/13)
  is merged, switch the dependency to the upstream merged commit/release.
- **[volumio-yt-support](https://github.com/patrickkfkan/volumio-ytcr)**
  (the `dep/volumio-yt-support-2.1.1.tgz` tarball pinned in `package.json`) —
  its `InnertubeFactory` / `YT.VideoInfo` resolve a watch URL to a direct audio
  stream URL. Used first in `makeLoader().innertubeUrl()` in
  `lib/stream-resolver.js`; it also generates PoTokens (`generatePoToken`) and can
  forward the phone's `ctt` credential-transfer token for age-restricted
  tracks.
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** — fallback when Innertube
  fails: the persistent Python worker first, then the `yt-dlp` binary
  (`YMCR_YTDLP`, default `yt-dlp` on PATH). Recent versions are required;
  old distro packages (e.g. Debian 13's 2025.04) are refused by YouTube.
- **MPD** (selected by `auto` when mpv is not installed; native on OpenWrt) — existing daemon, configured in
  `mpd.conf`; the receiver connects over a local Unix socket (`YMCR_MPD_SOCKET`
  or auto-detected `/run/mpd/socket`, `/var/run/mpd/socket`) or TCP
  (`YMCR_MPD_HOST`/`YMCR_MPD_PORT`), optionally with `YMCR_MPD_PASSWORD`.
  `MpdBackend` saves/restores MPD playback modes, clears/owns the queue while
  playing, appends the next URL ahead of time with `addid`, uses `idle player`
  for state changes, and reconnects on its own if MPD restarts. It never
  spawns or kills MPD.
- **mpv** (desktop; selected by `auto` when installed) with `--no-video --idle=yes
  --gapless-audio=weak` and optionally `--audio-device=<device>` — the actual
  audio decoder/output. One long-lived process; the receiver talks to it with
  JSON commands over a Unix socket (`Mpv` class in `lib/mpv.js`). Without
  `YMCR_AUDIO_DEVICE` mpv uses the system default PulseAudio/PipeWire (or
  ALSA) sink. `--gapless-audio=weak` gives gapless transitions between
  preloaded tracks with compatible audio parameters while falling back
  cleanly when formats differ.
- Plain Node.js `http`/`net`/`child_process` for the rest; no Electron and no
  browser is involved in the receiver.

## How it relates to volumio-ytcr

[volumio-ytcr](https://github.com/patrickkfkan/volumio-ytcr) is the Volumio
plugin by Patrick Kan that does the same job for Volumio: a
`yt-cast-receiver`-based YouTube / YouTube Music receiver. This project
follows that design, but is a standalone Node service rather than a Volumio
plugin, and it is independent of Volumio:

- **Same building blocks.** `yt-cast-receiver` for the cast protocol, a
  `Player` implementation that shells out to a local audio player, and
  [volumio-yt-support](https://github.com/patrickkfkan/volumio-yt-support)
  (fetched from the volumio-ytcr repository) for Innertube stream resolution
  and PoToken/`ctt` handling. This project also keeps a persistent `yt-dlp`
  worker as a fallback stream resolver.
- **Different player backend.** volumio-ytcr plugs a `Player` into Volumio's
  playback engine and MPD/volumio state. This project's `CastPlayer`
  supports either its own persistent `mpv` process over JSON IPC
  (`MpvBackend`, with `--audio-device`, e.g. `pulse/roomcurve` for the
  RoomCurve OS add-on) or a standalone MPD connection (`MpdBackend`, the
  OpenWrt path).
- **Same origin, separate code.** No volumio-ytcr source code is embedded;
  only its `volumio-yt-support` dependency tarball is fetched (pinned in
  `package.json`). `yt-cast-receiver` itself is the same library volumio-ytcr
  uses.

## Request flow

### Pairing

1. `start()` creates a `YouTubeCastReceiver` with `dial: { port: 8099 }`
   (`YMCR_DIAL_PORT`), `device: { name, screenName }` from `YMCR_NAME`
   (default `YouTube Music Cast`), a `FileDataStore` in
   `<YMCR_DATA_DIR>/datastore.json` (so the session/screen identity survives
   restarts), `resetPlayerOnDisconnectPolicy: ALL_EXPLICITLY_DISCONNECTED`
   and `enableAutoplayOnConnect: true`, and starts
   `receiver.getPairingCodeRequestService()`.
2. The code arrives on the service's `response` event, is formatted as
   `123 456 789 012` and written to `state.json` together with `status`,
   `senders`, `track`, `pos`, `dur`, `error`, `name`. It is also printed in
   the log: `=== PAIRING CODE === 123 456 789 012`.
   The code rotates and a fresh one is emitted when the phone asks for it.
3. The pairing code is visible in the log on stdout, on the built-in web page
   (`http://127.0.0.1:8787/` by default; `--web-host 0.0.0.0` for LAN access;
   read-only, no control endpoints), in `state.json`, and through the
   `onState` hook. For example, the RoomCurve OS add-on writes a generic
   receiver add-on JSON box from the hook and disables the web page with
   `YMCR_WEB_PORT=0`.
4. On the phone: YouTube / YouTube Music → Watch on TV → Enter TV code.

`state.json` is written atomically (`.tmp` + rename). `status` is `stopped` /
`idle`, `running` (receiver ready, no cast), `playing`, `paused`, `loading`
or `error`.

### Casting a track

1. The phone discovers the DIAL device and opens a Lounge session; the
   sender's `play` / `setPlaylist` messages are handled by `yt-cast-receiver`
   (`YouTubeApp`), which calls the `Player` methods.
2. `CastPlayer.doPlay(video, position)` calls `resolveStream(video)`:
   Innertube through `volumio-yt-support` first, then the yt-dlp worker, then
   the `yt-dlp` binary as a last resort. The result is cached per video id
   (4 min) and in-flight requests are shared (a second caller awaiting an
   in-flight resolution receives the URL string, not the internal result
   object).
3. `loadUrl()` asks the backend to load the URL: the mpv backend runs
   `loadfile … replace` over JSON IPC and waits for `file-loaded` (or an
   error, up to 8 s); the MPD backend clears the queue, adds the URL with
   `addid`, starts it with `playid`, and waits until MPD reports it playing
   (state `play`, matching song id, audio/elapsed advancing). `CastPlayer`
   then reads `duration`, seeks if needed, applies volume and unpauses. A
   failed load is retried once via `yt-dlp` (`forceYtDlp`): re-running
   Innertube can return the same kind of URL that failed to open (some videos
   reject the player's unbounded HTTP Range request with 403, while yt-dlp's
   TVHTML5 URL plays normally).
4. While a track plays, `prefetchNext()` resolves the next video in the queue
   (`queue.getState().next` / `autoplay`) and `preloadTrack()` appends its URL
   to the backend queue (mpv `loadfile … append` + `playlist-next`, or MPD
   `addid` + `playid`), so the next track is already queued when this one ends
   (see [Preloading the next track](#preloading-the-next-track)).
5. The phone's progress bar is fed by the `state` events `yt-cast-receiver`
   emits plus a 5 s `notifyExternalStateChange()` tick with the real position
   from the backend.

`MpvBackend` keeps a single persistent `mpv` process (`Mpv`): it starts mpv
with `--audio-device` only when `YMCR_AUDIO_DEVICE`/`--audio-device` is set,
creates/uses the JSON IPC Unix socket (`YMCR_MPV_SOCK`, default under the
system temp dir), reconnects/waits for the socket at start-up, and surfaces
mpv errors. mpv runs without video output; audio is decoded to the selected
sink.

`MpdBackend` connects to the already running MPD daemon (used by `auto` when
mpv is not installed, or via `--backend mpd`) over a Unix socket (`YMCR_MPD_SOCKET` or auto-detected
`/run/mpd/socket` / `/var/run/mpd/socket`) or TCP (`YMCR_MPD_HOST`/`YMCR_MPD_PORT`,
optional `YMCR_MPD_PASSWORD`). On start it saves and disables MPD's
repeat/random/single/consume/crossfade options; on close it stops/clears the
queue it used, restores those options and disconnects — it never spawns or
kills MPD. A separate `idle player` connection detects natural end-of-track
and preloaded-entry auto-advance; MPD's queue (`addid`/`playid`/`deleteid`)
maps the preload logic. If MPD restarts, the idle loop reconnects and
re-syncs status. MPD has no equivalent of mpv's per-file error events, so load
failure is detected by playback not starting/stopping during `playid` and
retried with a fresh URL.

### Stream resolution (Innertube and fallbacks)

`makeLoader()` resolves a `videoId` (and any phone `context`) to a direct
audio URL:

Innertube URLs are validated with `probePlayable()` (`lib/http-probe.js`): it
checks an open-ended `Range: bytes=0-` GET (mpv) and a plain GET (MPD's curl
input), reading only response headers. Some videos (notably made-for-kids
tracks) answer these with HTTP 403 even though bounded ranges work. When the
probe rejects an Innertube URL the resolver falls back to yt-dlp immediately,
so prefetching the next track gets a playable URL instead of failing at the
transition. yt-dlp is asked for `player_client=android_vr,web_music,tv` so its
URLs also work for plain GETs; the worker and binary fallback use the same
client preference. If yt-dlp also fails, the original Innertube URL is kept so
the player can still try it.

The resolver cache is keyed by video id; a forced yt-dlp retry replaces the
cached entry, and a late result from an older in-flight resolution cannot
overwrite a newer one.

1. **Innertube via `volumio-yt-support`** — the wrapper is created with
   `locale` and, when a cookie file is configured, `account: { cookie }` so
   Innertube requests are signed in. `wrapper.generatePoToken(video.id)`
   creates a content-bound PO token which is attached as
   `serviceIntegrityDimensions.poToken`; the phone's `ctt` token, if present,
   is attached as a credential-transfer token. The first attempt uses the
   phone's client/context (`YTMUSIC` for YouTube Music, otherwise
   `ANDROID_VR`, plus `playlistId`/`params`/`index` when sent). If that yields
   no stream (for example an uploaded YouTube Music track), it retries the
   plain `YTMUSIC` player request without the sender's playlist context/`ctt`.
   The chosen audio format is deciphered with the session player and the
   result URL gets `?pot=<poToken>` when available.
2. **Persistent yt-dlp worker** — `ytdlp-worker.py` runs in a Python process
   with `yt_dlp` imported once. The receiver sends `{id}` plus cookie info
   (a `cookiefile` path for Netscape `cookies.txt`, or `cookie_header` for a
   raw header line) and waits up to 20 s. A stuck worker is killed and
   restarted; each request also has a deadline in the worker.
3. **yt-dlp binary** — last resort: `yt-dlp -g -f bestaudio/best --no-playlist
   --no-warnings`, with `--cookies <file>` for Netscape cookies or
   `--add-header Cookie: …` for a raw header line.

A failed resolution is not cached forever; errors set `state.error` and are
logged. Network access needed: HTTPS to YouTube (Lounge, Innertube,
googlevideo) and, on the LAN, TCP 8099 (`YMCR_DIAL_PORT`) for DIAL plus UDP 1900
for SSDP multicast discovery. If SSDP cannot be allowed, the TV pairing code
can be entered through YouTube's **Link with TV code** flow instead.

### Volume

The volume bar in the YouTube / YouTube Music app is the receiver volume
(`MPVPlayer.doGetVolume()` / `doSetVolume()`, sent as `OnVolumeChanged` and in
the player state).

- `YMCR_VOLUME` / `--volume` (default `100`, percent 0–100) is the starting
  volume. It is clamped, set on mpv's `volume` property and reported to the
  phone when a cast starts.
- A change from the phone (`setVolume`) is applied to mpv. With
  `YMCR_VOLUME_PERSIST` (default on) it is saved atomically in
  `<YMCR_DATA_DIR>/volume.json` as `{ level, muted, default }` and restored
  on the next session or start if `default` matches `YMCR_VOLUME`; if the
  configured default was changed, the new default is used instead (the next
  phone change records the new `default`).
- With `YMCR_VOLUME_PERSIST=0` (`--no-volume-persist`), the volume is not
  remembered: `volume.json` is ignored/removed, not written, and when the
  last sender disconnects (or the receiver restarts) the volume returns to
  `YMCR_VOLUME` (unmuted) for the next connection.
- `YMCR_VOLUME_CONTROL=0` (`--no-volume-control`) disables the phone's
  volume bar effect: `setVolume` is ignored, mpv stays at 100% unmuted, the
  receiver reports `{ level: 100, muted: false }` and echoes
  `OnVolumeChanged(100)` so the app's bar stays at max. The app still draws
  its slider; it just has no effect. `volume.json` is not read or written in
  this mode.

`initialVolume()` reads the saved volume only when persistence and control
are enabled, so a fresh launch starts at the configured default (or the
remembered level when valid).

### Account cookie (optional)

`YMCR_COOKIES` (or `--cookies`, default `<YMCR_DATA_DIR>/cookies.txt`) is
**optional** and lets the receiver resolve tracks tied to a YouTube account.
The main practical benefit is playing your **uploaded YouTube Music library**
(uploads are private videos that require the owner's account). It can also
help with other private or account-restricted videos; public tracks work
without it. Leave it unset/empty for anonymous playback.

The file can contain either:

- the contents of a Netscape-format `cookies.txt` exported from a browser
  logged into YouTube, or
- a single `Cookie: ...` header line (with or without the `Cookie:` prefix).

`parseCookieText()` parses Netscape rows (keeping non-expired `youtube.com`
and `google.com` cookies, preferring `.youtube.com` values and removing
duplicates) or validates a raw header line, rejecting non-ASCII/control
characters (such as a truncated-copy ellipsis) with a clear warning. The
parsed header is used for Innertube `account: { cookie }`; for yt-dlp the
Netscape file is passed as `cookiefile` / `--cookies` and a raw header as
`http_headers` / `--add-header`. Cookies are account credentials and expire;
keep the file private (`0600`) and re-export when playback stops working.
Logs never print cookie contents.

### End of track

At mpv `end-file` (`eof`) with a next track, `MPVPlayer` does **not** send
`PAUSED` (the phone would show "paused") or `STOPPED`:

1. `notifyExternalStateChange(LOADING)` — the Lounge wire state 3
   (buffering) at the real end position (`lastPos = duration`), which stops
   the phone's timeline at the end instead of letting it run past it.
2. `this.next()` → `Player.next()` → `Queue.next()`, which moves to the next
   video and then asks the playlist request handler for its previous/next
   videos. That is a network request to YouTube's `/next` (~1.6 s), which
   used to be the buffering gap between tracks.
3. `CachedPlaylistRequestHandler` (installed as
   `app.playlistRequestHandler`) serves that lookup from a cache warmed by
   `prefetchNext()` when the previous track started: the request is instant.
   Cache key is video id, client, playlist id, index, params and `ctt`;
   entries are consumed once and expire after 10 minutes; `reset()` clears
   the map. It wraps `DefaultPlaylistRequestHandler` (YouTube.js `/next`
   lookup).
4. The next track's URL was already appended to mpv's playlist
   (`preloadTrack()` → `loadfile <url> append`, see below), so mpv has it
   downloaded and buffered. At `eof` mpv moves to the appended entry by
   itself (`start-file` → `file-loaded`); `loadUrl()` sees the playlist's
   current entry is the preloaded one (`already on …`) and does not send
   another `loadfile`: the whole end-of-track switch is ~40–60 ms.
5. `play(nextVideo)` sends `LOADING` for the new track at position 0 and then
   `PLAYING` when mpv reports `file-loaded`.

A user pause still sends `PAUSED`; a user stop or the end of the queue (no
next and autoplay off) still sends `STOPPED`. `switching` guards the gap so a
new `play` arriving during the transition cancels the pending `next()`.

### Manual Next / Previous

For the phone's Next/Previous button (or picking a track), yt-cast-receiver's
`setPlaylist` calls `Player.stop()` and then `Player.play(newVideo)`. A normal
`stop()` would send `STOPPED` and stop mpv before the new file loads: the
`STOPPED` → `LOADING` flash plus mpv opening the stream (~0.3 s) is the
buffering gap on manual skips. `MPVPlayer.stop()` instead does a **soft
stop**: while a track is playing it waits `SOFT_STOP_MS` (150 ms) before
stopping mpv and sending `STOPPED`. If the `play()` for the new track arrives
within that window (it does, a few ms later), the pending stop is cancelled:
no `STOPPED` reaches the phone and mpv is not stopped. A real stop (nothing
follows) sends `STOPPED` and stops mpv after the same 150 ms.
(`MPVPlayer.stop()` also cancels any in-flight `loadUrl`/load waiter, and
`doStop()` stops mpv and clears the preloaded state.)

What happens on the cancelled `play()` depends on the track (see
[Preloading the next track](#preloading-the-next-track)):

- **Next** — the next track was preloaded, so `loadUrl()` sends
  `playlist-next weak`: `stop()` to `PLAYING` is ~70–120 ms (`soft stop` →
  `playing` 49–90 ms).
- **Previous**, or a track picked elsewhere in the queue — it was not
  preloaded, so `loadUrl()` falls back to `loadfile … replace`
  (~0.25–0.3 s), still without `STOPPED` and without silence.

### Preloading the next track

While a track plays, `prefetchNext()` resolves the next track's stream URL
(Innertube, or the yt-dlp worker) and `preloadTrack()` appends it to mpv's
playlist with `loadfile <url> append`. The receiver starts mpv with
`--prefetch-playlist=yes` (mpv defaults this to `no`) so mpv opens that stream
in the background, making later switching nearly instantaneous:

- **Manual Next** (`playlist-next weak`): mpv was still on the old entry
  (the soft stop left it playing), so `loadUrl()` checks the playlist's
  current entry and sends `playlist-next weak`; the old entry is removed with
  `playlist-remove 0`. mpv reports `file-loaded` ~10–15 ms later.
- **Natural end of track**: mpv auto-advances from the ended entry to the
  appended next entry by itself (`end-file eof` → `start-file` →
  `file-loaded`, ~10 ms later). `loadUrl()` asks mpv for `playlist` and sees
  the preloaded entry is already current (`already on …`); no command is
  sent and the waiting `file-loaded` is the one mpv just emitted. Measured
  43 ms `eof` → `PLAYING`. With mpv's `--gapless-audio=weak`, the preloaded
  entry continues seamlessly when the audio parameters match.
- **Something else** (user picks a track, queue changes): `loadUrl()` uses
  `loadfile … replace` (which empties mpv's playlist). Queue events
  (`playlistUpdated`, `playlistSet`, `videoSelected`, `videoRemoved`,
  `autoplayModeChange`, …) call `refreshPreload()`, which keeps the preloaded
  entry when it is the track now current (the phone picked it), otherwise
  removes it with `playlist-remove <index>` (mpv wants an index, not an entry
  id) and preloads the right next track. Only position 0 can use the
  preloaded entry; resuming mid-track uses `loadfile replace`.

Failure handling: if `loadfile … replace` or `playlist-next` fails (e.g. the
preloaded entry vanished), `loadUrl()` falls back to `loadfile replace` with
the same URL. `preloadTrack()` skips appending while another track is loading
(`loadUrl()` calls `prefetchNext()` again when done) and removes the entry it
just appended if the queue changed meanwhile. `mpvEntry` / `fileLoadedEntry`
track `start-file`/`file-loaded`/`end-file` events by playlist entry id so
replaced entries cannot be mistaken for the current track or trigger a
spurious end-of-track `next()`.

## Files and paths

There is no fixed installation directory; the project files are wherever you
clone it (`npm install` creates `node_modules` there).

| Path | Content |
|---|---|
| `bin/youtube-music-cast-receiver.js` | CLI entry (`--help`, options set `YMCR_*`) |
| `lib/receiver.js` | Receiver entry/orchestrator and library API (`start({ onState })`) |
| `lib/player.js` | `CastPlayer` playback logic (soft stop, volume, position), `MPVPlayer`/`MPDPlayer`, `createPlayer` |
| `lib/player-preload.js` | Prefetch/preload and queue-change handling (backend-neutral) |
| `lib/backends/mpv.js` | `MpvBackend`: mpv playlist/load/events over JSON IPC |
| `lib/backends/mpd.js` | `MpdBackend`: MPD playback, preload, status/idle handling |
| `lib/mpd-client.js` | Minimal MPD protocol client (`MpdClient`, quoting/parsing) |
| `lib/mpv.js` | `Mpv` persistent process and JSON IPC |
| `lib/stream-resolver.js` | Innertube + yt-dlp stream resolution, Range validation and URL cache |
| `lib/http-probe.js` | Open-ended Range + plain GET probes for player compatibility |
| `lib/ytdlp-worker.js` | Persistent yt-dlp Python worker manager |
| `lib/queue-handler.js` | Cached queue previous/next handler |
| `lib/state.js` | Atomic `state.json` writer, `state`, `writeState`, `formatCode` |
| `lib/config.js` | `YMCR_*` config, cookie parsing and volume persistence |
| `lib/yt-cast.js`, `lib/datastore.js` | `yt-cast-receiver` loader and `FileDataStore` |
| `lib/web.js`, `lib/web/status.{html,css,js}` | Built-in read-only status/pairing page, static assets and `/api/state` endpoint |
| `ytdlp-worker.py` | Persistent yt-dlp helper |
| `test/youtube-receiver.js`, `test/mpd-receiver.js`, `test/resolver.js`, `test/helpers/`, `test/web.js`, `test/worker.js`, `test/cli.js` | Receiver core orchestrators (mpv + MPD backends) with child test scripts/stubs (fake mpv / fake MPD / fake yt-dlp), stream resolver, web page, worker and CLI tests |
| `YMCR_STATE_FILE` (default `<YMCR_DATA_DIR>/state.json`) | Published state (pairing code, status, senders, track, pos/dur, error); can point at tmpfs on OpenWrt |
| `<YMCR_DATA_DIR>/datastore.json` | yt-cast-receiver session/screen identity |
| `<YMCR_DATA_DIR>/volume.json` | Remembered cast volume when persistence is on |
| `<YMCR_DATA_DIR>/cookies.txt` | Optional account cookie file (override with `YMCR_COOKIES`) |
| `YMCR_MPV_SOCK` (default under the system temp dir) | mpv JSON IPC socket, e.g. `/tmp/youtube-music-cast-receiver-mpv.sock` |

Default `YMCR_DATA_DIR` is
`$XDG_DATA_HOME/youtube-music-cast-receiver` (usually
`~/.local/share/youtube-music-cast-receiver`). `--mpv-sock` and
`YMCR_MPV_SOCK` default to a temp path; `--data-dir` and `--mpv-sock` are
resolved to absolute paths by the CLI.

## Configuration and integration

The generic receiver reads the `YMCR_*` environment variables below; every
CLI option in `bin/youtube-music-cast-receiver.js` sets the corresponding
variable before loading the core:

| Variable | Default | Meaning |
|---|---|---|
| `YMCR_BACKEND` | `auto` | Playback backend: `auto` (mpv if installed, else mpd), `mpd` or `mpv` |
| `YMCR_NAME` | `YouTube Music Cast` | Advertised name in the Cast list |
| `YMCR_DATA_DIR` | `$XDG_DATA_HOME/youtube-music-cast-receiver` | State/datastore/volume/cookie directory |
| `YMCR_STATE_FILE` | `<YMCR_DATA_DIR>/state.json` | Published state JSON path |
| `YMCR_AUDIO_DEVICE` | empty | mpv only: `--audio-device` value; empty = system default PulseAudio/PipeWire/ALSA sink |
| `YMCR_MPD_SOCKET` | auto (`/run/mpd/socket`, `/var/run/mpd/socket`) | MPD Unix socket (else TCP host/port) |
| `YMCR_MPD_HOST` | `127.0.0.1` | MPD TCP host |
| `YMCR_MPD_PORT` | `6600` | MPD TCP port |
| `YMCR_MPD_PASSWORD` | empty | MPD password |
| `YMCR_DIAL_PORT` | `8099` | DIAL/SSDP port |
| `YMCR_VOLUME` | `100` | Initial cast volume percentage (0–100) |
| `YMCR_VOLUME_PERSIST` | `1` | `0` = return to `YMCR_VOLUME` on every reconnect |
| `YMCR_VOLUME_CONTROL` | `1` | `0` = ignore phone volume bar, stay at 100% |
| `YMCR_COOKIES` | `<YMCR_DATA_DIR>/cookies.txt` | Optional account cookie file |
| `YMCR_MPV_SOCK` | temp dir path | mpv JSON IPC socket |
| `YMCR_YTDLP` | `yt-dlp` | yt-dlp binary |
| `YMCR_YTDLP_WORKER` | bundled `ytdlp-worker.py` | Persistent Python worker |
| `YMCR_YTDLP_PY` | empty | Extra `PYTHONPATH` for the worker's `yt_dlp` |
| `YMCR_LOG_LEVEL` | `info` | yt-cast-receiver log level |
| `YMCR_WEB_HOST` | `127.0.0.1` | Status/pairing page bind address (`0.0.0.0` for LAN access) |
| `YMCR_WEB_PORT` | `8787` | Status/pairing page port (`0` disables the page) |

The library API is:

```js
const receiver = require('./lib/receiver.js');
receiver.start({
  onState: state => { /* same fields as state.json, called after each write */ }
}).catch(e => { /* startup failure */ });
```

`state` fields: `code` (formatted pairing code or null), `updated` (epoch ms),
`status` (`running`, `playing`, `paused`, `loading`, `idle`/`stopped`,
`error`), `senders` (connected sender names), `track` (`{ id, title, artist }`
or null), `pos`, `dur`, `error`, `name`. `formatCode()`, `parseVolume()` and
`parseCookieText()` are exported for integrations and tests.

The RoomCurve OS add-on (`roomcurve-os-youtube-music-cast-receiver`)
demonstrates the integration: it fetches this project, runs the wrapper with
`YMCR_AUDIO_DEVICE=pulse/roomcurve` and an `onState` hook that writes a generic
RoomCurve receiver add-on JSON (`receivers/youtube-music.json`).

## Tests

`npm test` runs:

- `node test/youtube-receiver.js` — sets up an isolated stub `yt-cast-receiver`,
  fake mpv JSON IPC and fake yt-dlp, then runs the child checks in
  `test/helpers/`: pairing-code format, end-of-track sequence (`LOADING` at
  `pos == dur`, no `PAUSED`/`STOPPED`, next track at 0), user pause/stop and
  end-of-queue behaviour, preload/append/playlist-next, queue cache hits,
  volume defaults/persistence/control and `volume.json`, cookie parsing and
  state file writes.
- `node test/mpd-receiver.js` — same core checks against the real `MPDPlayer`
  and a fake MPD protocol server over a Unix socket: preload/auto-advance,
  pause/seek/stop, volume/mute, queue ownership and graceful close without
  killing MPD.
- `node test/resolver.js` — open-ended Range probe (206 accepted, 403
  rejected) and forced yt-dlp resolution with cache reuse.
- `node test/web.js` — status/pairing page (`/`) and `/api/state`, headers,
  method restrictions, 404 and disabled-port mode.
- `node test/worker.js` — early-exiting yt-dlp worker and late stdin writes fail
  gracefully without an unhandled EPIPE.
- `node test/cli.js` — `--help`, `--version`, unknown options, backend and
  MPD option validation, default backend `auto` (mpv when installed, else
  MPD).

## Caveats

- **Session identity**: the Lounge session uses `screenIdSecret`; the pinned
  `yt-cast-receiver` fork is needed until upstream PR #13 is merged. Keep the
  dependency pin updated in `package.json` when switching.
- **yt-dlp** must be recent: old distro packages can be refused by YouTube;
  install a current release or point `YMCR_YTDLP`/`YMCR_YTDLP_PY` at one.
- **Network**: HTTPS access to YouTube (Lounge, Innertube, googlevideo CDNs)
  is required. On the LAN, allow TCP 8099 (or the configured
  `YMCR_DIAL_PORT`) for DIAL and UDP 1900 for SSDP discovery; keep the
  receiver off the public internet.
- **One cast at a time**: DIAL advertises a single device name on port 8099;
  do not run a second receiver on the same host with the same port.
- **OpenWrt**: use `mpd-full` with FFmpeg/Opus/AAC decoders, Node.js >= 20,
  Python/yt-dlp, CA certificates and NTP; ship prebuilt `node_modules`. The
  receiver owns MPD's queue/volume while active; run a dedicated MPD instance
  if MPD is shared with other clients. Point `YMCR_STATE_FILE` at tmpfs to
  avoid frequent status-file writes on flash. Allow TCP 8099 and UDP 1900 on
  the LAN; Wi-Fi multicast isolation can break SSDP discovery (use the TV
  code then).
- **Audio device**: with no `YMCR_AUDIO_DEVICE`, mpv follows the system
  default PulseAudio/PipeWire sink; if the desktop changes the default sink,
  the receiver follows it. Set `YMCR_AUDIO_DEVICE=pulse/<sink>` (or another
  mpv device) for a fixed output.
- **Web page exposure**: the status/pairing page is read-only (pairing code,
  status, senders, track, error; no secrets other than the TV code). It binds
  to `127.0.0.1` by default; with `YMCR_WEB_HOST=0.0.0.0` anyone on the LAN
  can view the code. Set `YMCR_WEB_PORT=0` to disable it (e.g. when another UI
  already shows the state, as with the RoomCurve OS add-on).
- **Unofficial protocol**: YouTube Lounge/Innertube/yt-dlp can change or
  break without notice and may conflict with YouTube's terms of service; this
  is not an official Google/YouTube product.
