'use strict';
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');
const { MPV_SOCK, AUDIO_DEVICE } = require('./config.js');
const { log, delay } = require('./log.js');

const IPC_CONNECT_ATTEMPTS = 300;
const IPC_CONNECT_DELAY_MS = 100;
const IPC_COMMAND_TIMEOUT_MS = 20000;

/* ---------- mpv: persistent process, JSON IPC over a Unix socket ---------- */
class Mpv {
  constructor() {
    this.proc = null;
    this.sock = null;
    this.seq = 0;
    this.pending = new Map();
    this.onEvent = () => {};
    try { fs.unlinkSync(MPV_SOCK); } catch (e) {}
  }

  _args() {
    // --gapless-audio=weak: best-effort gapless playback for consecutive
    //   streams with compatible audio parameters (mpv falls back cleanly when
    //   formats differ).
    // --prefetch-playlist=yes: mpv defaults this to no; without it, an entry
    //   appended with `loadfile ... append` is not opened until it starts.
    const args = [
      '--no-video', '--idle=yes', '--no-terminal', '--audio-display=no',
      '--ytdl=no', '--gapless-audio=weak', '--prefetch-playlist=yes',
      '--input-ipc-server=' + MPV_SOCK, '--cache=yes', '--demuxer-max-bytes=64MiB'
    ];
    if (AUDIO_DEVICE) args.push('--audio-device=' + AUDIO_DEVICE);
    return args;
  }

  _onExit(code, signal) {
    log('[mpv] exit', code, signal);
    this.proc = null;
    for (const p of this.pending.values()) p.reject(new Error('mpv exited'));
    this.pending.clear();
    if (this.sock) {
      try { this.sock.destroy(); } catch (e) {}
      this.sock = null;
    }
  }

  async start() {
    if (this.proc && this.proc.exitCode === null) return;
    this.proc = spawn('mpv', this._args(), { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc.stderr.on('data', data => {
      const line = String(data).trim();
      if (line && !/pw\.conf|PipeWire/i.test(line)) log('[mpv]', line);
    });
    this.proc.on('exit', (code, signal) => this._onExit(code, signal));
    for (let i = 0; i < IPC_CONNECT_ATTEMPTS; i++) {
      try {
        this.sock = net.createConnection(MPV_SOCK);
        await new Promise((resolve, reject) => {
          this.sock.once('connect', resolve);
          this.sock.once('error', reject);
        });
        this._attach();
        return;
      } catch (e) {
        try { if (this.sock) this.sock.destroy(); } catch (x) {}
        this.sock = null;
        if (!this.proc) throw new Error('mpv failed to start');
        await delay(IPC_CONNECT_DELAY_MS);
      }
    }
    throw new Error('mpv IPC socket unavailable');
  }

  _attach() {
    const sock = this.sock;
    let buf = '';
    sock.on('data', data => {
      buf += data.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (msg.request_id != null && this.pending.has(msg.request_id)) {
          const pending = this.pending.get(msg.request_id);
          this.pending.delete(msg.request_id);
          if (msg.error && msg.error !== 'success') pending.reject(new Error(msg.error));
          else pending.resolve(msg.data);
        } else if (msg.event) {
          try { this.onEvent(msg); } catch (e) {}
        }
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => { if (this.sock === sock) this.sock = null; });
  }

  async cmd(command, ...args) {
    await this.start();
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        log('[ipc] timeout', id, command);
        reject(new Error('mpv timeout ' + command));
      }, IPC_COMMAND_TIMEOUT_MS);
      const settle = (fn, value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.pending.set(id, {
        resolve: value => settle(resolve, value),
        reject: err => settle(reject, err)
      });
      this.sock.write(JSON.stringify({ command: [command, ...args], request_id: id }) + '\n');
    });
  }

  async kill() {
    try { if (this.sock) this.sock.destroy(); } catch (e) {}
    this.sock = null;
    if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGTERM');
    this.proc = null;
  }
}

module.exports = { Mpv };
