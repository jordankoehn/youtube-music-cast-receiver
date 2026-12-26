'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const bin = path.join(__dirname, '..', 'bin', 'youtube-music-cast-receiver.js');

let r = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
assert.equal(r.status, 0);
assert.match(r.stdout, /--audio-device/);
assert.match(r.stdout, /--data-dir/);
assert.match(r.stdout, /--web-port/);
assert.match(r.stdout, /--audio-device/);

r = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
assert.equal(r.status, 0);
assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+/);

r = spawnSync(process.execPath, [bin, '--bogus'], { encoding: 'utf8' });
assert.equal(r.status, 2);
assert.match(r.stderr, /unknown option/);
console.log('cli: PASS');
