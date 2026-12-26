#!/usr/bin/env node
import http from 'node:http';
import { createReadStream, constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { AuthService } from './auth-service.mjs';
import { openDatabase, databasePath } from './database.mjs';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { verifyPassword } from './auth.mjs';
import { securityConfig, requestIsHttps, validMutation, securityHeaders } from './security.mjs';
import { createRegistry, storageConfiguration, currentStorage, validProviderId } from './storage/registry.mjs';
import { assertLocalMetadata } from './plugins/smb/index.mjs';
import { StorageError, storageError } from './storage/errors.mjs';
import { validName, validFolderName, folderPath, validTrashId } from './storage/filesystem.mjs';
import { searchStorage } from './storage/search.mjs';

const storageRoot = () => currentStorage()?.root ?? rootFolder;
const fileDb = () => storageRegistry.metadata.forProvider(currentStorage()?.id ?? 'local');
const storageFailure = (res, err, status, message) => {
  if (currentStorage()?.type === 'smb' || err instanceof StorageError) {
    const safe = storageError(err);
    if (safe.code === 'storage-unavailable') console.error('Storage operation failed', { code: safe.cause?.code, name: safe.cause?.name });
    error(res, safe.status, safe.message);
  } else {
    if (err?.code) console.error('Storage operation failed', { code: err.code, name: err.name });
    error(res, status, message);
  }
};

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BROWSER = path.join(ROOT, 'dist', 'naphou', 'browser');
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const MAX_NOTE = 4000;
const IMAGE_TYPES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  ['.webp', 'image/webp'], ['.avif', 'image/avif'], ['.bmp', 'image/bmp'], ['.ico', 'image/x-icon'],
  ['.svg', 'image/svg+xml'], ['.tif', 'image/tiff'], ['.tiff', 'image/tiff'], ['.heic', 'image/heic'],
  ['.heif', 'image/heif'], ['.apng', 'image/apng'], ['.jfif', 'image/jpeg'],
]);
const hasFileTypeBox = bytes => bytes.length >= 12 && bytes.toString('latin1', 4, 8) === 'ftyp';
const quickTimeAtoms = new Set(['moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);
function hasQuickTimeHeader(bytes) {
  if (hasFileTypeBox(bytes)) return true;
  if (bytes.length < 8) return false;
  // Older QuickTime files can start directly with an atom instead of ftyp.
  const atom = bytes.toString('latin1', 4, 8);
  if (!quickTimeAtoms.has(atom)) return false;
  const size = bytes.readUInt32BE(0);
  if (size === 1) return bytes.length >= 16 && bytes.readBigUInt64BE(8) >= 16n;
  return size >= 8 || (size === 0 && atom === 'mdat');
}
const oggAudio = { contentType: 'audio/ogg', verifyHeader: bytes => {
  if (bytes.length < 28 || bytes.toString('latin1', 0, 5) !== 'OggS\0') return false;
  const packetStart = 27 + bytes[26];
  return bytes.toString('latin1', packetStart, packetStart + 8) === 'OpusHead' ||
    bytes.toString('latin1', packetStart, packetStart + 7) === '\x01vorbis';
} };
// Inspect only the bounded EBML header prefix, not arbitrary bytes in a track.
function ebmlWidth(first) {
  if (!first) return 0;
  return Math.clz32(first) - 23;
}
function ebmlSize(bytes, offset, limit) {
  const width = ebmlWidth(bytes[offset]);
  if (!width || offset + width > limit) return null;
  const mask = 0xff >>> width;
  let length = bytes[offset] & mask;
  let unknown = length === mask;
  for (let i = 1; i < width; i++) {
    const next = bytes[offset + i];
    length = length * 256 + next;
    unknown &&= next === 0xff;
    if (length > limit) return null;
  }
  const start = offset + width;
  return !unknown && start + length <= limit ? { start, end: start + length } : null;
}
function hasEbmlDocType(bytes, expected) {
  if (bytes.length < 5 || bytes.readUInt32BE(0) !== 0x1a45dfa3) return false;
  const header = ebmlSize(bytes, 4, bytes.length);
  if (!header) return false;
  for (let offset = header.start; offset < header.end;) {
    const width = ebmlWidth(bytes[offset]);
    if (!width || width > 4 || offset + width >= header.end) return false;
    const field = ebmlSize(bytes, offset + width, header.end);
    if (!field) return false;
    if (width === 2 && bytes.readUInt16BE(offset) === 0x4282) {
      return bytes.toString('latin1', field.start, field.end) === expected;
    }
    offset = field.end;
  }
  return false;
}
const PREVIEW_TYPES = new Map([
  ['.mp4', { contentType: 'video/mp4', verifyHeader: hasFileTypeBox }],
  ['.mov', { contentType: 'video/quicktime', verifyHeader: hasQuickTimeHeader }],
  ['.webm', { contentType: 'video/webm', verifyHeader: bytes => hasEbmlDocType(bytes, 'webm') }],
  ['.mkv', { contentType: 'video/x-matroska', verifyHeader: bytes => hasEbmlDocType(bytes, 'matroska') }],
  ['.pdf', { contentType: 'application/pdf', verifyHeader: bytes => /^%PDF-[12]\.\d/.test(bytes.toString('latin1', 0, 8)) }],
  ['.mp3', { contentType: 'audio/mpeg', verifyHeader: bytes => bytes.length >= 4 &&
    (bytes.toString('latin1', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0)) }],
  ['.m4a', { contentType: 'audio/mp4', verifyHeader: hasFileTypeBox }],
  ['.wav', { contentType: 'audio/wav', verifyHeader: bytes => ['RIFF', 'RF64'].includes(bytes.toString('latin1', 0, 4)) && bytes.toString('latin1', 8, 12) === 'WAVE' }],
  ['.flac', { contentType: 'audio/flac', verifyHeader: bytes => bytes.toString('latin1', 0, 4) === 'fLaC' }],
  ['.ogg', oggAudio], ['.oga', oggAudio], ['.opus', oggAudio],
]);
const ASSETS = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/index.html', ['index.html', 'text/html; charset=utf-8']], ['/icon.svg', ['icon.svg', 'image/svg+xml']], ['/pdf.worker.min.mjs', ['pdf.worker.min.mjs', 'text/javascript; charset=utf-8']]]);

function send(res, status, body, kind = 'application/json; charset=utf-8', extra = {}) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': kind, 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', ...extra });
  res.end(bytes);
}
function json(res, status, data) { send(res, status, data); }
function error(res, status, message) { json(res, status, { error: message }); }
async function filePathFor(root, folder, name) {
  if (!validName(name)) return null;
  if (folder && !validFolderName(folder)) return null;
  return path.join(await folderPath(root, folder), name);
}
async function streamFile(res, file, contentType, downloadName) {
  const relative = path.relative(storageRoot(), path.dirname(file)).split(path.sep).join('/');
  const { stream, size } = await currentStorage().downloadStream(relative, path.basename(file));
  stream.on('error', () => res.destroy());
  if (res.destroyed) { stream.destroy(); return; }
  res.writeHead(200, {
    'Content-Type': contentType, 'Content-Length': size,
    ...(downloadName ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}` }
      : { 'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'" }),
  });
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}
// Support the single byte ranges used by browser viewers. Reject malformed or
// multipart ranges instead of reading several parts of a private NAS file.
function previewRange(value, size) {
  if (value === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!size || !match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const length = Number(match[2]);
    return length > 0 ? { start: Math.max(0, size - length), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start < size && end >= start ? { start, end } : null;
}
async function streamPreview(req, res, folder, name) {
  if (!validName(name) || (folder && !validFolderName(folder))) { error(res, 404, 'File not available.'); return; }
  const type = PREVIEW_TYPES.get(path.extname(name).toLowerCase());
  if (!type) { error(res, 415, 'This file type cannot be previewed. Download it instead.'); return; }
  const head = req.method === 'HEAD';
  const rangeHeader = head || req.headers['if-range'] ? undefined : req.headers.range;
  const { stream, size, range } = await currentStorage().downloadStream(folder, name, {
    head, verifyHeader: type.verifyHeader, selectRange: size => previewRange(rangeHeader, size),
  });
  stream?.on('error', () => res.destroy());
  if (res.destroyed) { stream?.destroy(); return; }
  if (range === null) {
    send(res, 416, { error: 'Requested range is not available.' }, 'application/json; charset=utf-8', {
      'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${size}`,
    });
    return;
  }
  const filename = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  res.writeHead(range ? 206 : 200, {
    'Content-Type': type.contentType,
    'Content-Disposition': `inline; filename*=UTF-8''${filename}`,
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Content-Length': range ? range.end - range.start + 1 : size,
    'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}),
  });
  if (!stream) { res.end(); return; }
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}
async function checkRegularNoLink(file) {
  const root = storageRoot();
  const relative = path.relative(root, path.dirname(file));
  await folderPath(root, relative.split(path.sep).join('/'));
  const info = await lstat(file);
  return info.isFile() && !info.isSymbolicLink();
}
async function readJsonBody(req, limit = MAX_JSON) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new Error('body-too-large');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid-body');
  return body;
}
async function countRegularFiles(directory) {
  currentStorage()?.signal?.throwIfAborted();
  let count = 0;
  let children;
  try { children = await readdir(directory, { withFileTypes: true }); } catch (err) { if (currentStorage()?.type === 'smb') throw err; return 0; }
  for (const child of children) {
    if (!validName(child.name) || child.isSymbolicLink()) continue;
    const target = path.join(directory, child.name);
    try {
      const info = await lstat(target);
      if (info.isFile() && !info.isSymbolicLink()) count++;
      else if (info.isDirectory() && !info.isSymbolicLink()) count += await countRegularFiles(target);
    } catch (err) { if (currentStorage()?.type === 'smb') throw err; /* Local entries may have been removed. */ }
  }
  return count;
}
const byFolderName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
async function directoryEntries(directory) {
  currentStorage()?.signal?.throwIfAborted();
  try { return await readdir(directory, { withFileTypes: true }); }
  catch (err) { if (currentStorage()?.type === 'smb') throw err; return []; }
}
async function entryKind(directory, child) {
  if (!validName(child.name) || child.isSymbolicLink()) return null;
  if (child.isDirectory()) return { kind: 'directory' };
  if (child.isFile()) return { kind: 'file' };
  try {
    const info = await lstat(path.join(directory, child.name));
    if (info.isSymbolicLink()) return null;
    if (info.isDirectory()) return { kind: 'directory' };
    if (info.isFile()) return { kind: 'file', size: info.size };
  } catch (err) { if (currentStorage()?.type === 'smb') throw err; }
  return null;
}
async function listChildFolders(root, folder = '') {
  const directory = folder ? await folderPath(root, folder) : root;
  const names = [];
  for (const child of await directoryEntries(directory)) {
    if ((await entryKind(directory, child))?.kind === 'directory') names.push(child.name);
  }
  const depth = folder ? folder.split('/').length : 0;
  return names.sort(byFolderName).map(name => ({ path: folder ? `${folder}/${name}` : name, depth }));
}
async function listFolders(root, output = [], prefix = '', depth = 0) {
  currentStorage()?.signal?.throwIfAborted();
  if (depth > 20 || output.length >= 2000) return output;
  const directory = prefix ? path.join(root, prefix) : root;
  const names = [];
  for (const child of await directoryEntries(directory)) {
    if ((await entryKind(directory, child))?.kind === 'directory') names.push(child.name);
  }
  for (const child of names.sort(byFolderName)) {
    if (output.length >= 2000) break;
    const childPath = prefix ? `${prefix}/${child}` : child;
    output.push({ path: childPath, depth });
    await listFolders(root, output, childPath, depth + 1);
  }
  return output;
}
async function folderStats(root) {
  const tree = [];
  const folders = {};
  async function walk(prefix, depth) {
    currentStorage()?.signal?.throwIfAborted();
    const directory = prefix ? path.join(root, prefix) : root;
    const children = await directoryEntries(directory);
    const names = [];
    let total = 0;
    for (const child of children) {
      const entry = await entryKind(directory, child);
      if (!entry) continue;
      if (entry.kind === 'file') {
        if (entry.size !== undefined) { total += entry.size; continue; }
        try {
          const info = await lstat(path.join(directory, child.name));
          if (info.isFile() && !info.isSymbolicLink()) total += info.size;
        } catch (err) { if (currentStorage()?.type === 'smb') throw err; }
        continue;
      }
      names.push(child.name);
    }
    for (const child of names.sort(byFolderName)) {
      const childPath = prefix ? `${prefix}/${child}` : child;
      const listed = depth < 20 && tree.length < 2000;
      if (listed) tree.push({ path: childPath, depth });
      const size = await walk(childPath, depth + 1);
      if (listed) folders[childPath] = size;
      total += size;
    }
    return total;
  }
  return { total: await walk('', 0), folders, tree };
}
function validUrl(value) {
  if (typeof value !== 'string' || /[\x00-\x1f]/u.test(value)) return false;
  try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; }
}
function noteText(value) {
  return typeof value === 'string' ? value.trim() : '';
}
function validNoteText(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_NOTE;
}
function allNotes(db) {
  return [...db.listLinks(), ...db.listNotes()];
}
const escapeHtmlText = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
function noteToHtml(markdown) {
  const inline = value => escapeHtmlText(value)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let paragraph = [], list = [], quote = [], code = [], inCode = false;
  const flushParagraph = () => { if (paragraph.length) blocks.push(`<p>${paragraph.map(inline).join('<br>')}</p>`); paragraph = []; };
  const flushList = () => { if (list.length) blocks.push(`<ul>${list.map(item => `<li>${inline(item)}</li>`).join('')}</ul>`); list = []; };
  const flushQuote = () => { if (quote.length) blocks.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`); quote = []; };
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flushParagraph(); flushList(); flushQuote();
      if (inCode) { blocks.push(`<pre><code>${escapeHtmlText(code.join('\n'))}</code></pre>`); code = []; }
      inCode = !inCode; continue;
    }
    if (inCode) { code.push(line); continue; }
    if (!line.trim()) { flushParagraph(); flushList(); flushQuote(); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^\s*[-*+]\s+(.*)$/.exec(line);
    const quoteLine = /^\s*>\s?(.*)$/.exec(line);
    if (heading) { flushParagraph(); flushList(); flushQuote(); const level = heading[1].length; blocks.push(`<h${level}>${inline(heading[2])}</h${level}>`); }
    else if (item) { flushParagraph(); flushQuote(); list.push(item[1]); }
    else if (quoteLine) { flushParagraph(); flushList(); quote.push(quoteLine[1]); }
    else { flushList(); flushQuote(); paragraph.push(line); }
  }
  if (inCode) blocks.push(`<pre><code>${escapeHtmlText(code.join('\n'))}</code></pre>`);
  flushParagraph(); flushList(); flushQuote();
  return blocks.join('');
}
function sharePage(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtmlText(title)} — Naphou</title><style>*{box-sizing:border-box}body{margin:0;padding:clamp(16px,5vw,56px) 16px;background:#f3f5f8;color:#20242c;font:17px/1.75 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.card{max-width:780px;margin:0 auto;padding:clamp(24px,6vw,56px);background:#fff;border:1px solid #e2e6ec;border-radius:24px;box-shadow:0 16px 48px #1720330c}.eyebrow{margin:0 0 12px;color:#697386;font-size:13px;font-weight:650;letter-spacing:.12em;text-transform:uppercase}h1{margin:0 0 36px;color:#171a21;font-size:clamp(30px,5vw,42px);line-height:1.2;letter-spacing:-.035em}.note{overflow-wrap:anywhere}.note>*:first-child{margin-top:0}.note>*:last-child{margin-bottom:0}.note h1,.note h2,.note h3,.note h4,.note h5,.note h6{margin:1.6em 0 .55em;line-height:1.3;letter-spacing:-.02em}.note h1{font-size:1.75em}.note h2{font-size:1.45em}.note h3{font-size:1.2em}.note p,.note ul,.note blockquote,.note pre{margin:0 0 1.15em}.note ul{padding-left:1.5em}.note li{padding-left:.25em;margin:.3em 0}.note blockquote{padding:.2em 1em;border-left:3px solid #b8c6e6;color:#596579;background:#f7f9fc}.note code{padding:.15em .4em;border-radius:5px;background:#f0f2f6;font: .88em ui-monospace,SFMono-Regular,Consolas,monospace}.note pre{overflow:auto;padding:16px;border-radius:10px;background:#191f2a;color:#f3f5f8;line-height:1.55}.note pre code{padding:0;background:transparent;color:inherit}.note a,.back a{color:#2858c7;text-underline-offset:3px}.back{margin:36px 0 0;padding-top:20px;border-top:1px solid #edf0f4;font-size:15px}.back a{font-weight:600}@media(max-width:520px){.card{border-radius:18px}}</style></head><body><main class="card"><p class="eyebrow">Shared from Naphou</p><h1>${escapeHtmlText(title)}</h1><div class="note">${body}</div><p class="back"><a href="/">Open Naphou</a></p></main></body></html>`;
}
function redirectToLogin(res, pathname, search = '') {
  const next = `${pathname}${search}`;
  res.writeHead(302, { Location: `/?next=${encodeURIComponent(next)}`, 'Cache-Control': 'no-store', 'Content-Length': 0 });
  res.end();
}
function sharePathForFile(kind, name, folder = '', provider = currentStorage()?.id ?? 'local') {
  const params = new URLSearchParams({ name });
  if (folder) params.set('folder', folder);
  if (provider !== 'local') params.set('provider', provider);
  return `/share/${kind}?${params}`;
}
function sharePathForNote(id) {
  return `/share/note?id=${id}`;
}
function sharePathForLink(linkUrl) {
  const params = new URLSearchParams({ url: linkUrl });
  return `/share/link?${params}`;
}
function canonicalSharePath(pathname, searchParams) {
  if (pathname === '/share/image' || pathname === '/share/file') {
    const name = searchParams.get('name') ?? '';
    const folder = searchParams.get('folder') ?? '';
    if (!validName(name) || (folder && !validFolderName(folder))) return null;
    const provider = searchParams.get('provider') ?? 'local';
    if (!validProviderId(provider)) return null;
    return sharePathForFile(pathname.slice('/share/'.length), name, folder, provider);
  }
  if (pathname === '/share/note') {
    const id = Number(searchParams.get('id'));
    if (!Number.isInteger(id) || id <= 0) return null;
    return sharePathForNote(id);
  }
  if (pathname === '/share/link') {
    const linkUrl = searchParams.get('url') ?? '';
    if (!validUrl(linkUrl) || linkUrl.length > MAX_NOTE) return null;
    return sharePathForLink(linkUrl);
  }
  return null;
}
function parseShareKey(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const parsed = new URL(value, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return null;
    const key = canonicalSharePath(parsed.pathname, parsed.searchParams);
    if (!key) return null;
    return { pathname: parsed.pathname, searchParams: parsed.searchParams, key };
  } catch { return null; }
}
async function shareTargetFor(pathname, searchParams) {
  if (pathname === '/share/image' || pathname === '/share/file') {
    const name = searchParams.get('name') ?? '';
    const folder = searchParams.get('folder') ?? '';
    const key = canonicalSharePath(pathname, searchParams);
    if (!key) return null;
    const provider = searchParams.get('provider') ?? 'local';
    const resolve = async () => {
      const file = await filePathFor(storageRoot(), folder, name);
      if (!file || (pathname === '/share/image' && !IMAGE_TYPES.has(path.extname(name).toLowerCase()))) return null;
      if (!(await checkRegularNoLink(file))) return null;
      await currentStorage().stat(folder, name); // Reject incomplete/non-atomic SMB publications.
      return { kind: pathname.slice('/share/'.length), key, file, name };
    };
    return currentStorage()?.id === provider ? resolve() : storageRegistry.withProvider(provider, resolve);
  }
  if (pathname === '/share/note') {
    const key = canonicalSharePath(pathname, searchParams);
    const id = Number(searchParams.get('id'));
    const note = key ? db.listNotes().find(item => item.id === id) : null;
    return note ? { kind: 'note', key, note } : null;
  }
  if (pathname === '/share/link') {
    const key = canonicalSharePath(pathname, searchParams);
    const linkUrl = searchParams.get('url') ?? '';
    const link = key ? db.listLinks().find(item => item.url === linkUrl) : null;
    return link ? { kind: 'link', key, link } : null;
  }
  return null;
}
function disableFileShares(folder, name) {
  for (const kind of ['image', 'file']) db.disableShare(sharePathForFile(kind, name, folder));
}
function dosDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}
function waitForDrain(res) {
  return new Promise(resolve => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done); res.once('close', done);
  });
}
async function writeZipResponse(res, entries, zipName) {
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  const zipFlags = 0x0808;
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    if (res.destroyed) return;
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const { dosTime, dosDate } = dosDateTime(entry.mtime);
    const localOffset = offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(zipFlags, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(0, 18);
    local.writeUInt32LE(0, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    res.write(local); res.write(nameBytes);
    offset += 30 + nameBytes.length;
    const stream = createReadStream(entry.file, { flags: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW });
    let crc = 0;
    let size = 0;
    try {
      for await (const chunk of stream) {
        if (res.destroyed) { stream.destroy(); return; }
        crc = crc32(chunk, crc);
        size += chunk.length;
        if (!res.write(chunk)) await waitForDrain(res);
        if (res.destroyed) { stream.destroy(); return; }
      }
    } catch (err) { stream.destroy(); throw err; }
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
    res.write(descriptor);
    offset += 16 + size;
    central.push({ nameBytes, dosTime, dosDate, crc: crc >>> 0, size, localOffset });
  }
  const centralStart = offset;
  let centralSize = 0;
  for (const entry of central) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(zipFlags, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(entry.dosTime, 12);
    header.writeUInt16LE(entry.dosDate, 14);
    header.writeUInt32LE(entry.crc, 16);
    header.writeUInt32LE(entry.size, 20);
    header.writeUInt32LE(entry.size, 24);
    header.writeUInt16LE(entry.nameBytes.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(entry.localOffset, 42);
    res.write(header); res.write(entry.nameBytes);
    centralSize += 46 + entry.nameBytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  res.end(end);
}

const args = process.argv.slice(2);
function option(name, fallback) { const at = args.indexOf(name); return at >= 0 && args[at + 1] ? args[at + 1] : fallback; }
const bind = option('--bind', '127.0.0.1');
const port = Number(option('--port', '8000'));
const folder = path.resolve(option('--folder', path.join(ROOT, 'saved-files')));
const security = securityConfig();
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be between 0 and 65535.');
if (bind === '0.0.0.0' || bind === '::') throw new Error('Provide a specific IPv4 address, not 0.0.0.0.');
await mkdir(folder, { recursive: true });
const rootFolder = await realpath(folder);
const dataFolder = path.resolve(option('--data-dir', process.env.DATA_DIR || rootFolder));
await mkdir(dataFolder, { recursive: true });
const dataRoot = await realpath(dataFolder);
if (dataRoot !== rootFolder && dataRoot.startsWith(rootFolder + path.sep)) throw new Error('DATA_DIR must be outside upload storage.');
await assertLocalMetadata(dataRoot);
await assertLocalMetadata(rootFolder);
if (dataRoot !== rootFolder && await access(databasePath(rootFolder)).then(() => true, () => false) &&
    !await access(databasePath(dataRoot)).then(() => true, () => false)) {
  throw new Error('Legacy metadata exists in the upload folder. Stop the app and copy/verify it before selecting a new DATA_DIR; no empty database was created.');
}
const db = openDatabase(dataRoot, { forbiddenSecretRoots: [rootFolder] });
const mounts = await storageConfiguration(process.env, { localRoot: rootFolder, dataRoot });
const storageRegistry = createRegistry({ db, localRoot: rootFolder, mounts });
const auth = new AuthService();
await auth.initialize(db, { secureCookies: security.requireHttps });
if (security.requireHttps && verifyPassword('naphou', db.ensureAuthRecord())) {
  db.close();
  throw new Error('Reset the legacy default password using the password CLI before enabling HTTPS deployment mode.');
}
try { await access(path.join(BROWSER, 'index.html')); } catch { console.error('Angular build is missing. Run npm run build first.'); process.exit(1); }
const allowedHosts = new Set();
const busyTrashEntries = new Set();
const server = http.createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 15_000, requestTimeout: 300_000, keepAliveTimeout: 5_000 }, async (req, res) => {
  const https = requestIsHttps(req, security);
  securityHeaders(res, https);
  if (!allowedHosts.has(req.headers.host)) { send(res, 403, 'Use the configured server address', 'text/plain; charset=utf-8'); req.resume(); return; }
  if (security.requireHttps && !https) { error(res, 426, 'HTTPS is required.'); req.resume(); return; }
  if (!validMutation(req, security)) { error(res, 403, 'Request origin is not allowed.'); req.resume(); return; }
  let url, pathname;
  try {
    if (!req.url.startsWith('/') || req.url.startsWith('//')) throw new Error('invalid-url');
    url = new URL(req.url, `http://${req.headers.host}`);
    pathname = decodeURIComponent(url.pathname);
  } catch { error(res, 400, 'Invalid request URL.'); req.resume(); return; }
  const name = url.searchParams.get('name') ?? '';
  const subfolder = url.searchParams.get('folder') ?? '';
  try {
    if (req.method === 'POST' && pathname.startsWith('/api/auth/')) {
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        error(res, 415, 'Use application/json.'); req.resume(); return;
      }
      if (Number(req.headers['content-length']) > 16 * 1024) {
        res.setHeader('Connection', 'close');
        error(res, 413, 'Authentication request is too large.'); req.resume(); return;
      }
    }
    if (req.method === 'GET' && pathname === '/healthz') {
      db.getState('ui'); // Database failures produce a generic failure, never diagnostics.
      json(res, 200, { ok: true }); return;
    }
    if (await auth.handle(req, res, pathname, json, error)) return;
    const signedIn = auth.authenticated(req);
    const needsPasswordChange = auth.mustChange(req);
    // Authorization precedes mount access, including the anonymous legacy share exception.
    if (pathname.startsWith('/share/')) {
      if (req.method !== 'GET') { send(res, 404, 'Not found', 'text/plain; charset=utf-8'); req.resume(); return; }
      const key = canonicalSharePath(pathname, url.searchParams);
      if (!(security.publicSharing && key && db.isShared(key)) && (!signedIn || needsPasswordChange)) {
        redirectToLogin(res, pathname, url.search); return;
      }
    }
    if (pathname.startsWith('/api/') && (!signedIn || needsPasswordChange)) {
      if (req.method === 'GET' && ['/api/image', '/api/download'].includes(pathname)) redirectToLogin(res, pathname, url.search);
      else error(res, 401, signedIn ? 'Change your password before continuing.' : 'Sign in to continue.');
      return;
    }
    if (pathname === '/api/storage' && req.method === 'GET') { json(res, 200, await storageRegistry.settings()); return; }
    if (pathname === '/api/storage' && req.method === 'POST') {
      if (req.headers['x-dropfiles-upload'] !== '1') { error(res, 403, 'A storage settings header is required.'); req.resume(); return; }
      let input;
      try { input = await readJsonBody(req, 16 * 1024); } catch { error(res, 400, 'Invalid storage settings.'); return; }
      json(res, 200, await storageRegistry.update(input)); return;
    }
    const fileRoutes = new Set(['/api/files', '/api/search', '/api/images', '/api/image', '/api/preview', '/api/download', '/api/download-zip', '/api/folders', '/api/folder-sizes', '/api/folder-delete', '/api/group', '/api/delete', '/api/trash/files/move', '/api/rename', '/share/file', '/share/image']);
    const dispatch = async action => {
      if (!fileRoutes.has(pathname)) return action();
      const provider = url.searchParams.get('provider') ?? (pathname === '/api/files' && req.method === 'POST' ? storageRegistry.defaultProvider() : 'local');
      const mutating = req.method === 'POST' && pathname !== '/api/download-zip';
      const controller = new AbortController();
      if (res.destroyed || req.aborted) controller.abort();
      req.once('aborted', () => controller.abort());
      res.once('close', () => { if (!res.writableFinished) controller.abort(); });
      return storageRegistry.withProvider(provider, async () => {
        const operation = mutating ? storageRegistry.metadata.beginOperation(provider, pathname, Object.fromEntries(url.searchParams)) : null;
        try {
          await action();
          if (operation) storageRegistry.metadata.finishOperation(operation, res.storageNeedsReview || res.statusCode >= 500 ? 'needs-review' : res.statusCode >= 400 ? 'failed' : 'complete');
        } catch (err) { if (operation) storageRegistry.metadata.finishOperation(operation, 'needs-review'); throw err; }
      }, { write: mutating, signal: controller.signal });
    };
    await dispatch(async () => {
    if (pathname.startsWith('/share/')) {
      if (req.method !== 'GET') { send(res, 404, 'Not found', 'text/plain; charset=utf-8'); return; }
      const shareKey = canonicalSharePath(pathname, url.searchParams);
      const publicAccess = security.publicSharing && Boolean(shareKey) && db.isShared(shareKey);
      if (!publicAccess && (!signedIn || needsPasswordChange)) {
        redirectToLogin(res, pathname, url.search); return;
      }
      const target = await shareTargetFor(pathname, url.searchParams);
      if (!target) {
        if (pathname === '/share/note') { send(res, 404, sharePage('Note not found', '<p>This note is not available.</p>'), 'text/html; charset=utf-8'); return; }
        if (pathname === '/share/link') { send(res, 404, sharePage('Link not found', '<p>This link is not available.</p>'), 'text/html; charset=utf-8'); return; }
        send(res, 404, 'Not found', 'text/plain; charset=utf-8'); return;
      }
      if (target.kind === 'note') {
        send(res, 200, sharePage('Shared note', noteToHtml(target.note.text)), 'text/html; charset=utf-8'); return;
      }
      if (target.kind === 'link') {
        const href = escapeHtmlText(target.link.url);
        send(res, 200, sharePage(target.link.title, `<p><a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a></p>`), 'text/html; charset=utf-8'); return;
      }
      if (target.kind === 'image') {
        const contentType = IMAGE_TYPES.get(path.extname(target.name).toLowerCase());
        if (url.searchParams.get('raw') === '1') {
          await streamFile(res, target.file, contentType); return;
        }
        // The raw request re-checks authorization/revocation; never embed file bytes in HTML.
        const imageSrc = escapeHtmlText(`${target.key}&raw=1`);
        const imagePage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtmlText(target.name)} — Naphou</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:24px;background:#f3f5f8;color:#20242c;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center}.viewer{width:min(100%,1000px);text-align:center}.viewer img{display:block;max-width:100%;max-height:78vh;margin:0 auto 20px;object-fit:contain;border-radius:12px;background:white;box-shadow:0 12px 40px #17203318}.viewer p{margin:0;color:#626d7e;overflow-wrap:anywhere}.viewer a{color:#2858c7;text-underline-offset:3px}</style></head><body><main class="viewer"><img src="${imageSrc}" alt="${escapeHtmlText(target.name)}"><p>${escapeHtmlText(target.name)} · <a href="/">Open Naphou</a></p></main></body></html>`;
        send(res, 200, imagePage, 'text/html; charset=utf-8', { 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'" }); return;
      }
      await streamFile(res, target.file, 'application/octet-stream', target.name); return;
    }
    if (pathname.startsWith('/api/') && (!signedIn || (needsPasswordChange && pathname !== '/api/auth/change-password'))) {
      if (req.method === 'GET' && (pathname === '/api/image' || pathname === '/api/download')) {
        redirectToLogin(res, pathname, url.search); return;
      }
      error(res, 401, signedIn ? 'Change your password before continuing.' : 'Sign in to continue.'); return;
    }
    if (req.method === 'GET' && (ASSETS.has(pathname) || /^\/[A-Za-z0-9_-]+\.(?:js|css)$/.test(pathname))) {
      const [filename, contentType] = ASSETS.get(pathname) ?? [pathname.slice(1), pathname.endsWith('.js') ? 'text/javascript' : 'text/css'];
      const target = path.join(BROWSER, filename);
      if (!target.startsWith(BROWSER + path.sep) && target !== path.join(BROWSER, 'index.html')) { send(res, 404, 'Not found', 'text/plain'); return; }
      const data = await readFile(target);
      send(res, 200, data, contentType);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/trash') { json(res, 200, [...storageRegistry.metadata.listFileTrash(), ...db.listTrash()]); return; }
    if (req.method === 'POST' && pathname === '/api/trash/files') {
      if (req.headers['x-dropfiles-upload'] !== '1') { error(res, 403, 'A file action header is required.'); return; }
      let input;
      try { input = await readJsonBody(req, 4096); } catch { error(res, 400, 'Invalid file trash request.'); return; }
      const { key, action } = input ?? {};
      const id = typeof key === 'string' && key.startsWith('file:') ? key.slice(5) : '';
      if (!validTrashId(id) || !['restore', 'purge'].includes(action)) { error(res, 400, 'Choose a valid file trash action.'); return; }
      const metadata = storageRegistry.metadata;
      const entry = metadata.fileTrash(id);
      if (!entry) { error(res, 404, 'That file is no longer in Trash.'); return; }
      if (entry.state !== 'ready') { error(res, 409, 'This trash entry needs operator inspection.'); return; }
      if (busyTrashEntries.has(id)) { error(res, 409, 'Another action on this file is in progress.'); return; }
      busyTrashEntries.add(id);
      const controller = new AbortController();
      res.once('close', () => { if (!res.writableFinished) controller.abort(); });
      try {
        await storageRegistry.withProvider(entry.provider_id, async store => {
          const operation = metadata.beginOperation(entry.provider_id, `trash-${action}`, { id, folder: entry.folder, name: entry.name });
          metadata.setFileTrashState(id, 'pending');
          let bytesChanged = false;
          try {
            if (action === 'restore') {
              const info = await store.restoreFile(id, entry.folder, entry.name);
              bytesChanged = true;
              metadata.finishFileRestore(entry, info.size, IMAGE_TYPES.has(path.extname(entry.name).toLowerCase()));
            } else {
              await store.purgeFile(id);
              bytesChanged = true;
              metadata.forgetFileTrash(id);
            }
            metadata.finishOperation(operation, 'complete');
          } catch (err) {
            if (!bytesChanged && err.code !== 'restore-cleanup') metadata.setFileTrashState(id, 'ready');
            metadata.finishOperation(operation, ['restore-conflict', 'restore-folder'].includes(err.code) ? 'failed' : 'needs-review');
            throw err;
          }
        }, { write: true, signal: controller.signal });
        json(res, 200, { changed: [key] });
      } catch (err) {
        const safe = storageError(err);
        error(res, safe.status, safe.message);
      } finally { busyTrashEntries.delete(id); }
      return;
    }
    if (req.method === 'GET' && (pathname === '/api/links' || pathname === '/api/notes')) {
      json(res, 200, allNotes(db)); return;
    }
    if (req.method === 'GET' && pathname === '/api/share') {
      const parsed = parseShareKey(url.searchParams.get('key') ?? '');
      if (!parsed) { error(res, 400, 'Enter a valid share link.'); return; }
      const provider = parsed.searchParams.get('provider') ?? 'local';
      if (provider !== 'local' && ['/share/file', '/share/image'].includes(parsed.pathname)) {
        // Cached identity/flags allow inspection and revocation during a NAS outage,
        // without a mount lease per icon or a false "private" result from busy probes.
        const indexed = storageRegistry.metadata.forProvider(provider).identities(parsed.searchParams.get('folder') ?? '').has(parsed.searchParams.get('name'));
        if (!indexed && !db.isShared(parsed.key)) { error(res, 404, 'That item is not available.'); return; }
      } else {
        const target = await shareTargetFor(parsed.pathname, parsed.searchParams);
        if (!target) { error(res, 404, 'That item is not available.'); return; }
      }
      json(res, 200, { key: parsed.key, enabled: security.publicSharing && db.isShared(parsed.key) }); return;
    }
    if (req.method === 'GET' && pathname === '/api/state') {
      json(res, 200, db.getState('ui') ?? {}); return;
    }
    if (req.method === 'PUT' && pathname === '/api/state') {
      if (req.headers['x-dropfiles-upload'] !== '1') { error(res, 403, 'Open Dropfiles on this server to change its state.'); req.resume(); return; }
      let data;
      try { data = await readJsonBody(req); } catch { error(res, 400, 'Invalid request body.'); return; }
      const { tab, view, folder: stateFolder, provider } = data ?? {};
      if ((tab !== 'files' && tab !== 'links' && tab !== 'notes') || (view !== 'list' && view !== 'tiles') || typeof stateFolder !== 'string' || (stateFolder && !validFolderName(stateFolder))) {
        error(res, 400, 'Enter valid app state.'); return;
      }
      if (provider !== undefined && (!validProviderId(provider) || !storageRegistry.metadata.provider(provider))) { error(res, 400, 'Choose a configured storage destination.'); return; }
      const state = { tab, view, folder: stateFolder, ...(provider === undefined ? {} : { provider }) };
      db.setState('ui', state);
      json(res, 200, state); return;
    }
    if (req.method === 'GET' && pathname === '/api/settings') {
      json(res, 200, {
        uploadFolder: rootFolder,
        database: db.file,
        storageLocations: [
          { key: 'uploadFolder', label: 'Files and folders', path: rootFolder, relativePath: path.relative(ROOT, rootFolder) || '.' },
          { key: 'database', label: 'SQLite database (links, metadata, app state)', path: db.file, relativePath: path.relative(ROOT, db.file) || '.' },
        ],
      }); return;
    }
    if (req.method === 'GET' && pathname === '/api/folders') {
      const folder = url.searchParams.get('folder');
      if (folder !== null) {
        if (folder && !validFolderName(folder)) { error(res, 400, 'Choose a valid folder.'); return; }
        try { json(res, 200, await listChildFolders(storageRoot(), folder)); }
        catch (err) { storageFailure(res, err, err.message === 'invalid-folder' || err.code === 'ENOENT' ? 404 : 500, 'Could not open that folder.'); }
        return;
      }
      json(res, 200, await listFolders(storageRoot())); return;
    }
    if (req.method === 'POST' && pathname === '/api/folders') {
      if (req.headers['x-dropfiles-upload'] !== '1') { error(res, 403, 'Open Dropfiles on this server to create folders.'); return; }
      let data;
      try { data = await readJsonBody(req); } catch { error(res, 400, 'Invalid request body.'); return; }
      const name = typeof data?.name === 'string' ? data.name.trim() : '';
      const parent = typeof data?.parent === 'string' ? data.parent : '';
      if (!validName(name) || (parent && !validFolderName(parent))) { error(res, 400, 'Enter a valid folder name.'); return; }
      try {
        const parentPath = await folderPath(storageRoot(), parent);
        await mkdir(path.join(parentPath, name));
        const folder = parent ? `${parent}/${name}` : name;
        json(res, 201, { name, path: folder });
      } catch (err) { storageFailure(res, err, err.code === 'EEXIST' ? 409 : err.message === 'invalid-folder' || err.code === 'ENOENT' ? 404 : 500, err.code === 'EEXIST' ? 'A folder with that name already exists.' : 'Could not create the folder.'); }
      return;
    }
    if (req.method === 'POST' && pathname === '/api/folder-delete') {
      if (req.headers['x-dropfiles-upload'] !== '1') { error(res, 403, 'Open Dropfiles on this server to delete folders.'); return; }
      let data;
      try { data = await readJsonBody(req); } catch { error(res, 400, 'Invalid request body.'); return; }
      const folder = typeof data?.folder === 'string' ? data.folder : '';
      if (!folder || !validFolderName(folder)) { error(res, 400, 'Choose a valid folder to delete.'); return; }
      try {
        const target = await folderPath(storageRoot(), folder);
        const count = await countRegularFiles(target);
        const required = `delete ${folder.split('/').at(-1)}`;
        if (count && data.confirmation !== required) { json(res, 200, { requiresConfirmation: true, fileCount: count, confirmation: required }); return; }
        if (data.confirmation && data.confirmation !== required) { error(res, 400, 'The confirmation text did not match.'); return; }
        const tree = await listFolders(storageRoot());
        const removedFiles = [];
        for (const node of tree.filter(item => item.path === folder || item.path.startsWith(`${folder}/`))) {
          const dir = path.join(storageRoot(), node.path);
          try {
            for (const item of await readdir(dir, { withFileTypes: true })) if (item.isFile() && validName(item.name)) removedFiles.push({ folder: node.path, name: item.name });
          } catch (err) { if (currentStorage()?.type === 'smb') throw err; }
        }
        try { for (const item of await readdir(target, { withFileTypes: true })) if (item.isFile() && validName(item.name)) removedFiles.push({ folder, name: item.name }); } catch (err) { if (currentStorage()?.type === 'smb') throw err; }
        await rm(target, { recursive: true, force: false });
        for (const item of removedFiles) disableFileShares(item.folder, item.name);
        fileDb().deleteFolder(folder);
        json(res, 200, { deleted: true });
      } catch (err) { storageFailure(res, err, err.message === 'invalid-folder' || err.code === 'ENOENT' ? 404 : 500, 'Could not delete the folder.'); }
      return;
    }
    if (req.method === 'GET' && pathname === '/api/folder-sizes') {
      json(res, 200, await folderStats(storageRoot())); return;
    }
    if (req.method === 'GET' && pathname === '/api/search') {
      const query = url.searchParams.get('q')?.trim() ?? '';
      if (query.length < 2 || query.length > 160) { error(res, 400, 'Enter a search query between 2 and 160 characters.'); return; }
      json(res, 200, await searchStorage(currentStorage(), query, url.searchParams.get('content') === '1'));
      return;
    }
    if (req.method === 'GET' && pathname === '/api/images') {
      const store = currentStorage();
      const files = (await store.list(subfolder)).map(entry => ({ ...entry, image: IMAGE_TYPES.has(path.extname(entry.name).toLowerCase()) }));
      const folders = (await listChildFolders(storageRoot(), subfolder)).map(node => path.basename(node.path));
      fileDb().syncFolder(subfolder, files);
      const identities = fileDb().identities(subfolder);
      const indexed = files.map(entry => ({ ...entry, id: identities.get(entry.name), provider: store.id }));
      json(res, 200, { folder: store.id === 'local' ? path.basename(rootFolder) || '/' : storageRegistry.metadata.provider(store.id).label, files: indexed, images: indexed.filter(file => file.image), folders }); return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/preview') {
      try { await streamPreview(req, res, subfolder, name); }
      catch (err) {
        if (res.headersSent) res.destroy(err);
        else {
          const safe = storageError(err);
          error(res, safe.status, safe.message);
        }
      }
      return;
    }
    if (req.method === 'GET' && (pathname === '/api/download' || pathname === '/api/image')) {
      const contentType = pathname === '/api/image' ? IMAGE_TYPES.get(path.extname(name).toLowerCase()) : 'application/octet-stream';
      if (!contentType || !validName(name) || (subfolder && !validFolderName(subfolder))) { send(res, 404, 'Not found', 'text/plain'); return; }
      // downloadStream checks exact-case paths, regular files and pending SMB publications.
      await streamFile(res, path.join(storageRoot(), subfolder, name), contentType, pathname === '/api/download' ? name : undefined); return;
    }
    if (req.method !== 'POST' || !['/api/files', '/api/group', '/api/delete', '/api/trash/files/move', '/api/rename', '/api/links', '/api/notes', '/api/download-zip', '/api/share'].includes(pathname)) { send(res, 404, 'Not found', 'text/plain; charset=utf-8'); return; }
    if (req.headers['x-dropfiles-upload'] !== '1') { error(res, 403, 'Open Dropfiles on this server to upload.'); return; }
    if (pathname === '/api/download-zip') {
      let data;
      try { data = await readJsonBody(req); } catch { error(res, 400, 'Invalid request body.'); return; }
      const { folder: relative, names } = data ?? {};
      if (typeof relative !== 'string' || (relative && !validFolderName(relative)) || !Array.isArray(names) || !names.length || names.some(n => !validName(n))) {
        error(res, 400, 'Choose valid files to download.'); return;
      }
      try {
        const dir = await folderPath(storageRoot(), relative);
        const entries = [];
        let total = 0;
        for (const fileName of new Set(names)) {
          const file = path.join(dir, fileName);
          if (!(await checkRegularNoLink(file))) { error(res, 404, 'File not found.'); return; }
          const info = await currentStorage().stat(relative, fileName);
          total += info.size;
          entries.push({ name: fileName, file, size: info.size, mtime: info.mtime });
        }
        if (entries.length > 65535 || total > 4_000_000_000) { error(res, 413, 'Selected files are too large to zip in one archive.'); return; }
        const zipName = relative ? `${relative}.zip` : 'dropfiles.zip';
        await writeZipResponse(res, entries, zipName);
      } catch (err) { if (res.headersSent) res.destroy(); else storageFailure(res, err, 404, 'Could not open that folder.'); }
      return;
    }
    if (pathname === '/api/files') {
      if (!validName(name) || (subfolder && !validFolderName(subfolder))) { error(res, 400, 'That file or folder name is not supported.'); req.resume(); return; }
      const declared = Number(req.headers['content-length']);
      if (!Number.isFinite(declared) || declared < 0) { error(res, 411, 'A file size is required.'); req.resume(); return; }
      if (declared > MAX_BYTES) { res.setHeader('Connection', 'close'); error(res, 413, 'Files must be 256 MB or smaller.'); req.resume(); return; }
      try {
        const saved = await currentStorage().uploadStream(subfolder, name, req, { maxBytes: MAX_BYTES });
        disableFileShares(subfolder, saved.name); // A new object must not inherit an old path's share flag.
        fileDb().recordFile(subfolder, saved.name, saved.size, IMAGE_TYPES.has(path.extname(saved.name).toLowerCase()));
        db.setMetadata('lastUpload', { name: saved.name, folder: subfolder, provider: currentStorage().id, at: new Date().toISOString() });
        json(res, 201, currentStorage().id === 'local' ? { name: saved.name } : { name: saved.name, provider: currentStorage().id, id: fileDb().identities(subfolder).get(saved.name) });
      } catch (err) { storageFailure(res, err, 500, 'Could not write the file to the selected storage destination.'); }
      return;
    }
    let data;
    try { data = await readJsonBody(req); } catch { error(res, 400, 'Invalid request body.'); return; }
    if (pathname === '/api/share') {
      const parsed = parseShareKey(data?.key ?? '');
      if (!parsed || typeof data?.enabled !== 'boolean') { error(res, 400, 'Enter a valid share setting.'); return; }
      if (data.enabled) {
        const target = await shareTargetFor(parsed.pathname, parsed.searchParams);
        if (!target) { error(res, 404, 'That item is not available.'); return; }
      }
      if (data.enabled && !security.publicSharing) { error(res, 403, 'Public sharing is disabled by the server administrator.'); return; }
      if (data.enabled) db.enableShare(parsed.key); else db.disableShare(parsed.key);
      json(res, 200, { key: parsed.key, enabled: data.enabled }); return;
    }
    if (pathname === '/api/rename') {
      const { folder: relative = '', name, newName } = data ?? {};
      if (typeof relative !== 'string' || (relative && !validFolderName(relative)) || !validName(name) || !validName(newName)) { error(res, 400, 'Enter a valid file name.'); return; }
      try {
        const store = currentStorage();
        const info = await store.stat(relative, name);
        if (name !== newName) {
          await store.rename(relative, name, newName);
          disableFileShares(relative, name); disableFileShares(relative, newName);
          fileDb().moveFile(relative, name, relative, newName, info.size, IMAGE_TYPES.has(path.extname(newName).toLowerCase()));
        }
        json(res, 200, { name: newName });
      } catch (err) { storageFailure(res, err, err.code === 'EEXIST' ? 409 : 404, err.code === 'EEXIST' ? 'A file with that name already exists.' : 'Could not rename the file.'); }
      return;
    }
    if (pathname === '/api/delete' || pathname === '/api/trash/files/move') {
      const { folder: relative, names } = data;
      if (typeof relative !== 'string' || (relative && !validFolderName(relative)) || !Array.isArray(names) || !names.length || names.some(n => !validName(n))) { error(res, 400, 'Choose valid files to delete.'); return; }
      try {
        await folderPath(storageRoot(), relative);
        const deleted = [], failed = [];
        const store = currentStorage(), metadata = storageRegistry.metadata;
        for (const fileName of new Set(names)) {
          const id = randomUUID();
          try {
            await store.trashFile(relative, fileName, id, () => {
              metadata.stageFileTrash(id, store.id, relative, fileName);
              disableFileShares(relative, fileName);
            });
            disableFileShares(relative, fileName);
            metadata.finishFileTrash(id, store.id, relative, fileName);
            deleted.push(fileName);
          } catch {
            failed.push(fileName);
            res.storageNeedsReview ||= store.type === 'smb' || Boolean(metadata.fileTrash(id));
          }
        }
        json(res, 200, { moved: deleted, failed });
      } catch (err) { storageFailure(res, err, 404, 'Could not open that folder.'); }
      return;
    }
    if (pathname === '/api/group') {
      const { source, target, names } = data;
      if (data.targetProvider !== undefined && data.targetProvider !== currentStorage().id) { error(res, 409, 'Cross-provider transfers require a separate confirmed migration and are not supported here.'); return; }
      if (typeof source !== 'string' || typeof target !== 'string' || source === target || (source && !validFolderName(source)) || (target && !validFolderName(target)) || !Array.isArray(names) || !names.length || names.some(n => !validName(n))) { error(res, 400, 'Choose a different folder and valid file names.'); return; }
      const streaming = data.progress === true;
      const emit = event => {
        if (streaming && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
      };
      try {
        await folderPath(storageRoot(), source);
        await folderPath(storageRoot(), target, true);
        const moved = [], failed = [], uniqueNames = [...new Set(names)];
        const sizes = new Map();
        let totalBytes = 0, completedBytes = 0, processedFiles = 0;
        if (streaming) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
          res.flushHeaders();
          emit({ type: 'progress', phase: 'preparing', totalFiles: uniqueNames.length, processedFiles, totalBytes, completedBytes, currentFile: '' });
          for (const name of uniqueNames) {
            currentStorage().signal?.throwIfAborted();
            try { const info = await currentStorage().stat(source, name); sizes.set(name, info); totalBytes += info.size; }
            catch { /* Report unreadable files in the move loop. */ }
          }
        }
        for (const fileName of uniqueNames) {
          currentStorage().signal?.throwIfAborted();
          let lastUpdate = 0;
          const report = (bytes = 0, force = false) => {
            const now = Date.now();
            if (!force && now - lastUpdate < 150) return;
            lastUpdate = now;
            emit({ type: 'progress', phase: 'moving', totalFiles: uniqueNames.length, processedFiles, totalBytes, completedBytes: completedBytes + bytes, currentFile: fileName });
          };
          report(0, true);
          try {
            const sourceInfo = streaming ? sizes.get(fileName) : await currentStorage().stat(source, fileName);
            if (!sourceInfo) throw new Error('Source file unavailable.');
            const candidate = await currentStorage().move(source, target, fileName, { onProgress: bytes => report(Math.min(bytes, sourceInfo.size)) });
            disableFileShares(source, fileName); disableFileShares(target, candidate);
            fileDb().moveFile(source, fileName, target, candidate, sourceInfo.size, IMAGE_TYPES.has(path.extname(candidate).toLowerCase()));
            moved.push(fileName);
            completedBytes += sourceInfo.size;
          } catch { failed.push(fileName); res.storageNeedsReview = true; }
          processedFiles++;
          report(0, true);
        }
        if (streaming) { emit({ type: 'result', moved, failed }); res.end(); }
        else json(res, 200, { moved, failed });
      } catch (err) {
        if (res.headersSent) { res.storageNeedsReview = true; emit({ type: 'error', error: 'Move interrupted. Refresh the folder listing to check which files moved.' }); res.end(); }
        else storageFailure(res, err, 409, 'Could not open or create that folder.');
      }
      return;
    }
    if (pathname === '/api/links' || pathname === '/api/notes') {
      const action = data.action ?? 'add';
      const links = db.listLinks();
      if (action === 'add') {
        const hasText = typeof data.text === 'string' || typeof data.content === 'string';
        if (hasText) {
          const textValue = noteText(typeof data.text === 'string' ? data.text : data.content);
          if (!validNoteText(textValue)) { error(res, 400, `Notes must be between 1 and ${MAX_NOTE} characters.`); return; }
          json(res, 201, db.addNote(textValue)); return;
        }
        const urlValue = data.url;
        if (validUrl(urlValue) && urlValue.length <= MAX_NOTE) {
          const linkItem = db.addLink(urlValue);
          json(res, 201, linkItem); return;
        }
        if (typeof urlValue === 'string' && urlValue.trim() && urlValue.length <= MAX_NOTE && !/^[a-z][a-z0-9+.-]*:/i.test(urlValue.trim()) && !/[\x00-\x1f]/u.test(urlValue)) {
          const textValue = noteText(urlValue);
          if (!validNoteText(textValue)) { error(res, 400, `Notes must be between 1 and ${MAX_NOTE} characters.`); return; }
          json(res, 201, db.addNote(textValue)); return;
        }
        error(res, 400, 'Enter a note or a valid http or https URL.'); return;
      }
      if (action === 'update') {
        const isNote = typeof data.text === 'string' || typeof data.content === 'string' || data.id !== undefined || (typeof data.key === 'string' && data.key.startsWith('note:'));
        if (isNote) {
          const key = typeof data.key === 'string' ? data.key : '';
          const id = Number(data.id ?? (key.startsWith('note:') ? key.slice(5) : NaN));
          const textValue = noteText(typeof data.text === 'string' ? data.text : data.content);
          if (!Number.isInteger(id) || id <= 0 || !validNoteText(textValue)) { error(res, 400, `Notes must be between 1 and ${MAX_NOTE} characters.`); return; }
          if (!db.updateNote(id, textValue)) { error(res, 404, 'Note not found.'); return; }
          json(res, 200, { id, text: textValue }); return;
        }
        const { original, url: nextUrl, title } = data;
        if (!validUrl(original) || !validUrl(nextUrl) || nextUrl.length > MAX_NOTE || typeof title !== 'string' || !title.trim() || title.length > 500) { error(res, 400, 'Enter valid link details.'); return; }
        if (links.some(item => item.url === nextUrl && item.url !== original)) { error(res, 409, 'That URL is already saved.'); return; }
        if (!db.updateLink(original, nextUrl, title.trim())) { error(res, 404, 'Link not found.'); return; }
        if (original !== nextUrl) db.disableShare(sharePathForLink(original));
        json(res, 200, { url: nextUrl, title: title.trim() }); return;
      }
      if (action === 'restore' || action === 'purge') {
        const keys = Array.isArray(data.keys) ? data.keys.filter(key => typeof key === 'string') : [];
        if (!keys.length || keys.some(key => key.startsWith('note:') ? !/^note:[1-9][0-9]*$/.test(key) : !validUrl(key))) { error(res, 400, 'Choose valid items from trash.'); return; }
        const changed = action === 'restore' ? db.restoreTrash(keys) : db.purgeTrash(keys);
        if (action === 'purge') for (const key of changed) db.disableShare(key.startsWith('note:') ? sharePathForNote(Number(key.slice(5))) : sharePathForLink(key));
        json(res, 200, { changed }); return;
      }
      if (action === 'delete') {
        const inputUrls = Array.isArray(data.urls) ? [...data.urls] : [];
        const ids = Array.isArray(data.ids) ? data.ids.map(Number) : [];
        if (Array.isArray(data.keys)) {
          for (const key of data.keys) {
            if (typeof key !== 'string') { error(res, 400, 'Enter valid note details.'); return; }
            const match = /^note:(\d+)$/.exec(key);
            if (match) ids.push(Number(match[1]));
            else if (/^\d+$/.test(key)) ids.push(Number(key));
            else inputUrls.push(key);
          }
        }
        if ((!inputUrls.length && !ids.length) || inputUrls.some(value => !validUrl(value)) || ids.some(id => !Number.isInteger(id) || id <= 0)) {
          error(res, 400, 'Enter valid note details.'); return;
        }
        const deletedUrls = inputUrls.length ? db.deleteLinks(inputUrls) : [];
        const deletedIds = ids.length ? db.deleteNotes(ids) : [];
        for (const deletedUrl of deletedUrls) db.disableShare(sharePathForLink(deletedUrl));
        for (const deletedId of deletedIds) db.disableShare(sharePathForNote(deletedId));
        json(res, 200, { deleted: [...deletedUrls, ...deletedIds.map(id => `note:${id}`)] }); return;
      }
      error(res, 400, 'Enter valid note details.'); return;
    }
    });
  } catch (err) {
    if (res.destroyed) return;
    if (!res.headersSent) {
      if (err instanceof StorageError && err.code === 'storage-busy') res.setHeader('Retry-After', '1');
      const status = err.message === 'invalid-folder' || err.code === 'ENOENT' || err.code === 'ELOOP' ? 404 : 500;
      if (err instanceof StorageError) error(res, err.status, err.message);
      else error(res, status, status === 404 ? 'Could not open that folder.' : 'Server error.');
    } else res.destroy(err);
  }
});

server.maxRequestsPerSocket = 1000;
server.setTimeout(30_000, socket => socket.destroy());
server.listen(port, bind, () => {
  const actualPort = server.address().port;
  if (security.publicOrigin) allowedHosts.add(new URL(security.publicOrigin).host);
  const hosts = [bind, ...(bind === '127.0.0.1' ? ['localhost'] : [])];
  for (const host of hosts) {
    allowedHosts.add(`${host}:${actualPort}`);
    if (actualPort === 80) allowedHosts.add(host);
  }
  db.setMetadata('server', { bind, port: actualPort, uploadFolder: rootFolder, startedAt: new Date().toISOString() });
  console.log(`Dropfiles at http://${bind}:${actualPort} · saving to ${rootFolder} · database ${db.file}`);
});

function shutdown() {
  server.close(() => { try { storageRegistry.close(); db.close(); } catch { /* Ignore close failures. */ } process.exit(0); });
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
