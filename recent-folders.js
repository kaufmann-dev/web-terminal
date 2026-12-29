'use strict';

const { randomUUID } = require('crypto');
const fs = require('fs/promises');
const path = require('path');

const MAX_LISTED = 4;
// More are kept than listed, so that others take the place of deleted folders.
const MAX_STORED = 12;

// The folders in which sessions were started last, newest first. They are only a convenience: a damaged file counts as
// an empty one, and a failed write is only logged.
class RecentFolders {
  constructor({ filePath, home, logger = console }) {
    this.filePath = filePath;
    this.home = home;
    this.logger = logger;
    this.folders = [];
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.home = await fs.realpath(this.home);
    try {
      const stored = JSON.parse(await fs.readFile(this.filePath, 'utf8'));
      this.folders = stored.filter((folder) => typeof folder === 'string' && path.isAbsolute(folder)).slice(0, MAX_STORED);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger.error(`Unable to read the recent folders: ${error.message}`);
    }
  }

  // The home folder is left out, because the chooser starts there.
  add(folder) {
    if (folder === this.home || folder === this.folders[0]) return this.writeQueue;
    this.folders = [folder, ...this.folders.filter((entry) => entry !== folder)].slice(0, MAX_STORED);
    this.writeQueue = this.writeQueue.then(() => this._write()).catch((error) => {
      this.logger.error(`Unable to save the recent folders: ${error.message}`);
    });
    return this.writeQueue;
  }

  async list() {
    const exists = await Promise.all(this.folders.map(async (folder) => {
      try {
        return (await fs.stat(folder)).isDirectory();
      } catch {
        return false;
      }
    }));
    return this.folders.filter((_, index) => exists[index]).slice(0, MAX_LISTED);
  }

  async _write() {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(this.folders)}\n`, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    }
  }
}

module.exports = { RecentFolders };
