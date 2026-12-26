'use strict';

function log(...a) { try { console.log(new Date().toISOString(), ...a); } catch (e) {} }
const delay = ms => new Promise(r => setTimeout(r, ms));

module.exports = { log, delay };
