import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rename, rm, symlink, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createProvider, parseMountInfo, mountFor, assertLocalMetadata } from './index.mjs';
import { createProvider as createLocal } from '../../storage/local.mjs';
import { filesystemProvider } from '../../storage/filesystem.mjs';
import { storageError } from '../../storage/errors.mjs';

async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'naphou-smb-'));
  const root = path.join(temp, 'mount');
  await mkdir(root);
  t.after(() => rm(temp, { recursive: true, force: true }));
  const mount = { id: '42', parent: '1', root: '/', mountPoint: root, options: ['rw'], type: 'cifs', source: '//fixture/share', superOptions: ['rw', 'vers=3.1.1'] };
  let mounted = true;
  const provider = createProvider({ id: 'nas', root, source: mount.source }, { inspect: async () => mounted ? [mount] : [], fdMountId: async () => mount.id });
  return { temp, root, mount, provider, disconnect: () => { mounted = false; }, reconnect: () => { mounted = true; } };
}
async function bytes(result) {
  const chunks = [];
  for await (const chunk of result.stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

for (const type of ['local', 'smb']) test(`${type} plugin contract: streaming CRUD, duplicates, conflict safety, folders and cancellation`, async t => {
  const fixtureData = await fixture(t);
  const { root } = fixtureData;
  const provider = type === 'smb' ? fixtureData.provider : createLocal({ root });
  assert.equal(provider.apiVersion, 1);
  assert.equal(provider.capabilities.crossProviderMove, false);
  assert.equal((await provider.testConnection({ write: true })).status, 'ready');
  const first = await provider.uploadStream('', 'sample.txt', Readable.from(['one', ' two']));
  assert.deepEqual(first, { name: 'sample.txt', size: 7 });
  assert.equal((await provider.uploadStream('', 'sample.txt', Readable.from(['duplicate']))).name, 'sample (1).txt');
  assert.equal((await bytes(await provider.downloadStream('', 'sample.txt'))).toString(), 'one two');
  const slice = await provider.withAccess(store => store.downloadStream('', 'sample.txt', {
    verifyHeader: bytes => bytes.toString() === 'one two', selectRange: size => ({ start: 4, end: size - 1 }),
  }));
  assert.equal(slice.size, 7);
  assert.equal((await bytes(slice)).toString(), 'two');
  await assert.rejects(provider.withAccess(store => store.downloadStream('', 'sample.txt', {
    verifyHeader: () => false,
  })), { code: 'unsupported-preview' });
  assert.equal((await provider.stat('', 'sample.txt')).size, 7);
  assert.deepEqual((await provider.list()).map(file => file.name), ['sample (1).txt', 'sample.txt']);
  await assert.rejects(provider.rename('', 'sample.txt', 'sample (1).txt'), error => error.code === (type === 'smb' ? 'conflict' : 'EEXIST'));
  const beforeRename = await lstat(path.join(root, 'sample.txt'));
  await provider.rename('', 'sample.txt', 'renamed.txt');
  assert.equal(await readFile(path.join(root, 'renamed.txt'), 'utf8'), 'one two');
  assert.equal((await lstat(path.join(root, 'renamed.txt'))).ino, beforeRename.ino);
  await assert.rejects(lstat(path.join(root, 'sample.txt')), { code: 'ENOENT' });
  assert.equal(await provider.move('', 'nested/child', 'renamed.txt'), 'renamed.txt');
  assert.equal((await lstat(path.join(root, 'nested/child', 'renamed.txt'))).ino, beforeRename.ino);
  assert.equal((await bytes(await provider.downloadStream('nested/child', 'renamed.txt'))).toString(), 'one two');
  await provider.delete('nested/child', 'renamed.txt');
  assert.deepEqual(await provider.list('nested/child'), []);
  await assert.rejects(provider.uploadStream('../outside', 'x.txt', Readable.from(['no'])));
  await assert.rejects(provider.uploadStream('', '.dropfiles-data.sqlite', Readable.from(['no'])));
  const outside = path.join(fixtureData.temp, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.txt'), 'private fixture');
  await symlink(outside, path.join(root, 'escape'), 'dir');
  await assert.rejects(provider.downloadStream('escape', 'secret.txt'));
  const controller = new AbortController();
  const input = Readable.from((async function* () { yield 'partial'; controller.abort(); yield 'never published'; })());
  await assert.rejects(provider.uploadStream('', 'cancelled.txt', input, { signal: controller.signal }));
  await assert.rejects(provider.uploadStream('', 'too-large.txt', Readable.from(['12345']), { maxBytes: 4 }));
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.dropfiles-') || name === 'cancelled.txt' || name === 'too-large.txt'));
});

test('mount parser handles escaping, bind roots, stacked mounts and local SQLite protection', async () => {
  const mounts = parseMountInfo('1 1 0:1 / / rw - ext4 /dev/root rw\n42 1 0:42 /folder /storage/my\\040nas rw shared:2 - cifs //fixture/share rw,vers=3.1.1\n43 42 0:1 / /storage/my\\040nas rw - ext4 /dev/local rw');
  assert.equal(mounts[1].mountPoint, '/storage/my nas');
  assert.equal(mounts[1].root, '/folder');
  assert.equal(mountFor('/storage/my nas/sub', mounts).id, '43');
  await assert.rejects(assertLocalMetadata('/storage/my nas', async () => mounts.slice(0, 2)), /local disk/);
  await assertLocalMetadata('/local/database', async () => mounts);
});

test('SMB checks source, dialect, bind root, read-only state and mount ID; no production bypass', async t => {
  const { provider, mount, root } = await fixture(t);
  for (const change of [{ source: '//wrong/share' }, { type: 'ext4' }, { root: '/other' }, { superOptions: ['vers=2.1'] }]) {
    const original = { ...mount };
    Object.assign(mount, change);
    await assert.rejects(provider.uploadStream('', 'blocked.txt', Readable.from(['no'])), error => error.code === 'mount-unavailable');
    Object.assign(mount, original);
  }
  mount.options = ['ro'];
  assert.equal((await provider.testConnection()).status, 'read-only');
  await assert.rejects(provider.uploadStream('', 'blocked.txt', Readable.from(['no'])), error => error.code === 'read-only');
  mount.options = ['rw'];
  const changed = createProvider({ id: 'nas', root, source: mount.source }, { inspect: async () => [mount], fdMountId: async () => 'different' });
  await assert.rejects(changed.list(), error => error.code === 'mount-unavailable');
  assert.deepEqual(await readdir(root), []);
  // The real inspector rejects an ordinary directory even though it exists.
  const actual = createProvider({ id: 'nas', root, source: mount.source });
  await assert.rejects(actual.list(), error => error.code === 'mount-unavailable');
  await assert.rejects(actual.testConnection(), error => error.code === 'mount-unavailable');
});

test('disconnect never writes locally; pinned access survives a simulated mount-point replacement', async t => {
  const { provider, root, disconnect, reconnect } = await fixture(t);
  disconnect();
  await assert.rejects(provider.uploadStream('', 'not-local.txt', Readable.from(['no'])), error => error.code === 'mount-unavailable');
  assert.deepEqual(await readdir(root), []);
  reconnect();
  await provider.withAccess(async scoped => {
    await rename(root, root + '-detached');
    await mkdir(root); // Model the underlying empty local mount point becoming visible.
    disconnect();
    await scoped.uploadStream('', 'pinned.txt', Readable.from(['network fixture']));
    assert.equal(await readFile(path.join(root + '-detached', 'pinned.txt'), 'utf8'), 'network fixture');
    const before = await lstat(path.join(root + '-detached', 'pinned.txt'));
    await scoped.move('', 'nested', 'pinned.txt');
    assert.equal((await lstat(path.join(root + '-detached', 'nested', 'pinned.txt'))).ino, before.ino);
    assert.deepEqual(await readdir(root), []);
  }, { write: true });
  await assert.rejects(provider.list(), error => error.code === 'mount-unavailable');
});

test('interrupted non-atomic publications stay hidden and cannot be downloaded as complete', async t => {
  const { provider, root } = await fixture(t);
  await writeFile(path.join(root, 'partial.txt'), 'partial');
  await writeFile(path.join(root, '.dropfiles-pending-fixture'), JSON.stringify({ name: 'partial.txt' }));
  await assert.rejects(provider.list(), error => error.code === 'pending-transfer');
  await assert.rejects(provider.downloadStream('', 'partial.txt'), error => error.code === 'pending-transfer');
  assert.equal(await readFile(path.join(root, 'partial.txt'), 'utf8'), 'partial'); // No destructive auto-repair.
});

test('SMB rename is a metadata operation and still refuses an occupied name', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'naphou-smb-rename-'));
  const root = path.join(temp, 'mount');
  await mkdir(root);
  t.after(() => rm(temp, { recursive: true, force: true }));
  const store = filesystemProvider({ id: 'nas', type: 'smb', copy: true, acquire: async () => ({ root, close: async () => {} }) });
  const payload = Buffer.alloc(256 * 1024, 9);
  await writeFile(path.join(root, 'big.bin'), payload);
  await writeFile(path.join(root, 'taken.bin'), 'occupied');
  const before = await lstat(path.join(root, 'big.bin'));
  await store.rename('', 'big.bin', 'renamed.bin');
  const after = await lstat(path.join(root, 'renamed.bin'));
  assert.equal(after.ino, before.ino);
  assert.deepEqual(await readFile(path.join(root, 'renamed.bin')), payload);
  await assert.rejects(lstat(path.join(root, 'big.bin')), { code: 'ENOENT' });
  await assert.rejects(store.rename('', 'renamed.bin', 'taken.bin'), { code: 'conflict' });
  assert.equal(await readFile(path.join(root, 'taken.bin'), 'utf8'), 'occupied');
  assert.deepEqual(await readFile(path.join(root, 'renamed.bin')), payload);
});

