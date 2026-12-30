'use strict';
// Fake MPD server speaking enough of the MPD protocol for the receiver tests.
// Usage: node fake-mpd.js /path/to/socket
const fs = require('fs');
const net = require('net');

const sockPath = process.argv[2];
try { fs.unlinkSync(sockPath); } catch (e) {}

let nextId = 1;
const queue = [];
let currentIndex = -1;
let state = 'stop';
let elapsed = 0;
let duration = 2;
let timer = null;
let options = { repeat: 0, random: 0, single: 0, consume: 0, crossfade: 0 };
let volume = 100;
const waiters = [];

function logCmd(args) {
  if (!process.env.FAKE_MPD_LOG) return;
  try { fs.appendFileSync(process.env.FAKE_MPD_LOG, JSON.stringify(args) + '\n'); } catch (e) {}
}
function current() { return currentIndex >= 0 && currentIndex < queue.length ? queue[currentIndex] : null; }
function parseArgs(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    if (line[i] === '"') {
      i++;
      let s = '';
      while (i < line.length && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < line.length) { i++; s += line[i++]; }
        else s += line[i++];
      }
      if (line[i] === '"') i++;
      out.push(s);
    } else {
      let j = i;
      while (j < line.length && !/\s/.test(line[j])) j++;
      out.push(line.slice(i, j));
      i = j;
    }
  }
  return out;
}
function emitPlayer() {
  while (waiters.length) {
    const w = waiters.shift();
    try { w.sock.write('changed: player\nOK\n'); } catch (e) {}
  }
}
function startTimer() {
  if (timer) return;
  timer = setInterval(() => {
    if (state !== 'play' || currentIndex < 0) return;
    elapsed += 0.25;
    if (elapsed >= duration) finishSong();
  }, 50);
}
function stopTimer() { if (timer) { clearInterval(timer); timer = null; } }
function finishSong() {
  if (currentIndex + 1 < queue.length) {
    currentIndex++;
    elapsed = 0;
    state = 'play';
    startTimer();
  } else {
    stopTimer();
    state = 'stop';
    elapsed = 0;
  }
  emitPlayer();
}
function statusLines() {
  const lines = [
    'volume: ' + volume,
    'repeat: ' + options.repeat,
    'random: ' + options.random,
    'single: ' + options.single,
    'consume: ' + options.consume,
    'crossfade: ' + options.crossfade,
    'state: ' + state,
    'playlistlength: ' + queue.length
  ];
  const cur = current();
  if (cur) {
    lines.push('song: ' + currentIndex);
    lines.push('songid: ' + cur.id);
    lines.push('elapsed: ' + elapsed.toFixed(3));
    lines.push('duration: ' + duration.toFixed(3));
    lines.push('time: ' + Math.floor(elapsed) + ':' + Math.floor(duration));
    if (state === 'play' || state === 'pause') lines.push('audio: 44100:16:2');
  }
  return lines;
}
function ok(sock, lines) {
  sock.write((lines && lines.length ? lines.join('\n') + '\n' : '') + 'OK\n');
}
function ack(sock, cmd, msg) {
  sock.write(`ACK [5@0] {${cmd}} ${msg}\n`);
}
function findIndex(id) {
  const n = Number(id);
  return queue.findIndex(s => s.id === n);
}
function handle(sock, line) {
  const args = parseArgs(line);
  if (!args.length) return;
  logCmd(args);
  const cmd = args[0];
  if (cmd === 'idle') {
    waiters.push({ sock });
    return;
  }
  if (cmd === 'noidle') { ok(sock); return; }
  if (cmd === 'password') { ok(sock); return; }
  if (cmd === 'status') { ok(sock, statusLines()); return; }
  if (cmd === 'currentsong') {
    const cur = current();
    if (!cur) { ok(sock); return; }
    ok(sock, ['file: ' + cur.url, 'Id: ' + cur.id, 'Pos: ' + currentIndex, 'Time: ' + duration, 'duration: ' + duration.toFixed(3)]);
    return;
  }
  if (cmd === 'playlistinfo') {
    const lines = [];
    queue.forEach((s, i) => {
      lines.push('file: ' + s.url, 'Id: ' + s.id, 'Pos: ' + i, 'Time: ' + duration, 'duration: ' + duration.toFixed(3));
    });
    ok(sock, lines);
    return;
  }
  if (cmd === 'addid') {
    const url = args[1];
    if (!url) { ack(sock, cmd, 'Missing argument'); return; }
    const id = nextId++;
    queue.push({ id, url });
    ok(sock, ['Id: ' + id]);
    return;
  }
  if (cmd === 'clear') {
    stopTimer();
    queue.length = 0;
    currentIndex = -1;
    state = 'stop';
    elapsed = 0;
    ok(sock);
    emitPlayer();
    return;
  }
  if (cmd === 'playid') {
    const i = findIndex(args[1]);
    if (i < 0) { ack(sock, cmd, 'No such song'); return; }
    currentIndex = i;
    elapsed = 0;
    state = 'play';
    startTimer();
    ok(sock);
    emitPlayer();
    return;
  }
  if (cmd === 'stop') {
    stopTimer();
    state = 'stop';
    elapsed = 0;
    ok(sock);
    emitPlayer();
    return;
  }
  if (cmd === 'pause') {
    const want = args[1] === '1' || args[1] === '1.0' ? 'pause' : 'play';
    const cur = current();
    if (!cur || state === 'stop') { ack(sock, cmd, 'Not playing'); return; }
    if (want === 'pause') {
      if (state === 'play') { state = 'pause'; stopTimer(); }
    } else {
      if (state === 'pause') { state = 'play'; startTimer(); }
    }
    ok(sock);
    emitPlayer();
    return;
  }
  if (cmd === 'seekcur') {
    const cur = current();
    const pos = Number(args[1]);
    if (!cur || state === 'stop' || !Number.isFinite(pos)) { ack(sock, cmd, 'Not seekable'); return; }
    elapsed = Math.max(0, Math.min(duration, pos));
    ok(sock);
    return;
  }
  if (cmd === 'seekid') {
    const i = findIndex(args[1]);
    const pos = Number(args[2]);
    if (i !== currentIndex || !Number.isFinite(pos)) { ack(sock, cmd, 'No such song'); return; }
    elapsed = Math.max(0, Math.min(duration, pos));
    ok(sock);
    return;
  }
  if (cmd === 'deleteid') {
    const i = findIndex(args[1]);
    if (i < 0) { ack(sock, cmd, 'No such song'); return; }
    queue.splice(i, 1);
    if (i < currentIndex) currentIndex--;
    else if (i === currentIndex) {
      stopTimer();
      state = 'stop';
      elapsed = 0;
      currentIndex = Math.min(currentIndex, queue.length - 1);
      if (currentIndex < 0) currentIndex = -1;
      emitPlayer();
    }
    ok(sock);
    return;
  }
  if (cmd === 'setvol') {
    const v = Number(args[1]);
    if (!Number.isFinite(v)) { ack(sock, cmd, 'Invalid argument'); return; }
    volume = Math.max(0, Math.min(100, Math.round(v)));
    ok(sock);
    return;
  }
  if (cmd === 'next') {
    if (currentIndex + 1 >= queue.length) { ack(sock, cmd, 'No next song'); return; }
    currentIndex++;
    elapsed = 0;
    state = 'play';
    startTimer();
    ok(sock);
    emitPlayer();
    return;
  }
  if (Object.prototype.hasOwnProperty.call(options, cmd)) {
    options[cmd] = args[1] || '0';
    ok(sock);
    return;
  }
  ack(sock, cmd, 'Unknown command');
}

const srv = net.createServer(sock => {
  let buf = '';
  sock.on('data', d => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      handle(sock, line);
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => {
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].sock === sock) waiters.splice(i, 1);
  });
});
srv.listen(sockPath);
process.on('SIGTERM', () => { try { srv.close(); } catch (e) {} try { fs.unlinkSync(sockPath); } catch (e) {} process.exit(0); });
process.on('SIGINT', () => { try { srv.close(); } catch (e) {} try { fs.unlinkSync(sockPath); } catch (e) {} process.exit(0); });
