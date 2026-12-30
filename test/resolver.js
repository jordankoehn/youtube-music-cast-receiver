'use strict';
// Stream resolver tests: forceYtDlp bypasses Innertube and caches the result.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { probeOpenRange, probePlainGet, probePlayable } = require('../lib/http-probe.js');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytrec-resolver-'));
const libDir = path.join(dir, 'lib');
fs.mkdirSync(libDir);
for (const file of ['stream-resolver.js', 'http-probe.js', 'config.js', 'log.js', 'ytdlp-worker.js']) {
  fs.copyFileSync(path.join(root, 'lib', file), path.join(libDir, file));
}

// If forceYtDlp ever calls Innertube, this stub fails loudly.
const ytSupport = path.join(dir, 'node_modules', 'volumio-yt-support');
fs.mkdirSync(ytSupport, { recursive: true });
fs.writeFileSync(path.join(ytSupport, 'package.json'), JSON.stringify({ name: 'volumio-yt-support', main: 'index.js' }));
fs.writeFileSync(path.join(ytSupport, 'index.js'), `
module.exports = { InnertubeFactory: { async getWrappedInstance() { throw new Error('Innertube should not be called'); } } };
`);

const countFile = path.join(dir, 'ytdlp-calls');
const fakeYtDlp = path.join(dir, 'yt-dlp');
fs.writeFileSync(fakeYtDlp, `#!/bin/sh\necho x >> "${countFile}"\necho "http://127.0.0.1/fake-audio"\n`, { mode: 0o755 });

function testRangeProbe() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const openRange = req.headers.range === 'bytes=0-';
      const ok = req.url === '/ok' || (req.url === '/range-only' && openRange);
      res.writeHead(ok ? (openRange ? 206 : 200) : 403, { 'Content-Type': 'audio/webm' });
      res.end();
    });
    server.listen(0, '127.0.0.1', async () => {
      try {
        const port = server.address().port;
        assert.equal(await probeOpenRange(`http://127.0.0.1:${port}/ok`), true, 'open range accepted');
        assert.equal(await probePlainGet(`http://127.0.0.1:${port}/ok`), true, 'plain GET accepted');
        assert.equal(await probePlayable(`http://127.0.0.1:${port}/ok`), true, 'both accepted');
        assert.equal(await probePlayable(`http://127.0.0.1:${port}/range-only`), false, 'plain GET rejection detected');
        assert.equal(await probeOpenRange(`http://127.0.0.1:${port}/blocked`), false, '403 rejected');
        resolve();
      } catch (e) { reject(e); } finally { server.close(); }
    });
  });
}

(async () => {
  await testRangeProbe();
  const probe = path.join(dir, 'probe.js');
  fs.writeFileSync(probe, `
  'use strict';
  const { makeLoader } = require(${JSON.stringify(path.join(libDir, 'stream-resolver.js'))});
  (async () => {
    const resolve = makeLoader();
    const video = { id: 'kidTrack', client: { key: 'YTMUSIC' }, context: { ctt: 'phone-token' } };
    const url = await resolve(video, true, { forceYtDlp: true });
    if (url !== 'http://127.0.0.1/fake-audio') throw new Error('unexpected URL: ' + url);
    const cached = await resolve(video);
    if (cached !== url) throw new Error('cached URL not reused: ' + cached);
    process.exit(0);
  })().catch(e => { console.error(e); process.exit(1); });
  `);

  const r = spawnSync(process.execPath, [probe], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_PATH: path.join(dir, 'node_modules'),
      YMCR_YTDLP: fakeYtDlp,
      YMCR_YTDLP_WORKER: path.join(dir, 'nonexistent.py'),
      YMCR_YTDLP_PY: '',
      YMCR_DATA_DIR: path.join(dir, 'data')
    }
  });
  const calls = fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  assert.equal(r.status, 0, (r.stderr || r.stdout || '').trim());
  assert.equal(calls, 1, 'yt-dlp called exactly once (cached on the second resolve)');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  console.log('resolver: PASS');
})().catch(e => {
  console.error(e);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (x) {}
  process.exit(1);
});
