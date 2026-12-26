import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getSystemErrorName } from 'node:util';

// Node's fs.rename can overwrite a destination created after an existence check.
// Linux renameat2(RENAME_NOREPLACE) makes that check atomic, including on CIFS.
// Pass directory FDs explicitly: /proc/self/fd paths refer to the parent lease
// and must not be resolved as paths in the child process.
const script = `import ctypes, errno, os, sys
libc = ctypes.CDLL(None, use_errno=True)
fn = getattr(libc, 'renameat2', None)
if fn is None:
    print(errno.ENOSYS)
else:
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    result = fn(3, os.fsencode(sys.argv[1]), 4, os.fsencode(sys.argv[2]), 1)
    print(ctypes.get_errno() if result != 0 else 0)
`;

const failure = code => Object.assign(new Error('Native no-overwrite rename failed.'), { code });
export const canCopyInsteadOfRename = error => ['EXDEV', 'ENOSYS', 'EOPNOTSUPP', 'ENOTSUP', 'EINVAL'].includes(error.code);

export async function nativeRenameNoReplace(source, destination, { signal } = {}) {
  signal?.throwIfAborted();
  if (process.platform !== 'linux') throw failure('ENOSYS');
  let from, to;
  try {
    const directory = file => {
      const parent = path.dirname(file);
      // The verified SMB lease itself is intentionally a procfs FD symlink.
      const noFollow = /^\/proc\/self\/fd\/\d+$/.test(parent) ? 0 : constants.O_NOFOLLOW;
      return open(parent, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
    };
    from = await directory(source);
    to = await directory(destination);
    signal?.throwIfAborted();
    // Once the syscall starts, wait for its result rather than killing the helper:
    // cancellation must not turn a completed rename into an uncertain copy retry.
    const errno = await new Promise((resolve, reject) => {
      const child = spawn('python3', ['-I', '-S', '-c', script, path.basename(source), path.basename(destination)], {
        stdio: ['ignore', 'pipe', 'ignore', from.fd, to.fd],
      });
      let output = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { output += chunk; });
      child.once('error', error => reject(error.code === 'ENOENT' ? failure('ENOSYS') : error));
      child.once('close', code => {
        if (code !== 0 || !/^\d+\s*$/.test(output)) { reject(failure('EIO')); return; }
        resolve(Number(output.trim()));
      });
    });
    if (errno) throw failure(getSystemErrorName(-errno));
  } finally {
    await from?.close();
    await to?.close();
  }
}
