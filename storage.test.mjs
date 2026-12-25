import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, databasePath } from './database.mjs';
import { createRegistry, storageConfiguration } from './storage/registry.mjs';
import { createProvider as createLocal } from './storage/local.mjs';
import { createProvider as createSmb } from './plugins/smb/index.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const password = 'synthetic-storage-password';
async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'naphou-storage-'));
  const localRoot = path.join(temp, 'uploads'), nasRoot = path.join(temp, 'nas'), dataRoot = path.join(temp, 'metadata');
  await Promise.all([localRoot, nasRoot, dataRoot].map(root => mkdir(root)));
  t.after(() => rm(temp, { recursive: true, force: true }));
  return { temp, localRoot, nasRoot, dataRoot, mount: { id: 'nas', type: 'smb', label: 'NAS fixture', root: nasRoot, source: '//fixture/share' } };
}

test('operator configuration allowlists roots and rejects arbitrary code, credentials, paths and overlaps', async t => {
  const { temp, localRoot, nasRoot, dataRoot, mount } = await fixture(t);
  const file = path.join(temp, 'mounts.json');
  const check = async configurations => {
    await writeFile(file, JSON.stringify(configurations));
    return storageConfiguration({ SMB_MOUNTS_FILE: file, ALLOWED_STORAGE_ROOTS: JSON.stringify([nasRoot, localRoot, dataRoot]) }, { localRoot, dataRoot });
  };
  const { type, ...configuration } = mount;
  assert.equal((await check([configuration]))[0].type, 'smb');
  for (const override of [
    { id: 'local' }, { id: '../module' }, { root: localRoot }, { root: dataRoot }, { root: '/' },
    { root: path.join(temp, 'not-allowed') }, { root: 'relative' }, { source: '//user:password@host/share' },
    { module: '/tmp/untrusted.mjs' }, { password: 'not-supported' }, { mountRoot: '/../wrong' },
  ]) await assert.rejects(check([{ ...configuration, ...override }]));
  await assert.rejects(check([configuration, configuration]));
  assert.deepEqual(await storageConfiguration({}, { localRoot, dataRoot }), []);
});