test('SMB copy fallback reports copied bytes and aborts clean up partial destinations', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dropfiles-move-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = filesystemProvider({ id: 'nas', type: 'smb', copy: true, acquire: async () => ({ root, close: async () => {} }),
    renameNoReplace: async () => { throw Object.assign(new Error('Unsupported native rename'), { code: 'EOPNOTSUPP' }); } });
  const payload = Buffer.alloc(256 * 1024, 7);
  await writeFile(path.join(root, 'data.bin'), payload);
  const updates = [];
  await store.move('', 'nested', 'data.bin', { onProgress: bytes => updates.push(bytes) });
  assert.equal(updates.at(-1), payload.length);
  assert.ok(updates.length > 1);
  assert.ok(updates.every((bytes, index) => index === 0 || bytes > updates[index - 1]));
  assert.deepEqual(await readFile(path.join(root, 'nested', 'data.bin')), payload);
  const controller = new AbortController();
  await assert.rejects(store.move('nested', 'interrupted', 'data.bin', { signal: controller.signal, onProgress: () => controller.abort() }), { code: 'cancelled' });
  assert.deepEqual(await readFile(path.join(root, 'nested', 'data.bin')), payload);
  assert.deepEqual(await readdir(path.join(root, 'interrupted')), []);
});

test('SMB native moves preserve file identity and report completion without copying', async t => {
  const { root, provider } = await fixture(t);
  const payload = Buffer.alloc(256 * 1024, 7);
  await writeFile(path.join(root, 'large.bin'), payload);
  const before = await lstat(path.join(root, 'large.bin'));
  const updates = [];
  assert.equal(await provider.move('', 'nested/deep', 'large.bin', { onProgress: bytes => updates.push(bytes) }), 'large.bin');
  assert.equal((await lstat(path.join(root, 'nested/deep', 'large.bin'))).ino, before.ino);
  assert.deepEqual(updates, [payload.length]);
  assert.deepEqual(await readFile(path.join(root, 'nested/deep', 'large.bin')), payload);
  await assert.rejects(lstat(path.join(root, 'large.bin')), { code: 'ENOENT' });
  // Moving back to the pinned lease root also inherits the correct directory FD.
  assert.equal(await provider.move('nested/deep', '', 'large.bin'), 'large.bin');
  assert.equal((await lstat(path.join(root, 'large.bin'))).ino, before.ino);
});

