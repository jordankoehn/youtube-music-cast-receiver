'use strict';
// Regression tests for the yt-dlp worker: an early-exiting worker and a late
// write to its closed stdin must fail gracefully instead of crashing Node.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-worker-'));
const idle = path.join(dir, 'idle.py');
fs.writeFileSync(idle, 'import time\ntime.sleep(30)\n');
const fatal = path.join(dir, 'fatal.py');
fs.writeFileSync(fatal, 'import sys\nsys.stdout.write(\'{"fatal":"missing yt_dlp"}\\n\')\nsys.stdout.flush()\nsys.exit(1)\n');

const { YtDlpWorker } = require('../lib/ytdlp-worker.js');

(async () => {
  process.env.YMCR_YTDLP_WORKER = idle;
  const worker = new YtDlpWorker();
  assert.equal(await worker.warmup(), true);
  const stdin = worker.proc.stdin;
  worker.proc.kill('SIGKILL');
  await new Promise(r => setTimeout(r, 100));
  stdin.write(JSON.stringify({ warmup: true }) + '\n');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(worker.ready, false);

  process.env.YMCR_YTDLP_WORKER = fatal;
  const failing = new YtDlpWorker();
  assert.equal(await failing.warmup(), false);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await failing.resolve('missing'), null);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('worker: PASS');
})().catch(e => {
  console.error(e);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (x) {}
  process.exit(1);
});
