
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MPVPlayer } = require(process.env.YMCR_TEST_RECEIVER);
(async () => {
  fs.mkdirSync(process.env.YMCR_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.YMCR_DATA_DIR, 'volume.json'), JSON.stringify({ level: 40, muted: true, default: 35 }));
  const p = new MPVPlayer();
  p.setLogger({ info() {}, warn() {}, error() {}, debug() {} });
  assert.deepEqual(p.volume, { level: 100, muted: false }, 'volume bar disabled: starts at 100% unmuted: ' + JSON.stringify(p.volume));
  await p.start();
  const events = [];
  p.on('state', ({ current, previous }) => events.push({ cur: current && current.volume, prev: previous && previous.volume }));
  await p.setVolume({ level: 40, muted: true }, 'aid');
  assert.deepEqual(await p.doGetVolume(), { level: 100, muted: false }, 'phone volume ignored: ' + JSON.stringify(await p.doGetVolume()));
  assert.ok(events.some(e => e.cur && e.cur.level === 100 && e.cur.muted === false && e.prev && (e.prev.level === 40 || e.prev.muted === true)), 'OnVolumeChanged(100) echoed back to the sender: ' + JSON.stringify(events));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(process.env.YMCR_DATA_DIR, 'volume.json'), 'utf8')), { level: 40, muted: true, default: 35 }, 'volume.json untouched with the volume bar disabled');
  const cmds = fs.readFileSync(process.env.FAKE_MPV_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(cmds.some(c => c[0] === 'set_property' && c[1] === 'volume' && Number(c[2]) === 100), 'mpv at volume 100: ' + JSON.stringify(cmds));
  assert.ok(!cmds.some(c => c[0] === 'set_property' && c[1] === 'volume' && Number(c[2]) === 40), 'mpv does not receive volume 40: ' + JSON.stringify(cmds));
  await p.mpv.kill();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
