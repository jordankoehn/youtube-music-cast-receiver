
const net = require('net'), fs = require('fs');
if (process.env.FAKE_MPV_ARGS) { try { fs.writeFileSync(process.env.FAKE_MPV_ARGS, JSON.stringify(process.argv.slice(2))); } catch (e) {} }
const sockPath = process.argv.find(a => a.startsWith('--input-ipc-server=')).split('=')[1];
try { fs.unlinkSync(sockPath); } catch (e) {}
const srv = net.createServer(sock => {
  let buf = '', entry = 0, duration = 0, paused = true, pos = 0, timer = null;
  // Playlist as mpv sees it: [{ entryId, url }], current = index of the playing entry.
  const playlist = []; let current = -1;
  const send = o => sock.write(JSON.stringify(o) + '\n');
  const playEntry = (i) => {
    current = i; duration = 2; pos = 0; paused = true; clearInterval(timer); timer = null;
    const thisEntry = playlist[i].entryId;
    send({ event: 'start-file', playlist_entry_id: thisEntry });
    setTimeout(() => send({ event: 'file-loaded' }), 5);
    return thisEntry;
  };
  sock.on('data', d => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1); let m;
      try { m = JSON.parse(line); } catch (e) { continue; }
      const [cmd, ...a] = m.command; const rid = m.request_id;
      if (process.env.FAKE_MPV_LOG) { try { fs.appendFileSync(process.env.FAKE_MPV_LOG, JSON.stringify(m.command) + '\n'); } catch (e) {} }
      if (cmd === 'loadfile') {
        entry++;
        const url = a[0], mode = a[1] || 'replace';
        if (mode === 'append' || mode === 'append-play') {
          playlist.push({ entryId: entry, url });
          send({ request_id: rid, error: 'success', data: { playlist_entry_id: entry } });
        } else {
          playlist.length = 0; playlist.push({ entryId: entry, url });
          const thisEntry = playEntry(0);
          send({ request_id: rid, error: 'success', data: { playlist_entry_id: thisEntry } });
        }
      } else if (cmd === 'playlist-next') {
        if (current < 0 || current + 1 >= playlist.length) { send({ request_id: rid, error: 'no such entry' }); continue; }
        clearInterval(timer); timer = null;
        send({ event: 'end-file', reason: 'stop', playlist_entry_id: playlist[current].entryId });
        playEntry(current + 1);
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'playlist-remove') {
        const idx = Number(a[0]);
        if (idx >= 0 && idx < playlist.length) { playlist.splice(idx, 1); if (idx < current) current--; }
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'set_property') {
        if (a[0] === 'pause') {
          paused = !!a[1];
          if (!paused && !timer) timer = setInterval(() => { pos += 0.25; if (pos >= duration) { clearInterval(timer); timer = null; pos = duration; send({ event: 'end-file', reason: 'eof', playlist_entry_id: current >= 0 ? playlist[current].entryId : entry }); } }, 50);
        }
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'get_property') {
        let data = null;
        if (a[0] === 'duration') data = duration;
        else if (a[0] === 'time-pos') data = paused && pos === 0 ? null : pos;
        else if (a[0] === 'playlist') data = playlist.map((e, i) => ({ id: e.entryId, current: i === current, playing: i === current }));
        send({ request_id: rid, error: 'success', data });
      } else if (cmd === 'stop') {
        clearInterval(timer); timer = null; paused = true; pos = 0; playlist.length = 0; current = -1;
        send({ request_id: rid, error: 'success', data: null });
      } else if (cmd === 'seek') { pos = Number(a[0]) || 0; send({ request_id: rid, error: 'success', data: null }); }
      else send({ request_id: rid, error: 'success', data: null });
    }
  });
});
srv.listen(sockPath);
