(function () {
  var $ = function (id) { return document.getElementById(id); };
  var labels = {
    ready: 'Ready — choose “Watch on TV” on your phone',
    running: 'Ready — choose “Watch on TV” on your phone',
    playing: 'Playing',
    paused: 'Paused',
    loading: 'Buffering…',
    stopped: 'Stopped',
    idle: 'Stopped',
    error: 'Error'
  };
  function text(el, v) { el.textContent = v; el.hidden = !v; }
  async function refresh() {
    try {
      var r = await fetch('/api/state', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      var st = await r.json();
      text($('name'), st.name || 'YouTube Music Cast');
      var s = $('status');
      s.textContent = labels[st.status] || String(st.status || 'Waiting…');
      s.className = 'status' + (st.status === 'error' ? ' bad' : '');
      var pair = $('pair');
      if (st.code) {
        pair.hidden = false;
        $('code').textContent = String(st.code).replace(/\s+/g, ' ');
      } else {
        pair.hidden = true;
      }
      text($('senders'), (st.senders && st.senders.length) ? 'Connected: ' + st.senders.join(', ') : '');
      text($('track'), (st.track && (st.track.title || st.track.artist)) ? [st.track.title, st.track.artist].filter(Boolean).join(' · ') : '');
      text($('error'), st.error ? String(st.error) : '');
    } catch (e) {
      var s = $('status');
      s.textContent = 'Receiver not reachable';
      s.className = 'status bad';
    }
  }
  refresh();
  setInterval(refresh, 2000);
})();
