import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { folderPath, validName } from './filesystem.mjs';

const MAX_ENTRIES = 5000;
const MAX_HITS = 100;
const MAX_CONTENT_FILES = 40;
const MAX_CONTENT_BYTES = 48 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const CONTENT_TYPES = new Set(['docx', 'xlsx', 'pdf', 'epub', 'mobi']);
const types = [
  ['Image', 'png jpg jpeg gif avif webp svg heic heif bmp tif tiff ico'],
  ['Video', 'mp4 webm mkv mov avi m4v'],
  ['Audio', 'mp3 m4a wav flac ogg oga opus aac'],
  ['Document', 'doc docx odt rtf pdf txt md'],
  ['Spreadsheet', 'xls xlsx ods csv tsv'],
  ['E-book', 'epub mobi azw azw3'],
  ['Archive', 'zip gz tar rar 7z'],
];
const labels = new Map(types.flatMap(([label, extensions]) => extensions.split(' ').map(ext => [ext, label])));
const normalize = value => value.normalize('NFKC').toLowerCase();

export async function searchStorage(store, query, includeContent) {
  const terms = normalize(query).trim().split(/\s+/);
  const matches = [], candidates = [];
  let walked = 0, contentBytes = 0, contentOmitted = 0, partial = false;
  const queue = [''];
  const deadline = Date.now() + 8_000;
  walk: while (queue.length && walked < MAX_ENTRIES) {
    if (Date.now() >= deadline) { partial = true; break; }
    store.signal?.throwIfAborted();
    const folder = queue.shift();
    const names = [];
    let pending = false, incomplete = false;
    try {
      const target = await folderPath(store.root, folder);
      for await (const entry of await opendir(target)) {
        store.signal?.throwIfAborted();
        if (++walked > MAX_ENTRIES) { partial = incomplete = true; break; }
        if (Date.now() >= deadline) { partial = true; break walk; }
        if (store.copy && entry.name.startsWith('.dropfiles-pending-')) pending = true;
        if (validName(entry.name) && (entry.isFile() || entry.isDirectory())) names.push(entry);
      }
      for (const entry of names.sort((a, b) => a.name.localeCompare(b.name))) {
        store.signal?.throwIfAborted();
        if (Date.now() >= deadline) { partial = true; break walk; }
        const name = entry.name;
        if (entry.isDirectory()) {
          const next = folder ? `${folder}/${name}` : name;
          if (next.split('/').length <= 24) queue.push(next);
          else partial = true;
          continue;
        }
        // Interrupted SMB publications are never search results. A partial
        // directory walk cannot rule out an unseen publication marker either.
        if (pending || (store.copy && incomplete)) { partial = true; continue; }
        let info;
        try { info = await lstat(path.join(target, name)); }
        catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        if (!info.isFile() || info.isSymbolicLink()) continue;
        const extension = path.extname(name).slice(1).toLowerCase();
        const type = labels.get(extension) ?? 'File';
        const item = { name, folder, size: info.size, type, createdAt: info.birthtimeMs, modifiedAt: info.mtimeMs };
        const sizeTerms = `${info.size} bytes ${(info.size / 1024).toFixed(1)} KB ${(info.size / 1024 ** 2).toFixed(1)} MB`;
        const dates = [info.birthtimeMs, info.mtimeMs].map(time => new Date(time).toISOString().slice(0, 10));
        const meta = normalize([name, folder || 'Root', extension, type, sizeTerms, ...dates].join('\n'));
        if (terms.every(term => meta.includes(term))) {
          if (matches.length < MAX_HITS) matches.push(item);
          else partial = true;
        } else if (includeContent && CONTENT_TYPES.has(extension)) {
          if (candidates.length < MAX_CONTENT_FILES && item.size <= MAX_FILE_BYTES && contentBytes + item.size <= MAX_CONTENT_BYTES) {
            candidates.push(item);
            contentBytes += item.size;
          } else contentOmitted++;
        }
      }
    } catch (err) {
      if (!folder || (err.code !== 'ENOENT' && err.message !== 'invalid-folder')) throw err;
      partial = true;
    }
  }
  return { matches, candidates, partial: partial || queue.length > 0, contentOmitted };
}