test('additive migration preserves legacy auth/notes/shares/state and stable, provider-scoped file IDs', async t => {
  const { localRoot, nasRoot, mount } = await fixture(t);
  const db = openDatabase(localRoot, { initialPassword: password });
  t.after(() => db.close());
  db.recordFile('', 'same.txt', 5, false);
  db.addNote('persistent note'); db.addLink('https://example.test/fixture');
  db.enableShare('/share/file?name=same.txt');
  db.setState('ui', { folder: '', tab: 'files', view: 'list' });
  db.createSession('synthetic-session', Date.now() + 60_000);
  await writeFile(path.join(localRoot, 'same.txt'), 'local');
  let mounted = true;
  const factories = { local: createLocal, smb: config => createSmb(config, {
    inspect: async () => mounted ? [{ id: '42', parent: '1', root: '/', mountPoint: nasRoot, source: mount.source, type: 'cifs', options: ['rw'], superOptions: ['vers=3.1.1'] }] : [],
    fdMountId: async () => '42',
  }) };
  let registry = createRegistry({ db, localRoot, mounts: [mount], factories });
  t.after(() => registry.close());
  const localId = registry.metadata.forProvider('local').identities('').get('same.txt');
  await registry.withProvider('nas', async store => {
    const saved = await store.uploadStream('', 'same.txt', Readable.from(['remote']));
    registry.metadata.forProvider('nas').recordFile('', saved.name, saved.size, false);
  }, { write: true });
  const nasFiles = registry.metadata.forProvider('nas');
  const nasId = nasFiles.identities('').get('same.txt');
  assert.notEqual(nasId, localId);
  await registry.update({ id: 'nas', action: 'update', makeDefault: true, label: 'My NAS' });
  assert.equal(registry.defaultProvider(), 'nas');
  assert.equal(await readFile(path.join(localRoot, 'same.txt'), 'utf8'), 'local');
  await registry.withProvider('nas', async store => {
    const size = (await store.stat('', 'same.txt')).size;
    await store.rename('', 'same.txt', 'renamed.txt');
    nasFiles.moveFile('', 'same.txt', '', 'renamed.txt', size, false);
    assert.equal(nasFiles.identities('').get('renamed.txt'), nasId);
    const next = await store.move('', 'folder', 'renamed.txt');
    nasFiles.moveFile('', 'renamed.txt', 'folder', next, size, false);
    assert.equal(nasFiles.identities('folder').get(next), nasId);
  }, { write: true });
  mounted = false;
  await assert.rejects(registry.withProvider('nas', async store => {
    const entries = await store.list('folder');
    nasFiles.syncFolder('folder', entries);
  }));
  assert.equal(nasFiles.identities('folder').get('renamed.txt'), nasId); // No outage-driven metadata deletion.
  assert.equal((await registry.settings()).providers.find(provider => provider.id === 'nas').status, 'mount-unavailable');
  await assert.rejects(registry.update({ id: 'nas', action: 'update', enabled: false }), error => error.status === 409);
  await registry.update({ id: 'local', action: 'update', makeDefault: true });
  await registry.update({ id: 'nas', action: 'update', enabled: false });
  await assert.rejects(registry.withProvider('nas', () => {}), error => error.code === 'disabled-provider');
  const operation = registry.metadata.beginOperation('nas', 'upload', { name: 'interrupted.txt' });
  assert.ok(operation);
  registry.close();
  registry = createRegistry({ db, localRoot, mounts: [mount], factories });
  assert.equal(registry.metadata.needsReview(), 1);
  assert.equal(registry.metadata.forProvider('local').identities('').get('same.txt'), localId);
  assert.equal(registry.metadata.forProvider('nas').identities('folder').get('renamed.txt'), nasId);
  assert.equal(registry.metadata.provider('nas').label, 'My NAS');
  assert.equal(registry.metadata.provider('nas').enabled, 0);
  assert.equal(db.listNotes()[0].text, 'persistent note');
  assert.equal(db.listLinks().length, 1);
  assert.ok(db.isShared('/share/file?name=same.txt'));
  assert.ok(db.getSession('synthetic-session'));
  assert.equal(db.getState('ui').view, 'list');
  const inspection = new DatabaseSync(db.file);
  try {
    assert.equal(inspection.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count, 2);
    assert.equal(inspection.prepare('SELECT COUNT(*) AS count FROM files').get().count, 1);
  } finally { inspection.close(); }
  assert.throws(() => createRegistry({ db, localRoot, mounts: [{ ...mount, source: '//different/share' }], factories }), /cannot be retargeted/);
});

test('file Trash stays on SMB, survives a restart and outage, and restores without overwriting', async t => {
  const { localRoot, nasRoot, mount } = await fixture(t);
  const db = openDatabase(localRoot, { initialPassword: password });
  let mounted = true;
  const factories = { local: createLocal, smb: config => createSmb(config, {
    inspect: async () => mounted ? [{ id: '42', parent: '1', root: '/', mountPoint: nasRoot, source: mount.source, type: 'cifs', options: ['rw'], superOptions: ['vers=3.1.1'] }] : [],
    fdMountId: async () => '42',
  }) };
  let registry = createRegistry({ db, localRoot, mounts: [mount], factories });
  t.after(() => { registry.close(); db.close(); });
  const name = 'report.txt', trashId = randomUUID(), folder = 'work';
  const trashPath = path.join(nasRoot, '.dropfiles-trash', trashId, 'data');
  await writeFile(path.join(localRoot, name), 'local');
  await mkdir(path.join(nasRoot, folder));
  await writeFile(path.join(nasRoot, folder, name), 'on NAS');
  await registry.withProvider('nas', async store => {
    await store.trashFile(folder, name, trashId, () => registry.metadata.stageFileTrash(trashId, store.id, folder, name));
    registry.metadata.finishFileTrash(trashId, store.id, folder, name);
    assert.deepEqual(await store.list(folder), []);
    await assert.rejects(store.list('.dropfiles-trash'));
  }, { write: true });
  assert.equal(await readFile(trashPath, 'utf8'), 'on NAS');
  assert.equal(await readFile(path.join(localRoot, name), 'utf8'), 'local');
  registry.close();
  registry = createRegistry({ db, localRoot, mounts: [mount], factories });
  const entry = registry.metadata.fileTrash(trashId);
  assert.equal(entry.state, 'ready');
  mounted = false;
  await assert.rejects(registry.withProvider(entry.provider_id, store => store.purgeFile(trashId), { write: true }), { code: 'mount-unavailable' });
  assert.equal(registry.metadata.listFileTrash().length, 1);
  mounted = true;
  await rm(path.join(nasRoot, folder), { recursive: true });
  const restore = () => registry.withProvider(entry.provider_id, store => store.restoreFile(trashId, folder, name), { write: true });
  await assert.rejects(restore(), { code: 'restore-folder' });
  await mkdir(path.join(nasRoot, folder));
  await writeFile(path.join(nasRoot, folder, name), 'replacement');
  await assert.rejects(restore(), { code: 'restore-conflict' });
  assert.equal(await readFile(path.join(nasRoot, folder, name), 'utf8'), 'replacement');
  assert.equal(await readFile(trashPath, 'utf8'), 'on NAS');
  await rm(path.join(nasRoot, folder, name));
  const info = await restore();
  registry.metadata.finishFileRestore(entry, info.size, false);
  assert.equal(await readFile(path.join(nasRoot, folder, name), 'utf8'), 'on NAS');
  assert.equal(registry.metadata.listFileTrash().length, 0);
  await assert.rejects(readFile(trashPath), { code: 'ENOENT' });
  await registry.withProvider('nas', async store => {
    await store.trashFile(folder, name, trashId, () => registry.metadata.stageFileTrash(trashId, store.id, folder, name));
    registry.metadata.finishFileTrash(trashId, store.id, folder, name);
    await store.purgeFile(trashId);
    registry.metadata.forgetFileTrash(trashId);
    await assert.rejects(store.stat(folder, name));
  }, { write: true });
  await assert.rejects(readFile(trashPath), { code: 'ENOENT' });
});

