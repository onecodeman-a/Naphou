#!/usr/bin/env node
import http from 'node:http';
import { createReadStream, constants as fsConstants } from 'node:fs';
import { access, link, lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AuthService } from './auth-service.mjs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BROWSER = path.join(ROOT, 'dist', 'naphou', 'browser');
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const IMAGE_TYPES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'],
  ['.webp', 'image/webp'], ['.avif', 'image/avif'], ['.bmp', 'image/bmp'], ['.ico', 'image/x-icon'],
  ['.svg', 'image/svg+xml'], ['.tif', 'image/tiff'], ['.tiff', 'image/tiff'], ['.heic', 'image/heic'],
  ['.heif', 'image/heif'], ['.apng', 'image/apng'], ['.jfif', 'image/jpeg'],
]);
const ASSETS = new Map([['/', ['index.html', 'text/html; charset=utf-8']], ['/index.html', ['index.html', 'text/html; charset=utf-8']], ['/icon.svg', ['icon.svg', 'image/svg+xml']]]);

function validName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && name !== '.naphou-auth.json' && !name.startsWith('.dropfiles-') &&
    Buffer.byteLength(name, 'utf8') <= 255 && !/[\/\\\x00-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(name);
}
function send(res, status, body, kind = 'application/json; charset=utf-8', extra = {}) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': kind, 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', ...extra });
  res.end(bytes);
}
function json(res, status, data) { send(res, status, data); }
function error(res, status, message) { json(res, status, { error: message }); }
function filePathFor(root, folder, name) {
  if (!validName(name)) return null;
  if (folder && !validName(folder)) return null;
  return path.join(root, folder, name);
}
async function checkRegularNoLink(file) {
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
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function folderPath(root, name = '', create = false) {
  if (name && !validName(name)) throw new Error('invalid-folder');
  const target = path.join(root, name);
  if (create && name) {
    try { await mkdir(target); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const info = await lstat(target);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid-folder');
  return target;
}
async function uniqueLink(source, directory, name) {
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let number = 0; number < 10000; number++) {
    let candidate = name;
    if (number) {
      let suffix = ` (${number})${extension}`;
      if (Buffer.byteLength(suffix) >= 255) suffix = ` (${number})`;
      let prefix = stem;
      while (Buffer.byteLength(prefix + suffix) > 255) prefix = [...prefix].slice(0, -1).join('');
      candidate = prefix + suffix;
    }
    try { await link(source, path.join(directory, candidate)); return candidate; }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  throw new Error('too-many-files');
}
async function listFolders(root, output = [], prefix = '', depth = 0) {
  if (depth > 20 || output.length >= 2000) return output;
  const children = await readdir(path.join(root, prefix), { withFileTypes: true });
  const names = children.filter(d => d.isDirectory() && !d.isSymbolicLink() && validName(d.name)).map(d => d.name).sort((a,b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  for (const child of names) {
    if (output.length >= 2000) break;
    const childPath = prefix ? `${prefix}/${child}` : child;
    const absolute = path.join(root, childPath);
    try {
      const info = await lstat(absolute);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      output.push({ path: childPath, depth });
      await listFolders(root, output, childPath, depth + 1);
    } catch { /* Ignore folders removed during traversal. */ }
  }
  return output;
}
function validUrl(value) {
  if (typeof value !== 'string' || /[\x00-\x1f]/u.test(value)) return false;
  try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; }
}

const args = process.argv.slice(2);
function option(name, fallback) { const at = args.indexOf(name); return at >= 0 && args[at + 1] ? args[at + 1] : fallback; }
const bind = option('--bind', '127.0.0.1');
const port = Number(option('--port', '8000'));
const folder = path.resolve(option('--folder', path.join(ROOT, 'saved-files')));
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be between 0 and 65535.');
if (bind === '0.0.0.0' || bind === '::') throw new Error('Provide a specific IPv4 address, not 0.0.0.0.');
await mkdir(folder, { recursive: true });
const rootFolder = await realpath(folder);
const auth = new AuthService();
await auth.initialize(rootFolder);
try { await access(path.join(BROWSER, 'index.html')); } catch { console.error('Angular build is missing. Run npm run build first.'); process.exit(1); }
const allowedHosts = new Set();
const server = http.createServer(async (req, res) => {
  if (!allowedHosts.has(req.headers.host)) { send(res, 403, 'Use the configured local IP address', 'text/plain; charset=utf-8'); return; }
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);
  const name = url.searchParams.get('name') ?? '';
  const subfolder = url.searchParams.get('folder') ?? '';
  try {
    if (await auth.handle(req, res, pathname, json, error)) return;
    if (pathname.startsWith('/api/') && (!auth.authenticated(req) || (auth.mustChange(req) && pathname !== '/api/auth/change-password'))) {
      error(res, 401, auth.authenticated(req) ? 'Change your password before continuing.' : 'Sign in to continue.'); return;
    }
    if (req.method === 'GET' && (ASSETS.has(pathname) || /^\/[A-Za-z0-9_-]+\.(?:js|css)$/.test(pathname))) {
      const [filename, contentType] = ASSETS.get(pathname) ?? [pathname.slice(1), pathname.endsWith('.js') ? 'text/javascript' : 'text/css'];
      const target = path.join(BROWSER, filename);
      if (!target.startsWith(BROWSER + path.sep) && target !== path.join(BROWSER, 'index.html')) { send(res, 404, 'Not found', 'text/plain'); return; }
      const data = await readFile(target);
      send(res, 200, data, contentType);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/links') {
      try { const links = JSON.parse(await readFile(path.join(rootFolder, '.dropfiles-links.json'), 'utf8')); json(res, 200, Array.isArray(links) ? links : []); }
      catch (err) { if (err.code === 'ENOENT') json(res, 200, []); else error(res, 500, 'Could not read saved links.'); }
      return;
    }
    if (req.method === 'GET' && pathname === '/api/settings') {
      json(res, 200, { uploadFolder: rootFolder, linkStorage: path.join(rootFolder, '.dropfiles-links.json') }); return;
    }
    if (req.method === 'GET' && pathname === '/api/folders') {
      json(res, 200, await listFolders(rootFolder)); return;
    }
    if (req.method === 'GET' && pathname === '/api/images') {
      const dir = await folderPath(rootFolder, subfolder);
      const items = await readdir(dir, { withFileTypes: true });
      const files = [];
      for (const item of items) {
        if (!validName(item.name)) continue;
        try {
          const info = await lstat(path.join(dir, item.name));
          if (info.isFile() && !info.isSymbolicLink()) files.push({ name: item.name, size: info.size, image: IMAGE_TYPES.has(path.extname(item.name).toLowerCase()) });
        } catch { /* Ignore entries removed while listing. */ }
      }
      files.sort((a,b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      const roots = await readdir(rootFolder, { withFileTypes: true });
      const folders = roots.filter(item => item.isDirectory() && !item.isSymbolicLink() && validName(item.name)).map(item => item.name).sort((a,b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      json(res, 200, { folder: path.basename(rootFolder) || '/', files, images: files.filter(file => file.image), folders }); return;
    }
    if (req.method === 'GET' && (pathname === '/api/download' || pathname === '/api/image')) {
      const file = filePathFor(rootFolder, subfolder, name);
      if (!file || (pathname === '/api/image' && !IMAGE_TYPES.has(path.extname(name).toLowerCase())) || !(await checkRegularNoLink(file))) { send(res, 404, 'Not found', 'text/plain'); return; }
      const info = await stat(file);
      if (pathname === '/api/image') {
        res.writeHead(200, { 'Content-Type': IMAGE_TYPES.get(path.extname(name).toLowerCase()), 'Content-Length': info.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "sandbox; default-src 'none'" });
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'X-Content-Type-Options': 'nosniff' });
      }
      createReadStream(file).pipe(res); return;
    }
    if (req.method !== 'POST' || !['/api/files', '/api/group', '/api/delete', '/api/links'].includes(pathname)) { send(res, 404, 'Not found', 'text/plain; charset=utf-8'); return; }
    if (req.headers['x-dropfiles-upload'] !== '1') { error(res, 403, 'Open Dropfiles on this server to upload.'); return; }
    if (pathname === '/api/files') {
      if (!validName(name) || (subfolder && !validName(subfolder))) { error(res, 400, 'That file or folder name is not supported.'); req.resume(); return; }
      const declared = Number(req.headers['content-length']);
      if (!Number.isFinite(declared) || declared < 0) { error(res, 411, 'A file size is required.'); req.resume(); return; }
      if (declared > MAX_BYTES) { error(res, 413, 'Files must be 256 MB or smaller.'); req.resume(); return; }
      const dir = await folderPath(rootFolder, subfolder);
      const temp = path.join(rootFolder, `.dropfiles-${randomUUID()}`);
      let bytes = 0;
      const limiter = new Transform({ transform(chunk, _encoding, callback) { bytes += chunk.length; callback(bytes > MAX_BYTES ? new Error('too-large') : null, chunk); } });
      try {
        const handle = await open(temp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
        await handle.close();
        await pipeline(req, limiter, (await import('node:fs')).createWriteStream(temp));
        const savedName = await uniqueLink(temp, dir, name);
        json(res, 201, { name: savedName });
      } catch (err) {
        if (err.message === 'too-large') error(res, 413, 'Files must be 256 MB or smaller.');
        else error(res, 500, 'Could not write the file to the shared folder.');
      } finally { await unlink(temp).catch(() => {}); }
      return;
    }
    let data;
    try { data = await readJsonBody(req); } catch { error(res, 400, 'Invalid request body.'); return; }
    if (pathname === '/api/delete') {
      const { folder: relative, names } = data;
      if (typeof relative !== 'string' || (relative && !validName(relative)) || !Array.isArray(names) || !names.length || names.some(n => !validName(n))) { error(res, 400, 'Choose valid files to delete.'); return; }
      try {
        const dir = await folderPath(rootFolder, relative);
        const deleted = [], failed = [];
        for (const fileName of new Set(names)) {
          try { const file = path.join(dir, fileName); if (!(await checkRegularNoLink(file))) throw new Error(); await unlink(file); deleted.push(fileName); }
          catch { failed.push(fileName); }
        }
        json(res, 200, { moved: deleted, failed });
      } catch { error(res, 404, 'Could not open that folder.'); }
      return;
    }
    if (pathname === '/api/group') {
      const { source, target, names } = data;
      if (typeof source !== 'string' || typeof target !== 'string' || source === target || (source && !validName(source)) || (target && !validName(target)) || !Array.isArray(names) || !names.length || names.some(n => !validName(n))) { error(res, 400, 'Choose a different folder and valid file names.'); return; }
      try {
        const from = await folderPath(rootFolder, source);
        const to = await folderPath(rootFolder, target, true);
        const moved = [], failed = [];
        for (const fileName of new Set(names)) {
          try {
            const sourceFile = path.join(from, fileName);
            if (!(await checkRegularNoLink(sourceFile))) throw new Error();
            const candidate = await uniqueLink(sourceFile, to, fileName);
            try { await unlink(sourceFile); } catch (err) { await unlink(path.join(to, candidate)).catch(() => {}); throw err; }
            moved.push(fileName);
          } catch { failed.push(fileName); }
        }
        json(res, 200, { moved, failed });
      } catch { error(res, 409, 'Could not open or create that folder.'); }
      return;
    }
    if (pathname === '/api/links') {
      const action = data.action ?? 'add';
      const linksFile = path.join(rootFolder, '.dropfiles-links.json');
      let links;
      try { links = JSON.parse(await readFile(linksFile, 'utf8')); } catch (err) { if (err.code === 'ENOENT') links = []; else throw err; }
      if (!Array.isArray(links)) links = [];
      if (action === 'add') {
        const urlValue = data.url;
        if (!validUrl(urlValue)) { error(res, 400, 'Enter a valid http or https URL.'); return; }
        const linkItem = { url: urlValue, title: urlValue };
        if (!links.some(item => item.url === urlValue)) { links.push(linkItem); await writeFile(linksFile, JSON.stringify(links)); }
        json(res, 201, linkItem); return;
      }
      if (action === 'update') {
        const { original, url: nextUrl, title } = data;
        if (!validUrl(original) || !validUrl(nextUrl) || typeof title !== 'string' || !title.trim() || title.length > 500) { error(res, 400, 'Enter valid link details.'); return; }
        if (links.some(item => item.url === nextUrl && item.url !== original)) { error(res, 409, 'That URL is already saved.'); return; }
        const item = links.find(linkItem => linkItem.url === original);
        if (!item) { error(res, 404, 'Link not found.'); return; }
        item.url = nextUrl; item.title = title.trim(); await writeFile(linksFile, JSON.stringify(links)); json(res, 200, item); return;
      }
      if (action === 'delete') {
        const urls = data.urls;
        if (!Array.isArray(urls) || !urls.length || urls.some(value => !validUrl(value))) { error(res, 400, 'Enter valid link details.'); return; }
        const targets = new Set(urls);
        const deleted = links.filter(item => targets.has(item.url)).map(item => item.url);
        await writeFile(linksFile, JSON.stringify(links.filter(item => !targets.has(item.url)))); json(res, 200, { deleted }); return;
      }
      error(res, 400, 'Enter valid link details.'); return;
    }
  } catch (err) {
    if (!res.headersSent) {
      const status = err.message === 'invalid-folder' || err.code === 'ENOENT' || err.code === 'ELOOP' ? 404 : 500;
      error(res, status, status === 404 ? 'Could not open that folder.' : 'Server error.');
    } else res.destroy(err);
  }
});

server.listen(port, bind, () => {
  const actualPort = server.address().port;
  const hosts = [bind, ...(bind === '127.0.0.1' ? ['localhost'] : [])];
  for (const host of hosts) {
    allowedHosts.add(`${host}:${actualPort}`);
    if (actualPort === 80) allowedHosts.add(host);
  }
  console.log(`Dropfiles at http://${bind}:${actualPort} · saving to ${rootFolder}`);
});
