'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const bin = path.join(__dirname, '..', 'bin', 'youtube-music-cast-receiver.js');

let r = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
assert.equal(r.status, 0);
assert.match(r.stdout, /--audio-device/);
assert.match(r.stdout, /--data-dir/);
assert.match(r.stdout, /--web-port/);
assert.match(r.stdout, /--audio-device/);
assert.match(r.stdout, /--backend/);
assert.match(r.stdout, /--mpd-socket/);
assert.match(r.stdout, /--mpd-host/);
assert.match(r.stdout, /--state-file/);

r = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
assert.equal(r.status, 0);
assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+/);

r = spawnSync(process.execPath, [bin, '--bogus'], { encoding: 'utf8' });
assert.equal(r.status, 2);
assert.match(r.stderr, /unknown option/);

r = spawnSync(process.execPath, [bin, '--backend', 'bogus'], { encoding: 'utf8' });
assert.equal(r.status, 2);
assert.match(r.stderr, /invalid backend/);

// Default backend is auto: mpv when installed, MPD otherwise (OpenWrt).
const cfgPath = path.join(__dirname, '..', 'lib', 'config.js');
const env = { ...process.env };
delete env.YMCR_BACKEND;
delete env.YMCR_MPD_SOCKET;
r = spawnSync(process.execPath, ['-e', `const c=require(${JSON.stringify(cfgPath)}); process.stdout.write(JSON.stringify({backend:c.BACKEND,backends:c.BACKENDS,host:c.MPD_HOST,port:c.MPD_PORT}))`], { encoding: 'utf8', env });
assert.equal(r.status, 0, r.stderr);
const def = JSON.parse(r.stdout);
assert.equal(def.backend, 'auto');
assert.deepEqual(def.backends, ['auto', 'mpd', 'mpv']);
assert.equal(def.host, '127.0.0.1');
assert.equal(def.port, 6600);

// auto picks mpv if an executable mpv is on PATH, else MPD.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ymcr-backend-'));
const withMpv = path.join(tmp, 'with-mpv');
const noMpv = path.join(tmp, 'no-mpv');
fs.mkdirSync(withMpv); fs.mkdirSync(noMpv);
fs.writeFileSync(path.join(withMpv, 'mpv'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const check = (pathValue, name) => {
  const e = { ...env, PATH: pathValue };
  const res = spawnSync(process.execPath, ['-e', `const c=require(${JSON.stringify(cfgPath)}); process.stdout.write(c.resolveBackend(${JSON.stringify(name)}))`], { encoding: 'utf8', env: e });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
};
assert.equal(check(withMpv, 'auto'), 'mpv');
assert.equal(check(noMpv, 'auto'), 'mpd');
assert.equal(check(withMpv, 'mpd'), 'mpd');
assert.equal(check(noMpv, 'mpv'), 'mpv');
fs.rmSync(tmp, { recursive: true, force: true });
console.log('cli: PASS');
