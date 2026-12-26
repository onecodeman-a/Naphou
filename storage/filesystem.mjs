import { constants } from 'node:fs';
import { open, lstat, readdir, mkdir, unlink, link, rename, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform, Writable } from 'node:stream';
import { StorageError, storageError } from './errors.mjs';
import { nativeRenameNoReplace, canCopyInsteadOfRename } from './native-rename.mjs';

export function validName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !name.startsWith('.') &&
    Buffer.byteLength(name, 'utf8') <= 255 && !/[\/\\\x00-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(name);
}
export function validFolderName(name) { return typeof name === 'string' && name.split('/').every(validName); }
export const validTrashId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
export async function folderPath(root, name = '', create = false, { exactCase = false } = {}) {
  if (name && !validFolderName(name)) throw new Error('invalid-folder');
  let target = root;
  for (const segment of name ? name.split('/') : []) {
    const parent = target;
    target = path.join(target, segment);
    if (create) { try { await mkdir(target); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
    if (exactCase && !(await readdir(parent)).includes(segment)) throw new Error('invalid-folder');
    const info = await lstat(target);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid-folder');
  }
  return target;
}
function durableSink(handle) {
  return new Writable({
    write(chunk, _encoding, callback) {
      (async () => {
        let offset = 0;
        while (offset < chunk.length) {
          const result = await handle.write(chunk, offset, chunk.length - offset);
          if (!result.bytesWritten) throw new Error('Short storage write.');
          offset += result.bytesWritten;
        }
      })().then(() => callback(), callback);
    },
    final(callback) { handle.sync().then(() => callback(), callback); },
  });
}
const pendingFailure = () => new StorageError('pending-transfer', 'A transfer is in progress or was interrupted in this folder. Retry after it finishes; persistent failures need operator inspection. Existing metadata was preserved.', 409);
async function pendingNames(directory, entries) {
  const names = new Set();
  for (const item of entries ?? await readdir(directory)) if (item.startsWith('.dropfiles-pending-')) {
    let handle;
    try {
      handle = await open(path.join(directory, item), constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile() || info.size > 2048) throw pendingFailure();
      const value = JSON.parse(await handle.readFile('utf8'));
      if (!validName(value.name)) throw pendingFailure();
      names.add(value.name);
    } catch { throw pendingFailure(); }
    finally { await handle?.close(); }
  }
  return names;
}
async function exclusiveRename(source, destination) {
  try { await lstat(destination); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await rename(source, destination);
    return;
  }
  const error = new Error('EEXIST');
  error.code = 'EEXIST';
  throw error;
}
export async function exclusiveCopy(source, destination, signal, onProgress) {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  const marker = path.join(path.dirname(destination), `.dropfiles-pending-${randomUUID()}`);
  let output, markerCreated = false, retainMarker = false;
  try {
    if (!(await input.stat()).isFile()) throw new Error('invalid-folder');
    const journal = await open(marker, 'wx', 0o600);
    markerCreated = true;
    try { await journal.writeFile(JSON.stringify({ name: path.basename(destination) })); await journal.sync(); }
    finally { await journal.close(); }
    output = await open(destination, 'wx', 0o600);
    // Serial descriptor I/O bounds NAS thread-pool work as well as memory; do not
    // prefetch another remote read while a remote write is still outstanding.
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      let offset = 0;
      while (offset < bytesRead) {
        signal?.throwIfAborted();
        const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, position + offset);
        if (!bytesWritten) throw new Error('Short storage write.');
        offset += bytesWritten;
      }
      position += bytesRead;
      onProgress?.(position);
    }
    await output.sync();
    await output.close();
    if (!(await readdir(path.dirname(destination))).includes(path.basename(destination))) {
      throw new StorageError('unsupported-name', 'The NAS changed this filename. Choose a portable filename without trailing dots/spaces or reserved characters.', 400);
    }
    await unlink(marker);
  } catch (error) {
    if (output) { try { await unlink(destination); } catch { retainMarker = true; } } // Never remove a pre-existing conflicting file.
    throw error;
  } finally {
    await input.close().catch(() => {}); await output?.close().catch(() => {});
    if (markerCreated && !retainMarker) await unlink(marker).catch(() => {});
  }
}
export async function uniquePublish(source, directory, name, { copy = false, signal, onProgress, renameFile } = {}) {
  if (!validName(name)) throw new Error('invalid-folder');
  const extension = path.extname(name), stem = name.slice(0, name.length - extension.length);
  for (let number = 0; number < 10000; number++) {
    let candidate = name;
    if (number) {
      let suffix = ` (${number})${extension}`;
      if (Buffer.byteLength(suffix) >= 255) suffix = ` (${number})`;
      let prefix = stem;
      while (Buffer.byteLength(prefix + suffix) > 255) prefix = [...prefix].slice(0, -1).join('');
      candidate = prefix + suffix;
    }
    signal?.throwIfAborted();
    try {
      if (renameFile) await renameFile(source, path.join(directory, candidate), { signal });
      else if (copy) await exclusiveCopy(source, path.join(directory, candidate), signal, onProgress);
      else await link(source, path.join(directory, candidate));
      return candidate;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new StorageError('too-many-files', 'Too many duplicate filenames.', 409);
}

// Contract v1. A lease is request-scoped: SMB pins the verified mount with a directory FD.
// Stream consumers must open their file descriptors before the lease callback completes.
export function filesystemProvider({ id, type, acquire, copy = false, renameNoReplace = nativeRenameNoReplace }) {
  return {
    id, type, apiVersion: 1,
    capabilities: Object.freeze({ streaming: true, folders: true, rename: true, move: true, filesystemLease: true, crossProviderMove: false }),
    async withAccess(action, { write = false, signal } = {}) {
      signal?.throwIfAborted();
      let lease;
      try { lease = await acquire({ write, signal }); }
      catch (error) { if (type === 'smb') throw storageError(error); throw error; }
      const root = lease.root;
      const streams = new Set();
      let finished = false, released = false;
      const release = async () => { if (!released) { released = true; await lease.close(); } };
      const track = stream => {
        streams.add(stream);
        stream.once('close', () => { streams.delete(stream); if (finished && !streams.size) void release().catch(() => {}); });
        return stream;
      };
      const filePath = async (folder, name) => {
        if (!validName(name)) throw new Error('invalid-folder');
        return path.join(await folderPath(root, folder, false, { exactCase: copy }), name);
      };
      const regular = async (folder, name) => {
        const file = await filePath(folder, name);
        if (copy) {
          const directory = path.dirname(file);
          const names = await readdir(directory);
          if ((await pendingNames(directory, names)).size) throw pendingFailure();
          if (!names.includes(name)) throw new Error('invalid-folder');
        }
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error('invalid-folder');
        return { file, info };
      };
      const trashDirectory = async (trashId, create = false) => {
        if (!validTrashId(trashId)) throw new StorageError('invalid-trash', 'Invalid file trash entry.', 400);
        const base = path.join(root, '.dropfiles-trash');
        if (create) {
          try { await mkdir(base, { mode: 0o700 }); }
          catch (err) { if (err.code !== 'EEXIST') throw err; }
        }
        const dir = path.join(base, trashId);
        const check = async directory => {
          const info = await lstat(directory);
          if (!info.isDirectory() || info.isSymbolicLink()) throw new StorageError('invalid-trash', 'The storage trash path is not a directory. Operator inspection is required.', 409);
        };
        await check(base);
        if (create) await mkdir(dir, { mode: 0o700 });
        await check(dir);
        return dir;
      };
      const trashedFile = async trashId => {
        const dir = await trashDirectory(trashId);
        const file = path.join(dir, 'data');
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink()) throw new StorageError('invalid-trash', 'The trashed file is not a regular file. Operator inspection is required.', 409);
        return { dir, file, info };
      };
      const scoped = {
        id, type, root, copy, signal, readOnly: Boolean(lease.readOnly), capabilities: this.capabilities,
        publish: (source, directory, name) => uniquePublish(source, directory, name, { copy, signal }),
        async list(folder = '') {
          const directory = await folderPath(root, folder, false, { exactCase: copy });
          const items = await readdir(directory, { withFileTypes: true });
          if (copy && (await pendingNames(directory, items.map(item => item.name))).size) throw pendingFailure();
          const entries = [];
          for (const item of items) {
            if (!validName(item.name) || item.isSymbolicLink()) continue;
            // Never interpret a failed remote stat as a deleted file.
            const info = await lstat(path.join(directory, item.name));
            if (info.isFile()) entries.push({ name: item.name, size: info.size, createdAt: info.birthtimeMs, modifiedAt: info.mtimeMs });
          }
          return entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
        },
        async stat(folder, name) { return (await regular(folder, name)).info; },
        async uploadStream(folder, name, input, { maxBytes = 256 * 1024 * 1024, signal: uploadSignal = signal } = {}) {
          const directory = await folderPath(root, folder, false, { exactCase: copy });
          const temp = path.join(root, `.dropfiles-${randomUUID()}`);
          let bytes = 0;
          const handle = await open(temp, 'wx', 0o600);
          try {
            const limiter = new Transform({ transform(chunk, _encoding, callback) {
              bytes += chunk.length;
              callback(bytes > maxBytes ? new StorageError('too-large', 'Files must be 256 MiB or smaller.', 413) : null, chunk);
            } });
            await pipeline(input, limiter, durableSink(handle), { signal: uploadSignal });
            await handle.close();
            const saved = await uniquePublish(temp, directory, name, { copy, signal: uploadSignal });
            return { name: saved, size: bytes };
          } finally { await handle.close().catch(() => {}); await unlink(temp).catch(() => {}); }
        },
        async downloadStream(folder, name, { selectRange, verifyHeader, head = false } = {}) {
          const { file } = await regular(folder, name);
          const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const info = await handle.stat();
            if (!info.isFile()) throw new Error('invalid-folder');
            if (verifyHeader) {
              // Leave room for EBML fields or an Ogg page's segment table.
              const header = Buffer.alloc(384);
              const { bytesRead } = await handle.read(header, 0, header.length, 0);
              if (!verifyHeader(header.subarray(0, bytesRead))) {
                throw new StorageError('unsupported-preview', 'This file cannot be previewed. Download it instead.', 415);
              }
            }
            const range = selectRange?.(info.size);
            if (head || range === null) {
              await handle.close();
              return { size: info.size, range };
            }
            return { stream: track(handle.createReadStream({ signal, ...range })), size: info.size, range };
          } catch (error) { await handle.close(); throw error; }
        },
        async delete(folder, name) { await unlink((await regular(folder, name)).file); },
        async trashFile(folder, name, trashId, beforeMove) {
          const { file } = await regular(folder, name);
          const dir = await trashDirectory(trashId, true);
          try {
            beforeMove();
            // This directory was exclusively created for this entry, on this same provider.
            await rename(file, path.join(dir, 'data'));
          } catch (err) { await rmdir(dir).catch(() => {}); throw err; }
        },
        async restoreFile(trashId, folder, name) {
          const { dir, file, info } = await trashedFile(trashId);
          let destination;
          try { destination = await filePath(folder, name); }
          catch (err) {
            if (err.code !== 'ENOENT' && err.message !== 'invalid-folder') throw err;
            throw new StorageError('restore-folder', 'The original folder is unavailable. Recreate it before restoring this file.', 409);
          }
          if (copy && (await pendingNames(path.dirname(destination))).size) throw pendingFailure();
          try {
            if (copy) await exclusiveCopy(file, destination, signal);
            else await link(file, destination);
          } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            throw new StorageError('restore-conflict', 'A file or folder already has this name. Move or rename it before restoring.', 409);
          }
          try { await unlink(file); }
          catch {
            // Never roll back by deleting a visible destination after it has been published.
            throw new StorageError('restore-cleanup', 'The file was published but trash cleanup could not be confirmed. Operator inspection is required.', 500);
          }
          await rmdir(dir).catch(() => {});
          return info;
        },
        async purgeFile(trashId) {
          const { dir, file } = await trashedFile(trashId);
          await unlink(file);
          await rmdir(dir).catch(() => {});
        },
        async rename(folder, name, newName) {
          const { file } = await regular(folder, name);
          const destination = await filePath(folder, newName);
          if (name === newName) return newName;
          // SMB shares often lack hard links, but rename is a metadata operation.
          // Copying the bytes would make large-file renames scale with size.
          if (copy) {
            await exclusiveRename(file, destination);
            if (!(await readdir(path.dirname(destination))).includes(newName)) {
              throw new StorageError('unsupported-name', 'The NAS changed this filename. Choose a portable filename without trailing dots/spaces or reserved characters.', 400);
            }
            return newName;
          }
          await link(file, destination);
          try { await unlink(file); } catch (error) { await unlink(destination).catch(() => {}); throw error; }
          return newName;
        },
        async move(sourceFolder, targetFolder, name, { onProgress } = {}) {
          const { file, info } = await regular(sourceFolder, name);
          const directory = await folderPath(root, targetFolder, true, { exactCase: copy });
          if (copy) {
            if ((await pendingNames(directory)).size) throw pendingFailure();
            let renamed;
            try {
              renamed = await uniquePublish(file, directory, name, { signal, renameFile: renameNoReplace });
            } catch (error) {
              // Only known unsupported/cross-filesystem outcomes can safely retry.
              // Permission, disconnect, and uncertain helper failures leave the
              // operation failed instead of silently starting a second transfer.
              if (!canCopyInsteadOfRename(error)) throw error;
            }
            if (renamed !== undefined) {
              if (!(await readdir(directory)).includes(renamed)) {
                throw new StorageError('unsupported-name', 'The NAS changed this filename. Choose a portable filename without trailing dots/spaces or reserved characters.', 400);
              }
              onProgress?.(info.size);
              return renamed; // Native rename already removed the source name.
            }
          }
          const candidate = await uniquePublish(file, directory, name, { copy, signal, onProgress });
          try { await unlink(file); } catch (error) { await unlink(path.join(directory, candidate)).catch(() => {}); throw error; }
          return candidate;
        },
      };
      try { signal?.throwIfAborted(); return await action(scoped); }
      catch (error) { if (type === 'smb' || error instanceof StorageError) throw storageError(error); throw error; }
      finally { finished = true; if (!streams.size) await release(); }
    },
    async testConnection({ write = false } = {}) {
      return this.withAccess(async scoped => {
        await readdir(scoped.root); // A mount entry alone is not a connection test.
        if (write) {
          const probe = path.join(scoped.root, `.dropfiles-probe-${randomUUID()}`);
          const handle = await open(probe, 'wx', 0o600);
          try { await handle.writeFile('naphou storage probe'); await handle.sync(); }
          finally { await handle.close(); await unlink(probe); }
        }
        return scoped.readOnly ? { status: 'read-only', message: 'Storage is available for reading, but the host mount is read-only.' }
          : { status: 'ready', message: write ? 'Read/write connection verified.' : 'Storage is available.' };
      }, { write });
    },
    // Convenience contract methods; core can share one lease across a batch/ZIP.
    list(folder, options) { return this.withAccess(store => store.list(folder), options); },
    stat(folder, name, options) { return this.withAccess(store => store.stat(folder, name), options); },
    uploadStream(folder, name, input, options) { return this.withAccess(store => store.uploadStream(folder, name, input, options), { ...options, write: true }); },
    downloadStream(folder, name, options) { return this.withAccess(store => store.downloadStream(folder, name), options); },
    delete(folder, name, options) { return this.withAccess(store => store.delete(folder, name), { ...options, write: true }); },
    rename(folder, name, next, options) { return this.withAccess(store => store.rename(folder, name, next), { ...options, write: true }); },
    move(source, target, name, options) { return this.withAccess(store => store.move(source, target, name, options), { ...options, write: true }); },
  };
}
