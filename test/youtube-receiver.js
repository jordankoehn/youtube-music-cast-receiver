'use strict';
// YouTube receiver core tests. The parent process sets up a temporary
// yt-cast-receiver stub and fake mpv/yt-dlp helpers, then runs the child test
// scripts in test/helpers/ with isolated data directories and IPC sockets.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const helpers = path.join(__dirname, 'helpers');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomcurve-ytrec-'));
// Run from a copy of lib/ so repo/node_modules cannot shadow the temp stub
// yt-cast-receiver or pull in the real volumio-yt-support (network/Deno).
const receiverLib = path.join(dir, 'receiver', 'lib');
fs.cpSync(path.join(root, 'lib'), receiverLib, { recursive: true });

// Stub yt-cast-receiver: Player.play/pause/stop/next/getState follow the real
// library (dist/lib/Player.js) closely enough to see the emitted states.
const pkg = path.join(dir, 'node_modules', 'yt-cast-receiver');
fs.mkdirSync(pkg, { recursive: true });
fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'yt-cast-receiver', main: 'index.js' }));
fs.copyFileSync(path.join(helpers, 'yt-cast-receiver-stub.js'), path.join(pkg, 'index.js'));

// Fake mpv: speaks just enough JSON IPC for the receiver.
const mpvScript = path.join(dir, 'fake-mpv.js');
fs.copyFileSync(path.join(helpers, 'fake-mpv.js'), mpvScript);
const fakeMpv = path.join(dir, 'mpv');
fs.writeFileSync(fakeMpv, `#!/bin/sh\nexec "${process.execPath}" "${mpvScript}" "$@"\n`, { mode: 0o755 });

// Fake yt-dlp: prints a URL for any video id.
const fakeYtDlp = path.join(dir, 'yt-dlp');
fs.copyFileSync(path.join(helpers, 'fake-yt-dlp.sh'), fakeYtDlp);
fs.chmodSync(fakeYtDlp, 0o755);

for (const name of ['run-core-tests.js', 'run-volume-disabled-tests.js', 'run-no-persist-tests.js']) {
  fs.copyFileSync(path.join(helpers, name), path.join(dir, name));
}

const baseEnv = {
  NODE_PATH: path.join(dir, 'node_modules'),
  YMCR_TEST_RECEIVER: path.join(receiverLib, 'receiver.js'),
  YMCR_AUDIO_DEVICE: 'null',
  YMCR_YTDLP: fakeYtDlp,
  YMCR_YTDLP_WORKER: path.join(dir, 'nonexistent.py'),
  YMCR_VOLUME: '35',
  PATH: dir + path.delimiter + process.env.PATH
};

// Run the checks in a child process so NODE_PATH, env and the fake mpv are set before loading.
const child = spawn(process.execPath, [path.join(dir, 'run-core-tests.js')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    ...baseEnv,
    YMCR_DATA_DIR: path.join(dir, 'data'),
    YMCR_MPV_SOCK: path.join(dir, 'mpv.sock'),
    YMCR_DIAL_PORT: '0',
    YMCR_VOLUME_PERSIST: '',
    YMCR_VOLUME_CONTROL: '1',
    FAKE_MPV_LOG: path.join(dir, 'mpv-cmds.log'),
    FAKE_MPV_ARGS: path.join(dir, 'mpv-args.json')
  }
});
child.on('exit', code => {
  if (code !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(code == null ? 1 : code);
  }
  // Volume bar disabled: always max, phone setVolume changes nothing and 100%
  // is reported back to the sender.
  const disabled = spawn(process.execPath, [path.join(dir, 'run-volume-disabled-tests.js')], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ...baseEnv,
      YMCR_DATA_DIR: path.join(dir, 'data-disabled'),
      YMCR_MPV_SOCK: path.join(dir, 'mpv-disabled.sock'),
      YMCR_DIAL_PORT: '0',
      YMCR_VOLUME_PERSIST: '',
      YMCR_VOLUME_CONTROL: '0',
      FAKE_MPV_LOG: path.join(dir, 'mpv-cmds-disabled.log')
    }
  });
  disabled.on('exit', code2 => {
    if (code2 !== 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      process.exit(code2 == null ? 1 : code2);
    }
    // Persistence off: reconnecting returns to the configured volume (35) and
    // volume.json is neither read nor written.
    const noPersist = spawn(process.execPath, [path.join(dir, 'run-no-persist-tests.js')], {
      stdio: 'inherit',
      env: {
        ...process.env,
        ...baseEnv,
        YMCR_DATA_DIR: path.join(dir, 'data-nopersist'),
        YMCR_MPV_SOCK: path.join(dir, 'mpv-nopersist.sock'),
        YMCR_DIAL_PORT: '0',
        YMCR_VOLUME_PERSIST: '0',
        YMCR_VOLUME_CONTROL: '1',
        FAKE_MPV_LOG: path.join(dir, 'mpv-cmds-nopersist.log')
      }
    });
    noPersist.on('exit', code3 => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (code3 === 0) console.log('youtube-receiver: PASS');
      process.exit(code3 == null ? 1 : code3);
    });
  });
});
