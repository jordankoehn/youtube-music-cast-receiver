
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MPVPlayer } = require(process.env.YMCR_TEST_RECEIVER);
(async () => {
  fs.mkdirSync(process.env.YMCR_DATA_DIR, { recursive: true });
  const vf = path.join(process.env.YMCR_DATA_DIR, 'volume.json');
  fs.writeFileSync(vf, JSON.stringify({ level: 60, muted: true, default: 35 }));
  const p = new MPVPlayer();
  p.setLogger({ info() {}, warn() {}, error() {}, debug() {} });
  assert.deepEqual(p.volume, { level: 35, muted: false }, 'persist=false: starts at configured volume: ' + JSON.stringify(p.volume));
  assert.equal(fs.existsSync(vf), false, 'persist=false: old volume.json removed');
  await p.start();
  await p.setVolume({ level: 42, muted: true }, 'aid');
  assert.deepEqual(await p.doGetVolume(), { level: 42, muted: true }, 'persist=false: session volume applied');
  assert.equal(fs.existsSync(vf), false, 'persist=false: volume is not saved');
  await p.resetVolume();
  assert.deepEqual(await p.doGetVolume(), { level: 35, muted: false }, 'persist=false: reconnect returns to configured volume: ' + JSON.stringify(await p.doGetVolume()));
  const cmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(cmds.slice(-2), [['set_property', 'mute', false], ['set_property', 'volume', 35]], 'mpv returns to configured volume: ' + JSON.stringify(cmds.slice(-4)));
  await p.mpv.kill();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
