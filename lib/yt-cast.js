'use strict';
const { log } = require('./log.js');

/* If yt-cast-receiver is not installed, fail clearly (run npm install in the
   project folder). */
let yt;
try { yt = require('yt-cast-receiver'); }
catch (e) {
  // Package whose package.json points to dist/index.js: explicit fallback.
  try { yt = require('yt-cast-receiver/dist/index.js'); }
  catch (e2) { log('[youtube] yt-cast-receiver not found: run npm install'); process.exit(1); }
}
const YouTubeCastReceiver = yt.default || yt.YouTubeCastReceiver;
const { Player, Constants, DataStore, PlaylistRequestHandler, DefaultPlaylistRequestHandler } = yt;

module.exports = { yt, YouTubeCastReceiver, Player, Constants, DataStore, PlaylistRequestHandler, DefaultPlaylistRequestHandler };
