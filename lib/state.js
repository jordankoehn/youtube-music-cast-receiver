'use strict';
const fs = require('fs');
const path = require('path');
const { DATA_DIR, NAME } = require('./config.js');
const { log } = require('./log.js');

/* ---------- published state (atomic file) ---------- */
let state = { code: null, updated: 0, status: 'stopped', senders: [], track: null, error: null, name: NAME };
let stateHook = null;
function setStateHook(fn) {
  stateHook = typeof fn === 'function' ? fn : null;
}
function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(value));
  fs.renameSync(file + '.tmp', file);
}
function writeState() {
  state.updated = Date.now();
  try { writeAtomic(path.join(DATA_DIR, 'state.json'), state); } catch (e) {}
  if (stateHook) { try { stateHook(state); } catch (e) {} }
  log('[state]', JSON.stringify(state));
}
const formatCode = c => String(c || '').replace(/(.{3})/g, '$1 ').trim();

module.exports = { state, setStateHook, writeState, writeAtomic, formatCode };
