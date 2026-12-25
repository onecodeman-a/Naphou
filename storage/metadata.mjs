import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { StorageError } from './errors.mjs';
const now = () => new Date().toISOString();

// Additive migration only. Legacy files/notes/auth/share tables and keys stay intact.
export function openStorageMetadata(file, appDb) {
  const sql = new DatabaseSync(file);
  sql.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const transaction = action => {
    sql.exec('BEGIN IMMEDIATE');
    try { const result = action(); sql.exec('COMMIT'); return result; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  };
  try {
    transaction(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS storage_providers (
          id TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, fingerprint TEXT,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS storage_files (
          id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES storage_providers(id),
          folder TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, image INTEGER NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(provider_id,folder,name)
        );
        CREATE TABLE IF NOT EXISTS storage_operations (
          id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES storage_providers(id), action TEXT NOT NULL,
          state TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
      `);
      const timestamp = now();
      sql.prepare("INSERT OR IGNORE INTO storage_providers(id,type,label,created_at,updated_at) VALUES('local','local','Local disk',?,?)").run(timestamp, timestamp);
      if (!sql.prepare('SELECT version FROM schema_migrations WHERE version=1').get()) {
        const insert = sql.prepare('INSERT OR IGNORE INTO storage_files VALUES(?,?,?,?,?,?,?,?)');
        for (const row of sql.prepare('SELECT * FROM files').all()) insert.run(randomUUID(), 'local', row.folder, row.name, row.size, row.image, row.created_at, row.updated_at);
        sql.prepare('INSERT INTO schema_migrations VALUES(1,?)').run(timestamp);
      }
      if (!sql.prepare('SELECT version FROM schema_migrations WHERE version=2').get()) {
        sql.exec(`CREATE TABLE IF NOT EXISTS storage_trash (
          id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES storage_providers(id),
          folder TEXT NOT NULL, name TEXT NOT NULL, deleted_at TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','ready'))
        )`);
        sql.prepare('INSERT INTO schema_migrations VALUES(2,?)').run(timestamp);
      }
      // Never auto-repair or erase interrupted transfers. They require operator inspection.
      sql.prepare("UPDATE storage_operations SET state='needs-review',updated_at=? WHERE state='pending'").run(timestamp);
    });
  } catch (error) { sql.close(); throw error; }
  const provider = id => sql.prepare('SELECT * FROM storage_providers WHERE id=?').get(id);
  const upsert = sql.prepare(`INSERT INTO storage_files VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(provider_id,folder,name) DO UPDATE SET size=excluded.size,image=excluded.image,updated_at=excluded.updated_at`);
  const legacyUpsert = sql.prepare(`INSERT INTO files VALUES(?,?,?,?,?,?)
    ON CONFLICT(folder,name) DO UPDATE SET size=excluded.size,image=excluded.image,updated_at=excluded.updated_at`);
  function record(id, folder, name, size, image) {
    const timestamp = now();
    upsert.run(randomUUID(), id, folder, name, size, image ? 1 : 0, timestamp, timestamp);
    if (id === 'local') legacyUpsert.run(folder, name, size, image ? 1 : 0, timestamp, timestamp);
  }
  function remove(id, folder, name) {
    sql.prepare('DELETE FROM storage_files WHERE provider_id=? AND folder=? AND name=?').run(id, folder, name);
    if (id === 'local') sql.prepare('DELETE FROM files WHERE folder=? AND name=?').run(folder, name);
  }
  return {
    close: () => sql.close(),
    register(config, fingerprint = null) {
      const existing = provider(config.id);
      if (existing && (existing.type !== config.type || existing.fingerprint !== fingerprint)) {
        throw new Error('A provider ID cannot be retargeted. Use a new ID or an explicit, verified migration.');
      }
      const timestamp = now();
      sql.prepare('INSERT OR IGNORE INTO storage_providers VALUES(?,?,?,?,1,?,?)').run(config.id, config.type, config.label, fingerprint, timestamp, timestamp);
    },
    provider,
    defaultProvider() { return appDb.getState('storage-default') ?? 'local'; },
    update(id, { label, enabled, makeDefault }) {
      const current = provider(id);
      if (!current) throw new StorageError('unknown-provider', 'Storage destination is not configured.', 404);
      if (enabled === false && this.defaultProvider() === id) throw new StorageError('default-provider', 'Choose another default before disabling this destination.', 409);
      const timestamp = now();
      sql.prepare('UPDATE storage_providers SET label=?,enabled=?,updated_at=? WHERE id=?')
        .run(label ?? current.label, enabled === undefined ? current.enabled : enabled ? 1 : 0, timestamp, id);
      if (makeDefault) appDb.setState('storage-default', id);
    },
    beginOperation(id, action, details) {
      const operation = randomUUID(), timestamp = now();
      sql.prepare("INSERT INTO storage_operations VALUES(?,?,?,'pending',?,?,?)").run(operation, id, action, JSON.stringify(details).slice(0, 8192), timestamp, timestamp);
      return operation;
    },
    finishOperation(id, state) {
      sql.prepare('UPDATE storage_operations SET state=?,updated_at=? WHERE id=?').run(state, now(), id);
    },
    needsReview() { return Number(sql.prepare("SELECT COUNT(*) AS count FROM storage_operations WHERE state='needs-review'").get().count); },
    listFileTrash() {
      return sql.prepare(`SELECT 'file' AS kind, 'file:' || t.id AS key, t.name AS label, t.folder,
        t.deleted_at AS deletedAt, p.label AS destination, t.provider_id AS provider, t.state
        FROM storage_trash t JOIN storage_providers p ON p.id=t.provider_id ORDER BY t.deleted_at DESC`).all();
    },
    fileTrash(id) { return sql.prepare('SELECT * FROM storage_trash WHERE id=?').get(id); },
    stageFileTrash(id, providerId, folder, name) {
      sql.prepare("INSERT INTO storage_trash VALUES(?,?,?,?,?,'pending')").run(id, providerId, folder, name, now());
    },
    finishFileTrash(id, providerId, folder, name) {
      transaction(() => {
        remove(providerId, folder, name);
        sql.prepare("UPDATE storage_trash SET state='ready' WHERE id=?").run(id);
      });
    },
    setFileTrashState(id, state) { sql.prepare('UPDATE storage_trash SET state=? WHERE id=?').run(state, id); },
    forgetFileTrash(id) { sql.prepare('DELETE FROM storage_trash WHERE id=?').run(id); },
    finishFileRestore(entry, size, image) {
      transaction(() => {
        record(entry.provider_id, entry.folder, entry.name, size, image);
        this.forgetFileTrash(entry.id);
      });
    },
    forProvider(id) {
      return {
        recordFile: (folder, name, size, image) => transaction(() => record(id, folder, name, size, image)),
        deleteFile: (folder, name) => transaction(() => remove(id, folder, name)),
        deleteFolder(folder) {
          const escaped = folder.replace(/[\\%_]/g, char => `\\${char}`);
          transaction(() => {
            sql.prepare("DELETE FROM storage_files WHERE provider_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')").run(id, folder, `${escaped}/%`);
            if (id === 'local') sql.prepare("DELETE FROM files WHERE folder=? OR folder LIKE ? ESCAPE '\\'").run(folder, `${escaped}/%`);
          });
        },
        syncFolder(folder, entries) {
          transaction(() => {
            const names = new Set(entries.map(entry => entry.name));
            for (const row of sql.prepare('SELECT name FROM storage_files WHERE provider_id=? AND folder=?').all(id, folder)) {
              if (!names.has(row.name)) remove(id, folder, row.name);
            }
            for (const entry of entries) record(id, folder, entry.name, entry.size, entry.image);
          });
        },
        moveFile(source, name, target, next, size, image) {
          transaction(() => {
            const row = sql.prepare('SELECT id FROM storage_files WHERE provider_id=? AND folder=? AND name=?').get(id, source, name);
            if (row) {
              sql.prepare('DELETE FROM storage_files WHERE provider_id=? AND folder=? AND name=? AND id<>?').run(id, target, next, row.id);
              sql.prepare('UPDATE storage_files SET folder=?,name=?,size=?,image=?,updated_at=? WHERE id=?').run(target, next, size, image ? 1 : 0, now(), row.id);
            } else record(id, target, next, size, image);
            if (id === 'local') {
              sql.prepare('DELETE FROM files WHERE folder=? AND name=?').run(source, name);
              legacyUpsert.run(target, next, size, image ? 1 : 0, now(), now());
            }
          });
        },
        identities(folder) { return new Map(sql.prepare('SELECT id,name FROM storage_files WHERE provider_id=? AND folder=?').all(id, folder).map(row => [row.name, row.id])); },
      };
    },
  };
}
