import { DatabaseSync } from 'node:sqlite';
import { chmodSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { passwordRecord } from './auth.mjs';

export const DATABASE_FILENAME = '.dropfiles-data.sqlite';
export const databasePath = folder => path.join(folder, DATABASE_FILENAME);

const now = () => new Date().toISOString();
const sessionHash = token => createHash('sha256').update(token).digest('hex');

export function openDatabase(folder, { initialPassword, passwordFile = process.env.ADMIN_PASSWORD_FILE, forbiddenSecretRoots = [] } = {}) {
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
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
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
    CREATE TABLE IF NOT EXISTS shares (
      key TEXT PRIMARY KEY,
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
  for (const [table, columns] of [['links', sqlite.prepare('PRAGMA table_info(links)').all()], ['notes', sqlite.prepare('PRAGMA table_info(notes)').all()]]) {
    if (!columns.some(column => column.name === 'deleted_at')) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN deleted_at TEXT`);
  }
  const listLinksStatement = sqlite.prepare('SELECT url, title FROM links WHERE deleted_at IS NULL ORDER BY created_at, url');
  const insertLinkStatement = sqlite.prepare('INSERT INTO links (url, title, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(url) DO NOTHING');
  const updateLinkStatement = sqlite.prepare('UPDATE links SET url = ?, title = ?, updated_at = ? WHERE url = ? AND deleted_at IS NULL');
  const deleteLinkStatement = sqlite.prepare('UPDATE links SET deleted_at = ?, updated_at = ? WHERE url = ? AND deleted_at IS NULL');
  const listNotesStatement = sqlite.prepare('SELECT id, text FROM notes WHERE deleted_at IS NULL ORDER BY created_at, id');
  const insertNoteStatement = sqlite.prepare('INSERT INTO notes (text, created_at, updated_at) VALUES (?, ?, ?)');
  const updateNoteStatement = sqlite.prepare('UPDATE notes SET text = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL');
  const deleteNoteStatement = sqlite.prepare('UPDATE notes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL');
  const upsertFileStatement = sqlite.prepare(`
    INSERT INTO files (folder, name, size, image, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(folder, name) DO UPDATE SET size = excluded.size, image = excluded.image, updated_at = excluded.updated_at
  `);
  const deleteFileStatement = sqlite.prepare('DELETE FROM files WHERE folder = ? AND name = ?');
  const deleteFolderFilesStatement = sqlite.prepare("DELETE FROM files WHERE folder = ? OR folder LIKE ? ESCAPE '\\'");
  const listFileNamesStatement = sqlite.prepare('SELECT name FROM files WHERE folder = ?');
  const insertSessionStatement = sqlite.prepare('INSERT INTO sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)');
  const getSessionStatement = sqlite.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?');
  const deleteSessionStatement = sqlite.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const pruneSessionsStatement = sqlite.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const isSharedStatement = sqlite.prepare('SELECT 1 AS found FROM shares WHERE key = ?');
  const enableShareStatement = sqlite.prepare('INSERT INTO shares (key, created_at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING');
  const disableShareStatement = sqlite.prepare('DELETE FROM shares WHERE key = ?');

  function writeAuthRecordRecord(record, replacementSession, expectedHash) {
    return transaction(() => {
      if (expectedHash !== undefined && getAuthStatement.get()?.hash !== expectedHash) return false;
      upsertAuthStatement.run(record.salt, record.hash, record.mustChange ? 1 : 0, now());
      sqlite.exec('DELETE FROM sessions');
      if (replacementSession) insertSessionStatement.run(sessionHash(replacementSession.token), replacementSession.expiresAt, now());
      return true;
    });
  }

  function ensureAuthRecord() {
    const existing = getAuthStatement.get();
    if (existing) return { salt: existing.salt, hash: existing.hash, mustChange: Boolean(existing.must_change) };
    let password = initialPassword;
    if (password === undefined && passwordFile) {
      const secret = realpathSync(passwordFile);
      for (const directory of [folder, ...forbiddenSecretRoots]) {
        const relative = path.relative(realpathSync(directory), secret);
        if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
          throw new Error('ADMIN_PASSWORD_FILE must be outside upload and metadata folders.');
        }
      }
      const info = statSync(secret);
      if (!info.isFile() || info.size > 4096) throw new Error('Invalid ADMIN_PASSWORD_FILE.');
      password = readFileSync(secret, 'utf8').replace(/\r?\n$/, '');
    }
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024 || /[\r\n\0]/.test(password)) {
      throw new Error('New installations require ADMIN_PASSWORD_FILE containing a 12–1024 character password.');
    }
    const record = passwordRecord(password, true);
    writeAuthRecordRecord(record);
    return record;
  }

  try { ensureAuthRecord(); } catch (error) { sqlite.close(); throw error; }

  return {
    file,
    close() { sqlite.close(); },
    getState(key) {
      const row = getStateStatement.get(key);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return null; }
    },
    setState(key, value) { setStateStatement.run(key, JSON.stringify(value), now()); },
    setMetadata(key, value) { setMetadataStatement.run(key, JSON.stringify(value), now()); },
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
        const deleted = [], timestamp = now();
        for (const url of urls) if (deleteLinkStatement.run(timestamp, timestamp, url).changes > 0) deleted.push(url);
        return deleted;
      });
    },
    listNotes() { return listNotesStatement.all().map(row => ({ id: Number(row.id), text: row.text })); },
    listTrash() {
      return [...sqlite.prepare("SELECT 'link' AS kind,url AS key,title AS label,deleted_at AS deletedAt FROM links WHERE deleted_at IS NOT NULL").all(),
        ...sqlite.prepare("SELECT 'note' AS kind,'note:'||id AS key,substr(text,1,120) AS label,deleted_at AS deletedAt FROM notes WHERE deleted_at IS NOT NULL").all()];
    },
    restoreTrash(keys) {
      return transaction(() => {
        const restored = [], timestamp = now();
        for (const key of keys) {
          const note = key.startsWith('note:');
          const result = note ? sqlite.prepare('UPDATE notes SET deleted_at=NULL,updated_at=? WHERE id=? AND deleted_at IS NOT NULL').run(timestamp, Number(key.slice(5))) : sqlite.prepare('UPDATE links SET deleted_at=NULL,updated_at=? WHERE url=? AND deleted_at IS NOT NULL').run(timestamp, key);
          if (result.changes) restored.push(key);
        }
        return restored;
      });
    },
    purgeTrash(keys) {
      return transaction(() => {
        const purged = [];
        for (const key of keys) {
          const note = key.startsWith('note:');
          const result = note ? sqlite.prepare('DELETE FROM notes WHERE id=? AND deleted_at IS NOT NULL').run(Number(key.slice(5))) : sqlite.prepare('DELETE FROM links WHERE url=? AND deleted_at IS NOT NULL').run(key);
          if (result.changes) purged.push(key);
        }
        return purged;
      });
    },
    addNote(text) {
      const timestamp = now();
      const result = insertNoteStatement.run(text, timestamp, timestamp);
      return { id: Number(result.lastInsertRowid), text };
    },
    updateNote(id, text) {
      return updateNoteStatement.run(text, now(), id).changes > 0;
    },
    deleteNotes(ids) {
      return transaction(() => {
        const deleted = [], timestamp = now();
        for (const id of ids) if (deleteNoteStatement.run(timestamp, timestamp, id).changes > 0) deleted.push(id);
        return deleted;
      });
    },
    recordFile(targetFolder, name, size, image) {
      const timestamp = now();
      upsertFileStatement.run(targetFolder, name, size, image ? 1 : 0, timestamp, timestamp);
    },
    deleteFile(targetFolder, name) { deleteFileStatement.run(targetFolder, name); },
    deleteFolder(targetFolder) {
      const escaped = targetFolder.replace(/[\\%_]/g, char => `\\${char}`);
      deleteFolderFilesStatement.run(targetFolder, `${escaped}/%`);
    },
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
    createSession(token, expiresAt, expectedHash) {
      return transaction(() => {
        if (expectedHash !== undefined && getAuthStatement.get()?.hash !== expectedHash) return false;
        pruneSessionsStatement.run(Date.now());
        insertSessionStatement.run(sessionHash(token), expiresAt, now());
        return true;
      });
    },
    getSession(token) {
      const hash = sessionHash(token);
      const row = getSessionStatement.get(hash);
      if (!row) return null;
      if (Number(row.expires_at) <= Date.now()) { deleteSessionStatement.run(hash); return null; }
      return { expiresAt: Number(row.expires_at) };
    },
    deleteSession(token) { deleteSessionStatement.run(sessionHash(token)); },
    isShared(key) { return Boolean(isSharedStatement.get(key)); },
    enableShare(key) { enableShareStatement.run(key, now()); },
    disableShare(key) { disableShareStatement.run(key); },
  };
}