test('concurrent SMB native moves never overwrite existing files or each other', async t => {
  const { root, provider } = await fixture(t);
  for (const folder of ['first', 'second', 'target']) await mkdir(path.join(root, folder));
  await writeFile(path.join(root, 'target', 'same.txt'), 'existing');
  await writeFile(path.join(root, 'first', 'same.txt'), 'first');
  await writeFile(path.join(root, 'second', 'same.txt'), 'second');
  const sources = await Promise.all(['first', 'second'].map(folder => lstat(path.join(root, folder, 'same.txt'))));
  const results = await Promise.all(['first', 'second'].map(folder => provider.move(folder, 'target', 'same.txt')));
  assert.deepEqual([...results].sort(), ['same (1).txt', 'same (2).txt']);
  assert.equal(await readFile(path.join(root, 'target', 'same.txt'), 'utf8'), 'existing');
  for (let index = 0; index < results.length; index++) {
    assert.equal((await lstat(path.join(root, 'target', results[index]))).ino, sources[index].ino);
    assert.equal(await readFile(path.join(root, 'target', results[index]), 'utf8'), ['first', 'second'][index]);
  }
});

test('SMB native moves safely copy when crossing filesystems or lacking syscall support', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dropfiles-move-fallback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const code of ['EXDEV', 'ENOSYS', 'EINVAL']) {
    await writeFile(path.join(root, 'data.bin'), 'original');
    const store = filesystemProvider({ id: 'nas', type: 'smb', copy: true, acquire: async () => ({ root, close: async () => {} }),
      renameNoReplace: async () => { throw Object.assign(new Error('Unsupported native rename'), { code }); } });
    assert.equal(await store.move('', code, 'data.bin'), 'data.bin');
    assert.equal(await readFile(path.join(root, code, 'data.bin'), 'utf8'), 'original');
    await assert.rejects(lstat(path.join(root, 'data.bin')), { code: 'ENOENT' });
  }
});

