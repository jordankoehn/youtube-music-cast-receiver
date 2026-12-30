'use strict';
// MPD backend tests. Sets up a temp copy of lib with the yt-cast-receiver
// stub, a fake yt-dlp and a fake MPD server on a Unix socket, then runs the
// child checks in test/helpers/run-mpd-tests.js.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const helpers = path.join(__dirname, 'helpers');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function waitForSocket(file, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('fake MPD socket did not appear'));
      setTimeout(tick, 30);
    };
    tick();
  });
}

function waitForExit(child) {
  return new Promise(resolve => child.on('exit', code => resolve(code == null ? 1 : code)));
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomcurve-ytrec-mpd-'));
  let mpd = null;
  try {
    const receiverLib = path.join(dir, 'receiver', 'lib');
    fs.cpSync(path.join(root, 'lib'), receiverLib, { recursive: true });

    const pkg = path.join(dir, 'node_modules', 'yt-cast-receiver');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'yt-cast-receiver', main: 'index.js' }));
    fs.copyFileSync(path.join(helpers, 'yt-cast-receiver-stub.js'), path.join(pkg, 'index.js'));

    const fakeYtDlp = path.join(dir, 'yt-dlp');
    fs.copyFileSync(path.join(helpers, 'fake-yt-dlp.sh'), fakeYtDlp);
    fs.chmodSync(fakeYtDlp, 0o755);
    fs.copyFileSync(path.join(helpers, 'run-mpd-tests.js'), path.join(dir, 'run-mpd-tests.js'));

    const mpdSock = path.join(dir, 'mpd.sock');
    const mpdLog = path.join(dir, 'mpd-cmds.log');
    mpd = spawn(process.execPath, [path.join(helpers, 'fake-mpd.js'), mpdSock], {
      stdio: 'inherit',
      env: { ...process.env, FAKE_MPD_LOG: mpdLog }
    });
    await waitForSocket(mpdSock, 5000);

    const child = spawn(process.execPath, [path.join(dir, 'run-mpd-tests.js')], {
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_PATH: path.join(dir, 'node_modules'),
        YMCR_TEST_RECEIVER: path.join(receiverLib, 'receiver.js'),
        YMCR_BACKEND: 'mpd',
        YMCR_MPD_SOCKET: mpdSock,
        YMCR_YTDLP: fakeYtDlp,
        YMCR_YTDLP_WORKER: path.join(dir, 'nonexistent.py'),
        YMCR_DATA_DIR: path.join(dir, 'data'),
        YMCR_STATE_FILE: path.join(dir, 'state.json'),
        YMCR_DIAL_PORT: '0',
        YMCR_VOLUME: '35',
        YMCR_VOLUME_PERSIST: '',
        YMCR_VOLUME_CONTROL: '1',
        FAKE_MPD_LOG: mpdLog
      }
    });
    const code = await waitForExit(child);
    if (code !== 0) throw new Error('run-mpd-tests exited with ' + code);
    console.log('mpd-receiver: PASS');
  } finally {
    if (mpd) {
      try { mpd.kill('SIGTERM'); } catch (e) {}
      await sleep(50);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(e => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
