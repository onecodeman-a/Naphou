export class StorageError extends Error {
  constructor(code, message, status = 503) { super(message); this.name = 'StorageError'; this.code = code; this.status = status; }
}
export function storageError(error) {
  if (error instanceof StorageError) return error;
  if (['ENOSPC', 'EDQUOT'].includes(error.code)) return new StorageError('storage-full', 'Storage is full or its quota is exhausted. Free space and retry.', 507);
  if (['EROFS', 'EACCES', 'EPERM'].includes(error.code)) return new StorageError('storage-permission', 'Storage is read-only or access was denied. Check host/NAS permissions.', 403);
  if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code) || error.message === 'invalid-folder') return new StorageError('not-found', 'File or folder is not available.', 404);
  if (error.code === 'EEXIST') return new StorageError('conflict', 'An item with that name already exists.', 409);
  if (error.code === 'EBUSY') return new StorageError('in-use', 'The file is in use by another app or device. Close it, then retry.', 409);
  if (error.name === 'AbortError') return new StorageError('cancelled', 'Storage operation was cancelled.', 408);
  const unavailable = new StorageError('storage-unavailable', 'Storage operation failed. Check the connection, permissions and free space, then retry.');
  unavailable.cause = error;
  return unavailable;
}