test('SMB native move failures do not copy on permission or uncertain errors', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dropfiles-move-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'data.bin'), 'original');
  for (const code of ['EACCES', 'EIO']) {
    const store = filesystemProvider({ id: 'nas', type: 'smb', copy: true, acquire: async () => ({ root, close: async () => {} }),
      renameNoReplace: async () => { throw Object.assign(new Error('Native rename failed'), { code }); } });
    await assert.rejects(store.move('', 'target', 'data.bin'));
    assert.equal(await readFile(path.join(root, 'data.bin'), 'utf8'), 'original');
    assert.deepEqual(await readdir(path.join(root, 'target')), []);
  }
});

test('quota and permission errors are typed', async () => {
  assert.equal(storageError({ code: 'ENOSPC' }).status, 507);
  assert.equal(storageError({ code: 'EDQUOT' }).status, 507);
  assert.equal(storageError({ code: 'EACCES' }).status, 403);
  assert.deepEqual({ code: storageError({ code: 'EBUSY' }).code, status: storageError({ code: 'EBUSY' }).status }, { code: 'in-use', status: 409 });
  const broken = filesystemProvider({ id: 'broken', type: 'smb', acquire: async () => { throw Object.assign(new Error('private path'), { code: 'EDQUOT' }); } });
  await assert.rejects(broken.uploadStream('', 'x', Readable.from(['x'])));
});

test('SMB operations wait for a stream slot, with a bounded and cancellable queue', async t => {
  const { provider, root } = await fixture(t);
  await writeFile(path.join(root, 'fixture.txt'), 'content');
  const active = await provider.downloadStream('', 'fixture.txt');
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const held = provider.withAccess(() => { ready.resolve(); return release.promise; });
  await ready.promise;
  const controller = new AbortController();
  const cancelled = assert.rejects(provider.list('', { signal: controller.signal }), { code: 'cancelled' });
  const started = [];
  const queued = Array.from({ length: 15 }, (_, i) => provider.withAccess(() => { started.push(i); }));
  try {
    await assert.rejects(provider.list(), { code: 'storage-busy' });
    assert.deepEqual(started, []); // Both slots are still occupied.
    controller.abort();
    await cancelled;
    const next = provider.withAccess(() => { started.push(15); });
    active.stream.destroy(); // Closing the preview stream returns its lease.
    await Promise.all([...queued, next]);
    assert.deepEqual(started, Array.from({ length: 16 }, (_, i) => i));
  } finally {
    controller.abort();
    active.stream.destroy();
    release.resolve();
    await held;
    await Promise.allSettled(queued);
  }
  assert.equal((await provider.list())[0].name, 'fixture.txt');
});
