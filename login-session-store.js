'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Database } = require('node:sqlite');
const session = require('express-session');

const MAX_LOGIN_SESSIONS = 1000;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function hashId(sessionId) {
  return crypto.createHash('sha256').update(sessionId).digest('base64url');
}

/**
 * Keeps login sessions in an SQLite file, so they survive restarts. It has no `touch`, because
 * passive requests must not extend a session.
 */
class LoginSessionStore extends session.Store {
  /** `deadlineOf` returns when a session ends in milliseconds, or null for one not worth keeping. */
  constructor({ databasePath, deadlineOf, now = Date.now, maxSessions = MAX_LOGIN_SESSIONS }) {
    super();
    this.databasePath = databasePath;
    this.deadlineOf = deadlineOf;
    this.now = now;
    this.maxSessions = maxSessions;
  }

  initialize() {
    fs.mkdirSync(path.dirname(this.databasePath), { recursive: true, mode: 0o700 });
    try {
      this.open();
    } catch (err) {
      if (err.errcode !== SQLITE_CORRUPT && err.errcode !== SQLITE_NOTADB) throw err;
      // Losing the logins only means signing in again; refusing to start would lock everyone out.
      console.error('The login database was damaged and has been replaced:', err.message);
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(this.databasePath + suffix, { force: true });
      this.open();
    }
  }

  open() {
    const database = new Database(this.databasePath, { timeout: 2000 });
    try {
      database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS login_sessions (
          id_hash TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        ) STRICT;
      `);
      this.statements = {
        get: database.prepare('SELECT data FROM login_sessions WHERE id_hash = ? AND expires_at > ?'),
        all: database.prepare('SELECT id_hash, data FROM login_sessions WHERE expires_at > ?'),
        set: database.prepare(`
          INSERT INTO login_sessions (id_hash, data, expires_at) VALUES (?, ?, ?)
          ON CONFLICT (id_hash) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at
        `),
        destroy: database.prepare('DELETE FROM login_sessions WHERE id_hash = ?'),
        prune: database.prepare('DELETE FROM login_sessions WHERE expires_at <= ?'),
        // Unfinished sign-ins end soonest, so a flood of them never pushes out a login.
        trim: database.prepare(`
          DELETE FROM login_sessions WHERE id_hash IN (
            SELECT id_hash FROM login_sessions ORDER BY expires_at DESC LIMIT -1 OFFSET ?
          )
        `),
      };
      this.statements.prune.run(this.now());
    } catch (err) {
      database.close();
      throw err;
    }
    this.database = database;
  }

  close() {
    this.database?.close();
    this.database = undefined;
  }

  /** Runs `action` and hands its result to the callback asynchronously, as express-session expects. */
  run(callback, action) {
    let error = null;
    let result;
    try {
      if (!this.database) throw new Error('The login database is not open.');
      result = action(this.statements);
    } catch (err) {
      error = err;
    }
    if (callback) setImmediate(callback, error, result);
  }

  get(sessionId, callback) {
    this.run(callback, ({ get }) => {
      const row = get.get(hashId(sessionId), this.now());
      return row && JSON.parse(row.data);
    });
  }

  all(callback) {
    this.run(callback, ({ all }) => Object.fromEntries(
      all.all(this.now()).map((row) => [row.id_hash, JSON.parse(row.data)]),
    ));
  }

  set(sessionId, value, callback) {
    this.run(callback, ({ set, destroy, prune, trim }) => {
      const deadline = this.deadlineOf(value);
      if (!Number.isFinite(deadline) || deadline <= this.now()) {
        destroy.run(hashId(sessionId));
        return;
      }
      set.run(hashId(sessionId), JSON.stringify(value), deadline);
      prune.run(this.now());
      trim.run(this.maxSessions);
    });
  }

  destroy(sessionId, callback) {
    this.run(callback, ({ destroy }) => {
      destroy.run(hashId(sessionId));
    });
  }
}

module.exports = { LoginSessionStore };
