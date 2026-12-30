'use strict';
const net = require('net');

/* ---------- minimal MPD protocol client ----------
   MPD speaks a line-based protocol over a Unix socket or TCP. Only one
   command may be in flight per connection, so commands are serialized in a
   promise chain. `idle` blocks the connection until something changes, so
   the playback backend uses a second MpdClient for idle notifications. */

const DEFAULT_COMMAND_TIMEOUT_MS = 20000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;

// MPD arguments are separated by whitespace; values with spaces, quotes or
// backslashes must be wrapped in double quotes (with \" and \\ escapes).
function quoteArg(value) {
  const s = String(value);
  if (s !== '' && !/[\s"\\]/.test(s)) return s;
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function formatCommand(args) {
  return args.map((a, i) => (i === 0 ? String(a) : quoteArg(a))).join(' ');
}

// Single-value MPD responses are `Key: value` lines (status, currentsong,
// addid, ...). Later duplicate keys overwrite earlier ones, which is fine for
// those commands.
function toObject(lines) {
  const out = {};
  for (const line of lines || []) {
    const i = line.indexOf(': ');
    if (i < 0) continue;
    out[line.slice(0, i)] = line.slice(i + 2);
  }
  return out;
}

// `playlistinfo` returns one block per song, each starting with `file:`.
function toSongList(lines) {
  const songs = [];
  let cur = null;
  for (const line of lines || []) {
    const i = line.indexOf(': ');
    if (i < 0) continue;
    const key = line.slice(0, i), value = line.slice(i + 2);
    if (key === 'file') { cur = { file: value }; songs.push(cur); }
    else if (cur) cur[key] = value;
  }
  return songs;
}

class MpdClient {
  constructor(opts) {
    this.opts = opts || {};
    this.sock = null;
    this.connecting = null;
    this.chain = Promise.resolve();
    this.closed = false;
  }

  _openSocket() {
    return new Promise((resolve, reject) => {
      const sock = this.opts.socket
        ? net.createConnection({ path: this.opts.socket })
        : net.createConnection({ host: this.opts.host, port: this.opts.port });
      const timer = setTimeout(() => {
        cleanup();
        try { sock.destroy(); } catch (e) {}
        reject(new Error('MPD connection timeout'));
      }, this.opts.connectTimeout || DEFAULT_CONNECT_TIMEOUT_MS);
      const cleanup = () => {
        clearTimeout(timer);
        sock.removeListener('connect', onConnect);
        sock.removeListener('error', onError);
      };
      const onConnect = () => { cleanup(); resolve(sock); };
      const onError = e => {
        cleanup();
        try { sock.destroy(); } catch (x) {}
        reject(e);
      };
      sock.once('connect', onConnect);
      sock.once('error', onError);
    });
  }

  // Send one command and collect response lines until `OK` or `ACK`.
  // timeoutMs <= 0 disables the timeout (used for `idle`).
  _requestOn(sock, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      let buf = '';
      let done = false;
      let timer = null;
      const lines = [];
      const cleanup = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        sock.removeListener('data', onData);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
      };
      const finish = (err, value) => {
        cleanup();
        if (err) reject(err); else resolve(value);
      };
      const onData = data => {
        buf += data.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          let line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line === 'OK') { finish(null, lines); return; }
          if (line.startsWith('ACK')) {
            const msg = line.replace(/^ACK\s*(?:\[\d+@\d+\]\s*)?(?:\{[^}]*\}\s*)?/, '') || line;
            finish(new Error(msg));
            return;
          }
          if (line) lines.push(line);
        }
      };
      const onError = e => finish(e);
      const onClose = () => finish(new Error('MPD connection closed'));
      sock.on('data', onData);
      sock.once('error', onError);
      sock.once('close', onClose);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new Error('MPD command timeout'));
          try { sock.destroy(); } catch (e) {}
        }, timeoutMs);
      }
      try { sock.write(formatCommand(args) + '\n'); } catch (e) { finish(e); }
    });
  }

  async _ensureSocket() {
    if (this.closed) throw new Error('MPD client closed');
    if (this.sock && !this.sock.destroyed && this.sock.writable) return this.sock;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const sock = await this._openSocket();
      sock.on('error', () => {});
      sock.on('close', () => { if (this.sock === sock) this.sock = null; });
      if (this.opts.password) {
        try {
          await this._requestOn(sock, ['password', this.opts.password], DEFAULT_CONNECT_TIMEOUT_MS);
        } catch (e) {
          try { sock.destroy(); } catch (x) {}
          throw new Error('MPD authentication failed: ' + (e.message || e));
        }
      }
      if (this.closed) {
        try { sock.destroy(); } catch (e) {}
        throw new Error('MPD client closed');
      }
      this.sock = sock;
      return sock;
    })();
    try { return await this.connecting; } finally { this.connecting = null; }
  }

  async _command(args) {
    const sock = await this._ensureSocket();
    const timeoutMs = this.opts.timeoutMs == null ? DEFAULT_COMMAND_TIMEOUT_MS : this.opts.timeoutMs;
    return this._requestOn(sock, args, timeoutMs);
  }

  cmd(...args) {
    // Serialize commands: each waits for the previous one, even after errors.
    const run = () => this._command(args);
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  connect() {
    return this._ensureSocket();
  }

  // Drop the current socket (if any) so the next command reconnects.
  reset() {
    if (this.sock) {
      try { this.sock.destroy(); } catch (e) {}
      this.sock = null;
    }
  }

  close() {
    this.closed = true;
    this.reset();
  }
}

module.exports = { MpdClient, quoteArg, formatCommand, toObject, toSongList };
