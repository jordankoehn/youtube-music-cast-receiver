'use strict';
const assert = require('node:assert/strict');
const net = require('node:net');
const { startWebServer, PAGE } = require('../lib/web.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

(async () => {
  const state = { name: 'Living Room', code: '123 456 789 012', status: 'running', senders: ['Phone'], track: null, error: null, updated: 1 };
  const port = await freePort();
  const web = await startWebServer({ state, host: '127.0.0.1', port });
  assert.ok(web && web.url.startsWith('http://127.0.0.1:'));
  try {
    let r = await fetch(web.url);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /YouTube Music Cast Receiver/);
    assert.match(html, /href="\/status\.css"/);
    assert.match(html, /src="\/status\.js"/);
    assert.match(r.headers.get('content-security-policy') || '', /default-src 'none'/);
    assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/);
    assert.match(PAGE, /Enter TV code/);

    let asset = await fetch(web.url + 'status.css');
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') || '', /text\/css/);
    assert.match(await asset.text(), /--bg/);
    asset = await fetch(web.url + 'status.js');
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') || '', /javascript/);
    assert.match(await asset.text(), /\/api\/state/);

    r = await fetch(web.url + 'api/state');
    assert.equal(r.status, 200);
    let st = await r.json();
    assert.equal(st.name, 'Living Room');
    assert.equal(st.code, '123 456 789 012');
    assert.equal(st.status, 'running');
    assert.deepEqual(st.senders, ['Phone']);

    state.status = 'playing'; state.track = { title: 'Song', artist: 'Artist' }; state.updated = 2;
    st = await (await fetch(web.url + 'api/state')).json();
    assert.equal(st.status, 'playing');
    assert.deepEqual(st.track, { title: 'Song', artist: 'Artist' });

    r = await fetch(web.url + 'nope'); assert.equal(r.status, 404);
    r = await fetch(web.url + 'api/state', { method: 'POST' }); assert.equal(r.status, 405);
    r = await fetch(web.url + 'api/state', { method: 'HEAD' }); assert.equal(r.status, 200); assert.equal(await r.text(), '');
  } finally { await web.stop(); }

  // Disabled port (<= 0) returns null.
  assert.equal(await startWebServer({ state, host: '127.0.0.1', port: 0 }), null);
  console.log('web: PASS');
})().catch(e => { console.error(e); process.exit(1); });