async function start(t, { localRoot, env }) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--bind', '127.0.0.1', '--port', '0', '--folder', localRoot], { cwd: ROOT, env });
  let output = '';
  child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      try { await exited; } finally { clearTimeout(timer); }
    }
  });
  for (let attempt = 0; attempt < 200; attempt++) {
    const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (match) return { base: `http://127.0.0.1:${match[1]}`, output };
    if (child.exitCode !== null) return { output };
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Storage test server did not start.');
}
function cleanEnv() {
  const env = { ...process.env };
  for (const name of ['ADMIN_PASSWORD_FILE', 'REQUIRE_HTTPS', 'PUBLIC_BASE_URL', 'TRUSTED_PROXY', 'TRUSTED_ORIGINS', 'PUBLIC_SHARING_ENABLED', 'DATA_DIR', 'SMB_MOUNTS_FILE', 'ALLOWED_STORAGE_ROOTS']) delete env[name];
  return env;
}

test('HTTP storage settings stay private; an offline default never falls back, while local files/notes still work', async t => {
  const { temp, localRoot, nasRoot, mount } = await fixture(t);
  const config = path.join(temp, 'mounts.json');
  const { type, ...configuration } = mount;
  await writeFile(config, JSON.stringify([configuration]));
  const db = openDatabase(localRoot, { initialPassword: password });
  db.setState('storage-default', 'nas'); // Simulate a previously selected NAS that is now unmounted.
  db.addNote('available locally');
  const registered = createRegistry({ db, localRoot, mounts: [mount] });
  registered.metadata.forProvider('nas').recordFile('', 'remote.txt', 10, false);
  const shareKey = '/share/file?name=remote.txt&provider=nas';
  db.enableShare(shareKey);
  const trashId = randomUUID();
  registered.metadata.stageFileTrash(trashId, 'nas', '', 'archived.txt');
  registered.metadata.finishFileTrash(trashId, 'nas', '', 'archived.txt');
  registered.close(); db.close();
  const { base } = await start(t, { localRoot, env: { ...cleanEnv(), SMB_MOUNTS_FILE: config, ALLOWED_STORAGE_ROOTS: JSON.stringify([nasRoot]) } });
  assert.ok(base);
  const jsonHeaders = { 'Content-Type': 'application/json', 'X-Dropfiles-Upload': '1' };
  let cookie = '';
  const call = (route, init = {}) => fetch(base + route, { ...init, headers: { ...init.headers, ...(cookie ? { Cookie: cookie } : {}) } });
  const post = (route, body) => call(route, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) });
  assert.equal((await call('/api/storage')).status, 401);
  assert.equal((await call('/api/trash')).status, 401);
  assert.equal((await post('/api/trash/files', { key: `file:${trashId}`, action: 'purge' })).status, 401);
  assert.equal((await call('/api/files?name=unauthorized.txt&provider=nas', { method: 'POST', body: 'no' })).status, 401);
  const login = await post('/api/auth/login', { username: 'admin', password });
  cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('/api/storage')).status, 401); // Forced password change still gates plugin settings.
  const changed = await post('/api/auth/change-password', { password: 'changed-storage-password' });
  cookie = changed.headers.get('set-cookie').split(';')[0];
  const response = await call('/api/storage');
  const settings = await response.json();
  assert.equal(settings.defaultProvider, 'nas');
  assert.equal(settings.providers.find(provider => provider.id === 'nas').status, 'mount-unavailable');
  assert.ok(!JSON.stringify(settings).includes(nasRoot));
  assert.ok(!JSON.stringify(settings).includes('//fixture/share'));
  const shareState = `/api/share?key=${encodeURIComponent(shareKey)}`;
  assert.equal((await (await call(shareState)).json()).enabled, true);
  assert.equal((await fetch(base + shareKey, { redirect: 'manual' })).status, 503);
  assert.equal((await post('/api/share', { key: shareKey, enabled: false })).status, 200);
  assert.equal((await (await call(shareState)).json()).enabled, false);
  assert.equal((await fetch(base + shareKey, { redirect: 'manual' })).status, 302);
  const upload = (name, provider) => call(`/api/files?name=${name}${provider ? `&provider=${provider}` : ''}`, { method: 'POST', headers: { 'X-Dropfiles-Upload': '1', 'Content-Type': 'application/octet-stream' }, body: 'fixture bytes' });
  assert.equal((await upload('never-fallback.txt')).status, 503);
  await assert.rejects(readFile(path.join(localRoot, 'never-fallback.txt')));
  await assert.rejects(readFile(path.join(nasRoot, 'never-fallback.txt')));
  assert.equal((await upload('local.txt', 'local')).status, 201);
  assert.equal(await (await call('/api/download?name=local.txt')).text(), 'fixture bytes');
  const [trashEntry] = await (await call('/api/trash')).json();
  assert.equal(trashEntry.provider, 'nas');
  assert.equal(trashEntry.label, 'archived.txt');
  for (const action of ['restore', 'purge']) {
    const result = await post('/api/trash/files?provider=local', { key: trashEntry.key, action });
    assert.equal(result.status, 503);
  }
  assert.deepEqual(await (await call('/api/trash')).json(), [trashEntry]);
  await assert.rejects(readFile(path.join(localRoot, 'archived.txt')), { code: 'ENOENT' });
  assert.equal((await call('/api/images?provider=nas')).status, 503);
  assert.equal((await call('/api/search?q=local&provider=nas')).status, 503);
  const localSearch = await (await call('/api/search?q=local&provider=local')).json();
  assert.deepEqual(localSearch.matches.map(file => file.name), ['local.txt']);
  assert.equal((await call('/api/notes')).status, 200);
  assert.equal((await post('/api/storage', { id: 'nas', action: 'update', root: '/arbitrary' })).status, 400);
  assert.equal((await post('/api/storage', { id: 'nas', action: 'update', makeDefault: true })).status, 503);
  assert.equal((await post('/api/storage', { id: 'local', action: 'update', makeDefault: true })).status, 200);
  assert.equal((await post('/api/storage', { id: 'nas', action: 'update', enabled: false })).status, 200);
  assert.equal((await upload('disabled.txt', 'nas')).status, 503);
  assert.equal((await post('/api/group?provider=local', { source: '', target: 'folder', targetProvider: 'nas', names: ['local.txt'] })).status, 409);
  assert.equal((await post('/api/storage', { id: 'nas', action: 'test' })).status, 200);
});

test('DATA_DIR is opt-in and never silently replaces an existing legacy database with an empty one', async t => {
  const { localRoot, dataRoot } = await fixture(t);
  const db = openDatabase(localRoot, { initialPassword: password });
  db.addNote('legacy data must survive'); db.close();
  const result = await start(t, { localRoot, env: { ...cleanEnv(), DATA_DIR: dataRoot } });
  assert.ok(!result.base);
  assert.match(result.output, /Legacy metadata exists/);
  await assert.rejects(readFile(databasePath(dataRoot)));
  const original = openDatabase(localRoot, { passwordFile: null });
  try { assert.equal(original.listNotes()[0].text, 'legacy data must survive'); } finally { original.close(); }
});
