import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { authFile, DEFAULT_PASSWORD, passwordRecord } from './auth.mjs';

export const DATABASE_FILENAME = '.dropfiles-data.sqlite';
export const databasePath = folder => path.join(folder, DATABASE_FILENAME);

const legacyLinksFile = folder => path.join(folder, '.dropfiles-links.json');
const now = () => new Date().toISOString();
const sessionHash = token => createHash('sha256').update(token).digest('hex');

function moveLegacyFile(file) {
  if (!existsSync(file)) return;
  try { renameSync(file, `${file}.migrated`); } catch { /* Keep the legacy file if it cannot be renamed. */ }
}

function readLegacyAuth(folder) {
  try {
    const parsed = JSON.parse(readFileSync(authFile(folder), 'utf8'));
    if (typeof parsed.salt !== 'string' || typeof parsed.hash !== 'string' || typeof parsed.mustChange !== 'boolean') return null;
    return parsed;
  } catch { return null; }
}

function readLegacyLinks(folder) {
  try {
    const parsed = JSON.parse(readFileSync(legacyLinksFile(folder), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(item => item && typeof item.url === 'string' && typeof item.title === 'string');
  } catch { return []; }
}

export function openDatabase(folder) {
  const file = databasePath(folder);
  const sqlite = new DatabaseSync(file);
  try { chmodSync(file, 0o600); } catch { /* Best effort on platforms without POSIX modes. */ }
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      must_change INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS links (
      url TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files (
      folder TEXT NOT NULL,
      name TEXT NOT NULL,
      size INTEGER NOT NULL,
      image INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (folder, name)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  function transaction(action) {
    sqlite.exec('BEGIN IMMEDIATE');
    try { const result = action(); sqlite.exec('COMMIT'); return result; }
    catch (error) { try { sqlite.exec('ROLLBACK'); } catch { /* Ignore rollback failures. */ } throw error; }
  }

  const getStateStatement = sqlite.prepare('SELECT value FROM app_state WHERE key = ?');
  const setStateStatement = sqlite.prepare(`
    INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const getMetadataStatement = sqlite.prepare('SELECT value FROM app_metadata WHERE key = ?');
  const setMetadataStatement = sqlite.prepare(`
    INSERT INTO app_metadata (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const upsertAuthStatement = sqlite.prepare(`
    INSERT INTO auth (id, salt, hash, must_change, updated_at) VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash,
      must_change = excluded.must_change, updated_at = excluded.updated_at
  `);
  const getAuthStatement = sqlite.prepare('SELECT salt, hash, must_change FROM auth WHERE id = 1');
  const listLinksStatement = sqlite.prepare('SELECT url, title FROM links ORDER BY created_at, url');
  const insertLinkStatement = sqlite.prepare('INSERT INTO links (url, title, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(url) DO NOTHING');
  const updateLinkStatement = sqlite.prepare('UPDATE links SET url = ?, title = ?, updated_at = ? WHERE url = ?');
  const deleteLinkStatement = sqlite.prepare('DELETE FROM links WHERE url = ?');
  const upsertFileStatement = sqlite.prepare(`
    INSERT INTO files (folder, name, size, image, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(folder, name) DO UPDATE SET size = excluded.size, image = excluded.image, updated_at = excluded.updated_at
  `);
  const deleteFileStatement = sqlite.prepare('DELETE FROM files WHERE folder = ? AND name = ?');
  const listFileNamesStatement = sqlite.prepare('SELECT name FROM files WHERE folder = ?');
  const insertSessionStatement = sqlite.prepare('INSERT INTO sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)');
  const getSessionStatement = sqlite.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?');
  const deleteSessionStatement = sqlite.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const pruneSessionsStatement = sqlite.prepare('DELETE FROM sessions WHERE expires_at <= ?');

  function writeAuthRecordRecord(record) {
    upsertAuthStatement.run(record.salt, record.hash, record.mustChange ? 1 : 0, now());
  }

  function ensureAuthRecord() {
    const existing = getAuthStatement.get();
    if (existing) return { salt: existing.salt, hash: existing.hash, mustChange: Boolean(existing.must_change) };
    const legacy = readLegacyAuth(folder);
    const record = legacy ?? passwordRecord(DEFAULT_PASSWORD, true);
    writeAuthRecordRecord(record);
    if (legacy) moveLegacyFile(authFile(folder));
    return record;
  }

  const legacyLinks = listLinksStatement.all().length === 0 ? readLegacyLinks(folder) : [];
  if (legacyLinks.length) {
    transaction(() => {
      const timestamp = now();
      for (const item of legacyLinks) insertLinkStatement.run(item.url, item.title, timestamp, timestamp);
    });
    moveLegacyFile(legacyLinksFile(folder));
  }
  ensureAuthRecord();

  return {
    file,
    close() { sqlite.close(); },
    getState(key) {
      const row = getStateStatement.get(key);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return null; }
    },
    setState(key, value) { setStateStatement.run(key, JSON.stringify(value), now()); },
    getMetadata(key) {
      const row = getMetadataStatement.get(key);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return null; }
    },
    setMetadata(key, value) { setMetadataStatement.run(key, JSON.stringify(value), now()); },
    getAuthRecord() {
      const row = getAuthStatement.get();
      return row ? { salt: row.salt, hash: row.hash, mustChange: Boolean(row.must_change) } : null;
    },
    writeAuthRecord: writeAuthRecordRecord,
    ensureAuthRecord,
    listLinks() { return listLinksStatement.all().map(row => ({ url: row.url, title: row.title })); },
    addLink(url) {
      const timestamp = now();
      insertLinkStatement.run(url, url, timestamp, timestamp);
      return { url, title: url };
    },
    updateLink(original, url, title) {
      return updateLinkStatement.run(url, title, now(), original).changes > 0;
    },
    deleteLinks(urls) {
      return transaction(() => {
        const deleted = [];
        for (const url of urls) if (deleteLinkStatement.run(url).changes > 0) deleted.push(url);
        return deleted;
      });
    },
    recordFile(targetFolder, name, size, image) {
      const timestamp = now();
      upsertFileStatement.run(targetFolder, name, size, image ? 1 : 0, timestamp, timestamp);
    },
    deleteFile(targetFolder, name) { deleteFileStatement.run(targetFolder, name); },
    syncFolder(targetFolder, entries) {
      transaction(() => {
        const current = new Set(entries.map(entry => entry.name));
        for (const row of listFileNamesStatement.all(targetFolder)) {
          if (!current.has(row.name)) deleteFileStatement.run(targetFolder, row.name);
        }
        const timestamp = now();
        for (const entry of entries) upsertFileStatement.run(targetFolder, entry.name, entry.size, entry.image ? 1 : 0, timestamp, timestamp);
      });
    },
    listFileMetadata(targetFolder) {
      return sqlite.prepare('SELECT folder, name, size, image, created_at, updated_at FROM files WHERE folder = ? ORDER BY name').all(targetFolder)
        .map(row => ({ folder: row.folder, name: row.name, size: row.size, image: Boolean(row.image), createdAt: row.created_at, updatedAt: row.updated_at }));
    },
    createSession(token, expiresAt) {
      pruneSessionsStatement.run(Date.now());
      insertSessionStatement.run(sessionHash(token), expiresAt, now());
    },
    getSession(token) {
      const hash = sessionHash(token);
      const row = getSessionStatement.get(hash);
      if (!row) return null;
      if (Number(row.expires_at) <= Date.now()) { deleteSessionStatement.run(hash); return null; }
      return { expiresAt: Number(row.expires_at) };
    },
    deleteSession(token) { deleteSessionStatement.run(sessionHash(token)); },
    pruneSessions() { pruneSessionsStatement.run(Date.now()); },
  };
}
