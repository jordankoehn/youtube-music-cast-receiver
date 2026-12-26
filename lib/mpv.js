'use strict';
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');
const { MPV_SOCK, AUDIO_DEVICE } = require('./config.js');
const { log, delay } = require('./log.js');

/* ---------- mpv: persistent process, JSON IPC over a Unix socket ---------- */
class Mpv {
  constructor() { this.proc = null; this.sock = null; this.buf = ''; this.seq = 0; this.pending = new Map(); this.onEvent = () => {}; try { fs.unlinkSync(MPV_SOCK); } catch (e) {} }
  async start() {
    if (this.proc && this.proc.exitCode === null) return;
    // Best-effort gapless playback for consecutive streams with compatible
    // audio parameters (mpv falls back cleanly when formats differ).
    const args = ['--no-video', '--idle=yes', '--no-terminal', '--audio-display=no', '--ytdl=no', '--gapless-audio=weak'];
    if (AUDIO_DEVICE) args.push('--audio-device=' + AUDIO_DEVICE);
    args.push('--input-ipc-server=' + MPV_SOCK, '--cache=yes', '--demuxer-max-bytes=64MiB');
    this.proc = spawn('mpv', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc.stderr.on('data', d => { const l = String(d).trim(); if (l && !/pw\.conf|PipeWire/i.test(l)) log('[mpv]', l); });
    this.proc.on('exit', (c, s) => { log('[mpv] exit', c, s); this.proc = null; for (const p of this.pending.values()) p.reject(new Error('mpv exited')); this.pending.clear(); if (this.sock) { try { this.sock.destroy(); } catch (e) {} this.sock = null; } });
    for (let i = 0; i < 300; i++) {
      try { this.sock = net.createConnection(MPV_SOCK); await new Promise((res, rej) => { this.sock.once('connect', res); this.sock.once('error', rej); }); this.attach(); return; }
      catch (e) { try { this.sock && this.sock.destroy(); } catch (x) {} this.sock = null; if (!this.proc) throw new Error('mpv failed to start'); await delay(100); }
    }
    throw new Error('mpv IPC socket unavailable');
  }
  attach() {
    const s = this.sock; this.buf = '';
    s.on('data', d => {
      this.buf += d.toString(); let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); let m;
        try { m = JSON.parse(line); } catch (e) { continue; }
        if (m.request_id != null && this.pending.has(m.request_id)) {
          const p = this.pending.get(m.request_id); this.pending.delete(m.request_id);
          if (m.error && m.error !== 'success') p.reject(new Error(m.error)); else p.resolve(m.data);
        } else if (m.event) { try { this.onEvent(m); } catch (e) {} }
      }
    });
    s.on('error', () => {}); s.on('close', () => { if (this.sock === s) this.sock = null; });
  }
  async cmd(command, ...args) {
    await this.start();
    return new Promise((resolve, reject) => {
      const id = ++this.seq; this.pending.set(id, { resolve, reject });
      this.sock.write(JSON.stringify({ command: [command, ...args], request_id: id }) + '\n');
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); log('[ipc] timeout', id, command); reject(new Error('mpv timeout ' + command)); } }, 20000);
    });
  }
  async kill() { try { this.sock && this.sock.destroy(); } catch (e) {} this.sock = null; if (this.proc && this.proc.exitCode === null) this.proc.kill('SIGTERM'); this.proc = null; }
}

module.exports = { Mpv };
