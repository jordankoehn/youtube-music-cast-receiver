'use strict';
const fs = require('fs');
const { DataStore } = require('./yt-cast.js');

class FileDataStore extends DataStore {
  constructor(file) { super(); this.file = file; }
  async set(key, value) { const d = await this.read(); d[key] = value; await fs.promises.writeFile(this.file, JSON.stringify(d)); }
  async get(key) { return (await this.read())[key] ?? null; }
  async clear() { await fs.promises.writeFile(this.file, '{}'); }
  async read() { try { return JSON.parse(await fs.promises.readFile(this.file, 'utf8')); } catch (e) { return {}; } }
}

module.exports = { FileDataStore };
