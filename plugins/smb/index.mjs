import { open, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { filesystemProvider } from '../../storage/filesystem.mjs';
import { StorageError } from '../../storage/errors.mjs';

const MAX_ACTIVE_OPERATIONS = 2;
const MAX_QUEUED_OPERATIONS = 16;
const OPERATION_WAIT_MS = 8000;
let activeOperations = 0;
const queue = [];

function reserveSlot() {
  ++activeOperations;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    --activeOperations;
    queue.shift()?.start();
  };
}

async function operationSlot(signal) {
  signal?.throwIfAborted();
  if (activeOperations < MAX_ACTIVE_OPERATIONS) return reserveSlot();
  const busy = () => new StorageError('storage-busy', 'Network storage is busy. Wait for existing operations or check the NAS connection, then retry.');
  if (queue.length >= MAX_QUEUED_OPERATIONS) throw busy();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const drop = error => {
      const index = queue.indexOf(waiter);
      if (index === -1) return;
      queue.splice(index, 1);
      cleanup();
      reject(error);
    };
    const abort = () => drop(signal.reason);
    const timer = setTimeout(() => drop(busy()), OPERATION_WAIT_MS);
    const waiter = { start() { cleanup(); resolve(reserveSlot()); } };
    queue.push(waiter);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export const manifest = Object.freeze({ type: 'smb', name: 'Mounted SMB3', apiVersion: 1 });
const unescapeMount = value => value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)));
export function parseMountInfo(text) {
  return text.trim().split('\n').filter(Boolean).map(line => {
    const [left, right] = line.split(' - ');
    const fields = left.split(' '), fs = right?.split(' ');
    if (fields.length < 6 || !fs || fs.length < 3) throw new Error('Invalid Linux mount table.');
    return { id: fields[0], parent: fields[1], root: unescapeMount(fields[3]), mountPoint: unescapeMount(fields[4]),
      options: fields[5].split(','), type: fs[0], source: unescapeMount(fs[1]), superOptions: fs[2].split(',') };
  });
}
export const readMounts = async () => parseMountInfo(await readFile('/proc/self/mountinfo', { encoding: 'utf8', signal: AbortSignal.timeout(5000) }));
export function mountFor(root, mounts) {
  return mounts.filter(mount => !mounts.some(other => other.id !== mount.id && other.mountPoint === mount.mountPoint && other.parent === mount.id))
    .filter(mount => root === mount.mountPoint || root.startsWith(mount.mountPoint.endsWith('/') ? mount.mountPoint : mount.mountPoint + '/'))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
}
export async function assertLocalMetadata(root, inspect = readMounts) {
  if (process.platform !== 'linux') return; // SMB plugin itself is Linux-only; other local installs remain compatible.
  const mount = mountFor(root, await inspect());
  if (!mount) throw new Error('Cannot verify that SQLite metadata is on local disk.');
  if ( ['cifs', 'smb3', 'nfs', 'nfs4', 'fuse.sshfs'].includes(mount.type)) {
    throw new Error('SQLite metadata must be on local disk. Configure a local DATA_DIR before using network storage.');
  }
}

export function createProvider(config, { inspect = readMounts, platform = process.platform, inProcessProbe = false, fdMountId = async fd => {
  const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8');
  return /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
} } = {}) {
  const unavailable = () => new StorageError('mount-unavailable', 'The configured SMB3 mount is unavailable or changed. Check the host mount and reconnect; no local fallback was used.');
  const verify = mounts => {
    const mount = mountFor(config.root, mounts);
    if (!mount || !['cifs', 'smb3'].includes(mount.type) || mount.source !== config.source || mount.root !== (config.mountRoot ?? '/') ||
        !mount.superOptions.some(option => /^vers=3(?:\.0(?:2)?|\.0\.2|\.1\.1)?$/.test(option))) throw unavailable();
    return mount;
  };
  const driver = filesystemProvider({ id: config.id, type: 'smb', copy: true,
    async acquire({ write, signal }) {
      if (platform !== 'linux') throw new StorageError('unsupported-platform', 'Mounted SMB storage requires Linux mount verification (including Linux containers).');
      const release = await operationSlot(signal);
      try {
        signal?.throwIfAborted();
        const mount = verify(await inspect());
        const readOnly = [...mount.options, ...mount.superOptions].includes('ro');
        if (write && readOnly) throw new StorageError('read-only', 'The SMB mount is read-only. Check host mount options and NAS permissions.', 403);
        signal?.throwIfAborted();
        // Do not follow a configured symlink into an arbitrary host directory.
        if (await realpath(config.root) !== path.resolve(config.root)) throw unavailable();
        const handle = await open(config.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          if (await fdMountId(handle.fd) !== mount.id || verify(await inspect()).id !== mount.id) throw unavailable();
          signal?.throwIfAborted();
          // Directory FD pins the network filesystem even across a lazy unmount. All operations
          // use this path rather than the now potentially-local original mount point.
          return { root: `/proc/self/fd/${handle.fd}`, readOnly, close: async () => { try { await handle.close(); } finally { release(); } } };
        } catch (error) { await handle.close(); throw error; }
      } catch (error) { release(); throw error; }
    },
  });
  // Isolate potentially blocked CIFS health syscalls from the main server's libuv pool.
  // A timed-out worker is killed, and no replacement is spawned until it actually exits.
  let worker;
  if (inspect === readMounts && !inProcessProbe) driver.testConnection = ({ write = false } = {}) => new Promise((resolve, reject) => {
    if (worker) { reject(new StorageError('storage-busy', 'A previous SMB connection check is still stopping. Retry shortly.')); return; }
    const child = fork(new URL('./probe.mjs', import.meta.url), [], { execArgv: [], env: { NODE_ENV: 'production' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    worker = child;
    let reply;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new StorageError('storage-timeout', 'SMB connection check timed out. Check the host mount and NAS connection.')); }, 4000);
    child.once('error', () => { clearTimeout(timer); reject(unavailable()); });
    child.once('exit', () => {
      if (worker === child) worker = null;
      clearTimeout(timer);
      if (reply?.ok) resolve(reply.result);
      else reject(new StorageError(reply?.code || 'storage-unavailable', reply?.message || unavailable().message));
    });
    child.once('message', message => { reply = message; });
    child.send({ config, write });
  });
  return driver;
}
