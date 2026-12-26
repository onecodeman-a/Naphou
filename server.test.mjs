import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';


const ROOT = path.dirname(fileURLToPath(import.meta.url));
const headers = { 'X-Dropfiles-Upload': '1', 'Content-Type': 'application/json' };
const bootstrapPassword = 'synthetic-bootstrap-password';
async function fixtureEnv(temp, overrides = {}) {
  const env = { ...process.env };
  for (const name of ['ADMIN_PASSWORD_FILE', 'REQUIRE_HTTPS', 'PUBLIC_BASE_URL', 'TRUSTED_PROXY', 'TRUSTED_ORIGINS', 'PUBLIC_SHARING_ENABLED', 'DATA_DIR', 'SMB_MOUNTS_FILE', 'ALLOWED_STORAGE_ROOTS']) delete env[name];
  const secret = path.join(temp, 'admin.secret');
  await writeFile(secret, bootstrapPassword + '\n', { mode: 0o600 });
  return { ...env, ADMIN_PASSWORD_FILE: secret, ...overrides };
}

test('Node backend supports the app API and serves the frontend', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dropfiles-test-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--bind', '127.0.0.1', '--port', '0', '--folder', path.join(temp, 'data')], { cwd: ROOT, env: await fixtureEnv(temp) });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 1000))]);
    await rm(temp, { recursive: true, force: true });
  });
  let base;
  for (let attempt = 0; attempt < 100; attempt++) {
    const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (match) { base = `http://127.0.0.1:${match[1]}`; break; }
    if (child.exitCode !== null) throw new Error(`Backend exited: ${output}`);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(base, `Backend did not start: ${output}`);
  let cookie = '';
  const get = (route, init = {}) => fetch(base + route, { ...init, headers: { ...(init.headers ?? {}), ...(cookie ? { Cookie: cookie } : {}) } });
  const postJson = (route, value, uploadHeader = true) => get(route, {
    method: 'POST', headers: uploadHeader ? headers : { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });

  const home = await get('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /app-dropfiles/);
  assert.equal((await get('/api/links')).status, 401);
  assert.equal((await get('/api/search?q=note')).status, 401);
  const shareRedirect = await fetch(base + '/share/note?id=1', { redirect: 'manual' });
  assert.equal(shareRedirect.status, 302);
  assert.equal(shareRedirect.headers.get('location'), '/?next=%2Fshare%2Fnote%3Fid%3D1');
  const imageRedirect = await fetch(base + '/api/image?name=pixel.png', { redirect: 'manual' });
  assert.equal(imageRedirect.status, 302);
  assert.equal(imageRedirect.headers.get('location'), '/?next=%2Fapi%2Fimage%3Fname%3Dpixel.png');
  const downloadRedirect = await fetch(base + '/api/download?name=note.txt', { redirect: 'manual' });
  assert.equal(downloadRedirect.status, 302);
  assert.equal(downloadRedirect.headers.get('location'), '/?next=%2Fapi%2Fdownload%3Fname%3Dnote.txt');
  assert.deepEqual(await (await get('/api/auth/status')).json(), { authenticated: false, mustChangePassword: false });
  assert.equal((await postJson('/api/links', { url: 'https://example.test/blocked' })).status, 401);
  const login = await get('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: bootstrapPassword }) });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  assert.deepEqual(await login.json(), { mustChangePassword: true });
  assert.equal((await get('/api/links')).status, 401);
  const changed = await get('/api/auth/change-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-secure-test-password' }) });
  assert.equal(changed.status, 200);
  cookie = changed.headers.get('set-cookie').split(';')[0];
  assert.equal((await get('/api/links')).status, 200);
  assert.deepEqual(await (await get('/api/links')).json(), []);
  assert.deepEqual(await (await get('/api/folders')).json(), []);
  assert.equal((await get('/api/images')).status, 200);
  const settings = await (await get('/api/settings')).json();
  const databaseFile = path.join(temp, 'data', '.dropfiles-data.sqlite');
  assert.equal(settings.database, databaseFile);
  assert.equal(settings.uploadFolder, path.join(temp, 'data'));
  assert.deepEqual(settings.storageLocations, [
    { key: 'uploadFolder', label: 'Files and folders', path: path.join(temp, 'data'), relativePath: path.relative(ROOT, path.join(temp, 'data')) },
    { key: 'database', label: 'SQLite database (links, metadata, app state)', path: databaseFile, relativePath: path.relative(ROOT, databaseFile) },
  ]);
  assert.deepEqual(await (await get('/api/state')).json(), {});
  const savedState = { tab: 'links', folder: 'subfolder', view: 'tiles' };
  assert.equal((await get('/api/state', { method: 'PUT', headers: { ...headers }, body: JSON.stringify(savedState) })).status, 200);
  assert.deepEqual(await (await get('/api/state')).json(), savedState);
  assert.equal((await get('/api/state', { method: 'PUT', headers: { ...headers }, body: JSON.stringify({ tab: 'bad' }) })).status, 400);

  assert.equal((await postJson('/api/links', { url: 'https://example.test/one' })).status, 201);
  const noteResponse = await postJson('/api/links', { text: 'Hello **shared** note' });
  assert.equal(noteResponse.status, 201);
  const sharedNote = await noteResponse.json();
  await postJson('/api/links', { url: 'https://example.test/one' });
  assert.equal((await (await get('/api/links')).json()).length, 2);
  assert.equal((await postJson('/api/links', { action: 'update', original: 'https://example.test/one', url: 'https://example.test/two', title: 'Two' })).status, 200);
  assert.deepEqual((await (await get('/api/links')).json()).filter(item => 'url' in item), [{ url: 'https://example.test/two', title: 'Two' }]);
  assert.equal((await postJson('/api/links', { url: 'javascript:alert(1)' })).status, 400);

  const upload = async (name, bytes, folder = '') => get(`/api/files?name=${encodeURIComponent(name)}${folder ? `&folder=${encodeURIComponent(folder)}` : ''}`, {
    method: 'POST', headers: { 'X-Dropfiles-Upload': '1', 'Content-Type': 'application/octet-stream' }, body: bytes,
  });
  assert.deepEqual(await (await upload('note.txt', 'hello world')).json(), { name: 'note.txt' });
  assert.deepEqual(await (await upload('note.txt', 'again')).json(), { name: 'note (1).txt' });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/8n8AAAAASUVORK5CYII=', 'base64');
  await upload('pixel.png', png);
  const listing = await (await get('/api/images')).json();
  assert.equal(listing.files.length, 3);
  assert.equal(listing.images[0].name, 'pixel.png');
  assert.equal((await get('/api/search?q=a')).status, 400);
  const matchingMetadata = await (await get('/api/search?q=NOTE+document+11+bytes')).json();
  assert.deepEqual(matchingMetadata.matches.map(file => [file.name, file.folder, file.size]), [['note.txt', '', 11]]);
  const matchingType = await (await get('/api/search?q=IMAGE+PNG')).json();
  assert.deepEqual(matchingType.matches.map(file => file.name), ['pixel.png']);
  assert.deepEqual(matchingType.candidates, []);
  const image = await get('/api/image?name=pixel.png');
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const download = await get('/api/download?name=note.txt');
  assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''note.txt");
  assert.equal(await download.text(), 'hello world');
  await t.test('previews signed-in MP4 and PDF files with byte ranges, without changing downloads', async () => {
    const video = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom1234test-payload')]);
    const pdf = '%PDF-1.7\n% fixture';
    for (const [name, data] of [['movie.mp4', video], ['sample.pdf', pdf], ['fake.pdf', '<html>fixture</html>']]) {
      assert.equal((await upload(name, data)).status, 201);
    }
    const videoPath = '/api/preview?name=movie.mp4';
    assert.equal((await fetch(base + videoPath)).status, 401);
    const partial = await get(videoPath, { headers: { Range: 'bytes=4-7' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Type'), 'video/mp4');
    assert.equal(partial.headers.get('Content-Range'), `bytes 4-7/${video.length}`);
    assert.equal(partial.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(partial.headers.get('Cache-Control'), 'no-store');
    assert.equal(await partial.text(), 'ftyp');
    const tail = await get(videoPath, { headers: { Range: 'bytes=-7' } });
    assert.equal(tail.status, 206);
    assert.equal(await tail.text(), 'payload');
    const openEnded = await get(videoPath, { headers: { Range: 'bytes=8-' } });
    assert.equal(openEnded.status, 206);
    assert.deepEqual(Buffer.from(await openEnded.arrayBuffer()), video.subarray(8));
    for (const range of ['bytes=1000-', 'bytes=0-1,4-5', 'bytes=-0']) {
      const invalid = await get(videoPath, { headers: { Range: range } });
      assert.equal(invalid.status, 416);
      assert.equal(invalid.headers.get('Content-Range'), `bytes */${video.length}`);
    }
    const head = await get(videoPath, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Length'), String(video.length));
    assert.equal(await head.text(), '');
    const document = await get('/api/preview?name=sample.pdf');
    assert.equal(document.headers.get('Content-Type'), 'application/pdf');
    assert.match(document.headers.get('Content-Disposition'), /^inline;/);
    assert.equal(await document.text(), pdf);
    assert.equal((await get('/api/preview?name=fake.pdf')).status, 415);
    const searchable = await (await get('/api/search?q=unmatched+terms&content=1')).json();
    assert.deepEqual(searchable.matches, []);
    assert.deepEqual(searchable.candidates.map(file => file.name), ['fake.pdf', 'sample.pdf']);
    assert.equal((await get('/api/preview?name=note.txt')).status, 415);
    assert.match((await get('/api/download?name=sample.pdf')).headers.get('Content-Disposition'), /^attachment;/);
    await postJson('/api/trash/files/move', { folder: '', names: ['movie.mp4', 'sample.pdf', 'fake.pdf'] });
    for (const { key } of await (await get('/api/trash')).json()) {
      assert.equal((await postJson('/api/trash/files', { key, action: 'purge' })).status, 200);
    }
  });
  await t.test('serves private QuickTime previews with byte ranges for modern and older MOV files', async () => {
    const fixtures = [
      ['modern.MOV', Buffer.from('\0\0\0\x10ftypqt  \0\0\0\0')],
      ['classic.mov', Buffer.from('\0\0\0\x08wide\0\0\0\x0cmdatdata')],
    ];
    for (const [name, bytes] of fixtures) {
      assert.equal((await upload(name, bytes)).status, 201);
      const route = `/api/preview?name=${name}`;
      assert.equal((await fetch(base + route)).status, 401);
      const preview = await get(route, { headers: { Range: 'bytes=4-7' } });
      assert.equal(preview.status, 206);
      assert.equal(preview.headers.get('Content-Type'), 'video/quicktime');
      assert.equal(preview.headers.get('Content-Range'), `bytes 4-7/${bytes.length}`);
      assert.deepEqual(Buffer.from(await preview.arrayBuffer()), bytes.subarray(4, 8));
    }
    assert.equal((await upload('fake.mov', Buffer.from('\0\0\0\x04mdat'))).status, 201);
    assert.equal((await get('/api/preview?name=fake.mov')).status, 415);
    await postJson('/api/trash/files/move', { folder: '', names: ['modern.MOV', 'classic.mov', 'fake.mov'] });
    for (const { key } of await (await get('/api/trash')).json()) {
      assert.equal((await postJson('/api/trash/files', { key, action: 'purge' })).status, 200);
    }
  });
  await t.test('serves WebM and Matroska previews with container checks and byte ranges', async () => {
    const fixture = docType => {
      const fields = Buffer.concat([Buffer.from([0x42, 0x86, 0x81, 1, 0x42, 0x82, 0x80 | docType.length]), Buffer.from(docType)]);
      return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | fields.length]), fields]);
    };
    for (const [name, type, docType] of [['clip.webm', 'video/webm', 'webm'], ['clip.mkv', 'video/x-matroska', 'matroska']]) {
      const bytes = fixture(docType);
      assert.equal((await upload(name, bytes)).status, 201);
      const route = `/api/preview?name=${name}`;
      assert.equal((await fetch(base + route)).status, 401);
      const response = await get(route, { headers: { Range: 'bytes=0-3' } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('Content-Type'), type);
      assert.equal(response.headers.get('Content-Range'), `bytes 0-3/${bytes.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(0, 4));
    }
    assert.equal((await upload('wrong.webm', fixture('matroska'))).status, 201);
    assert.equal((await get('/api/preview?name=wrong.webm')).status, 415);
    assert.equal((await upload('cut.mkv', fixture('matroska').subarray(0, 9))).status, 201);
    assert.equal((await get('/api/preview?name=cut.mkv')).status, 415);
    await postJson('/api/trash/files/move', { folder: '', names: ['clip.webm', 'clip.mkv', 'wrong.webm', 'cut.mkv'] });
    for (const { key } of await (await get('/api/trash')).json()) {
      assert.equal((await postJson('/api/trash/files', { key, action: 'purge' })).status, 200);
    }
  });
  await t.test('streams private audio previews with verified MIME types and seeking', async () => {
    // Container signatures only; no playable audio is needed to test HTTP streaming.
    const oggHeader = Buffer.alloc(28);
    oggHeader.write('OggS'); oggHeader[26] = 1; oggHeader[27] = 8;
    const fixtures = [
      ['track.mp3', 'audio/mpeg', Buffer.from('ID3\x03\0\0\0\0\0\0')],
      ['track.m4a', 'audio/mp4', Buffer.from('\0\0\0\x10ftypM4A \0\0\0\0')],
      ['track.wav', 'audio/wav', Buffer.from('RIFF\0\0\0\0WAVE')],
      ['track.flac', 'audio/flac', Buffer.from('fLaC')],
      ['track.opus', 'audio/ogg', Buffer.concat([oggHeader, Buffer.from('OpusHead')])],
    ];
    for (const [name, type, bytes] of fixtures) {
      assert.equal((await upload(name, bytes)).status, 201);
      const route = `/api/preview?name=${name}`;
      assert.equal((await fetch(base + route)).status, 401);
      const response = await get(route, { headers: { Range: 'bytes=0-3' } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('Content-Type'), type);
      assert.equal(response.headers.get('Content-Range'), `bytes 0-3/${bytes.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(0, 4));
    }
    assert.equal((await upload('fake.ogg', Buffer.concat([oggHeader, Buffer.from('\x80theora', 'latin1')]))).status, 201);
    assert.equal((await get('/api/preview?name=fake.ogg')).status, 415);
    await postJson('/api/trash/files/move', { folder: '', names: [...fixtures.map(([name]) => name), 'fake.ogg'] });
    for (const { key } of await (await get('/api/trash')).json()) {
      assert.equal((await postJson('/api/trash/files', { key, action: 'purge' })).status, 200);
    }
  });
  const imageShareKey = '/share/image?name=pixel.png';
  assert.deepEqual(await (await get(`/api/share?key=${encodeURIComponent(imageShareKey)}`)).json(), { key: imageShareKey, enabled: false });
  assert.equal((await fetch(base + imageShareKey, { redirect: 'manual' })).status, 302);
  assert.equal((await postJson('/api/share', { key: imageShareKey, enabled: true })).status, 200);
  assert.deepEqual(await (await get(`/api/share?key=${encodeURIComponent(imageShareKey)}`)).json(), { key: imageShareKey, enabled: true });
  const sharedImage = await fetch(base + imageShareKey);
  assert.equal(sharedImage.status, 200);
  assert.match(sharedImage.headers.get('content-type'), /^text\/html/);
  const sharedImagePage = await sharedImage.text();
  assert.match(sharedImagePage, /<img[^>]+\/share\/image\?name=pixel\.png&amp;raw=1/);
  const sharedImageBytes = await fetch(base + imageShareKey + '&raw=1');
  assert.equal(sharedImageBytes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await sharedImageBytes.arrayBuffer()), png);
  assert.match(sharedImagePage, /pixel\.png/);
  assert.equal((await postJson('/api/share', { key: imageShareKey, enabled: false })).status, 200);
  assert.deepEqual(await (await get(`/api/share?key=${encodeURIComponent(imageShareKey)}`)).json(), { key: imageShareKey, enabled: false });
  assert.equal((await fetch(base + imageShareKey, { redirect: 'manual' })).status, 302);
  assert.equal((await fetch(base + imageShareKey + '&raw=1', { redirect: 'manual' })).status, 302);

  const fileShareKey = '/share/file?name=note.txt';
  assert.equal((await postJson('/api/share', { key: fileShareKey, enabled: true })).status, 200);
  const sharedFile = await fetch(base + fileShareKey);
  assert.equal(sharedFile.status, 200);
  assert.equal(sharedFile.headers.get('content-disposition'), "attachment; filename*=UTF-8''note.txt");
  assert.equal(await sharedFile.text(), 'hello world');

  const noteShareKey = `/share/note?id=${sharedNote.id}`;
  assert.equal((await postJson('/api/share', { key: noteShareKey, enabled: true })).status, 200);
  const sharedNotePage = await fetch(base + noteShareKey);
  assert.equal(sharedNotePage.status, 200);
  assert.match(sharedNotePage.headers.get('content-type'), /^text\/html/);
  assert.match(await sharedNotePage.text(), /Hello <strong>shared<\/strong> note/);
  const missingNotePage = await get('/share/note?id=999');
  assert.equal(missingNotePage.status, 404);
  assert.equal((await postJson('/api/share', { key: '/api/state', enabled: true })).status, 400);
  const zipResponse = await postJson('/api/download-zip', { folder: '', names: ['note.txt', 'pixel.png'] });
  assert.equal(zipResponse.status, 200);
  assert.equal(zipResponse.headers.get('content-type'), 'application/zip');
  assert.match(zipResponse.headers.get('content-disposition'), /attachment; filename\*=UTF-8''dropfiles\.zip/);
  const zipBuffer = Buffer.from(await zipResponse.arrayBuffer());
  assert.equal(zipBuffer.readUInt32LE(0), 0x04034b50);
  assert.equal(zipBuffer.readUInt32LE(zipBuffer.length - 22), 0x06054b50);
  assert.equal(zipBuffer.readUInt16LE(zipBuffer.length - 22 + 10), 2);
  assert.ok(zipBuffer.includes(Buffer.from('note.txt')));
  assert.ok(zipBuffer.includes(Buffer.from('pixel.png')));
  assert.ok(zipBuffer.includes(Buffer.from('hello world')));
  assert.equal((await postJson('/api/files', {}, false)).status, 403);
  assert.equal((await postJson('/api/group', { source: '', target: 'subfolder', names: ['note.txt'] })).status, 200);
  const folders = await (await get('/api/folders')).json();
  assert.deepEqual(folders, [{ path: 'subfolder', depth: 0 }]);
  assert.equal((await get('/api/images?folder=subfolder')).status, 200);
  assert.deepEqual((await (await get('/api/search?q=subfolder+note')).json()).matches.map(file => file.folder), ['subfolder']);
  const streamedMove = await postJson('/api/group', { source: 'subfolder', target: '', names: ['note.txt', 'missing.txt'], progress: true });
  assert.equal(streamedMove.status, 200);
  assert.match(streamedMove.headers.get('content-type'), /application\/x-ndjson/);
  const moveEvents = (await streamedMove.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(moveEvents[0].phase, 'preparing');
  assert.ok(moveEvents.some(event => event.type === 'progress' && event.totalBytes === 11 && event.completedBytes === 11));
  assert.deepEqual(moveEvents.at(-1), { type: 'result', moved: ['note.txt'], failed: ['missing.txt'] });
  assert.equal((await postJson('/api/group', { source: '', target: 'subfolder', names: ['note.txt'] })).status, 200);
  const trashName = 'note (1).txt', query = `?name=${encodeURIComponent(trashName)}`;
  const trashShare = `/share/file${query}`;
  assert.equal((await postJson('/api/share', { key: trashShare, enabled: true })).status, 200);
  assert.deepEqual(await (await postJson('/api/trash/files/move', { folder: '', names: [trashName, 'missing.txt'] })).json(), { moved: [trashName], failed: ['missing.txt'] });
  assert.equal((await get(`/api/download${query}`)).status, 404);
  assert.equal((await get('/api/download?folder=.dropfiles-trash&name=data')).status, 404);
  assert.equal((await fetch(base + trashShare, { redirect: 'manual' })).status, 302);
  const [trashedFile] = await (await get('/api/trash')).json();
  assert.equal(trashedFile.label, trashName);
  assert.equal(trashedFile.provider, 'local');
  assert.equal(trashedFile.state, 'ready');
  const restore = () => postJson('/api/trash/files', { key: trashedFile.key, action: 'restore' });
  assert.equal((await postJson('/api/trash/files', { key: trashedFile.key, action: 'restore' }, false)).status, 403);
  assert.equal((await upload(trashName, 'new contents')).status, 201);
  assert.equal((await restore()).status, 409);
  assert.equal(await (await get(`/api/download${query}`)).text(), 'new contents');
  assert.equal((await postJson('/api/rename', { folder: '', name: trashName, newName: 'replacement.txt' })).status, 200);
  assert.deepEqual(await (await restore()).json(), { changed: [trashedFile.key] });
  assert.equal(await (await get(`/api/download${query}`)).text(), 'again');
  assert.equal((await fetch(base + trashShare, { redirect: 'manual' })).status, 302);
  assert.equal((await restore()).status, 404);
  assert.deepEqual(await (await postJson('/api/delete', { folder: '', names: [trashName, 'replacement.txt'] })).json(), { moved: [trashName, 'replacement.txt'], failed: [] });
  const filesInTrash = await (await get('/api/trash')).json();
  assert.equal(filesInTrash.length, 2);
  for (const { key } of filesInTrash) assert.deepEqual(await (await postJson('/api/trash/files', { key, action: 'purge' })).json(), { changed: [key] });
  assert.deepEqual(await (await get('/api/trash')).json(), []);
  const deletedLinks = await postJson('/api/links', { action: 'delete', urls: ['https://example.test/two'] });
  assert.deepEqual(await deletedLinks.json(), { deleted: ['https://example.test/two'] });
  assert.deepEqual((await (await get('/api/links')).json()).filter(item => 'url' in item), []);
  const inspection = new DatabaseSync(databaseFile);
  assert.deepEqual(
    inspection.prepare('SELECT folder, name FROM files ORDER BY folder, name').all().map(row => ({ ...row })),
    [{ folder: '', name: 'pixel.png' }, { folder: 'subfolder', name: 'note.txt' }],
  );
  assert.equal(inspection.prepare('SELECT COUNT(*) AS count FROM links WHERE deleted_at IS NULL').get().count, 0);
  assert.equal(inspection.prepare('SELECT COUNT(*) AS count FROM links WHERE deleted_at IS NOT NULL').get().count, 1);
  assert.equal(inspection.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 1);
  inspection.close();
  await t.test('preserves rename conflicts, nested folders, and deletion confirmation', async () => {
    assert.equal((await postJson('/api/rename', { folder: '', name: 'pixel.png', newName: 'renamed.png' })).status, 200);
    assert.deepEqual(Buffer.from(await (await get('/api/image?name=renamed.png')).arrayBuffer()), png);
    await upload('occupied.png', png);
    assert.equal((await postJson('/api/rename', { folder: '', name: 'renamed.png', newName: 'occupied.png' })).status, 409);
    assert.equal((await get('/api/download?name=renamed.png')).status, 200);
    assert.equal((await postJson('/api/folders', { name: 'nested', parent: 'subfolder' })).status, 201);
    assert.equal((await postJson('/api/folders', { name: 'nested', parent: 'subfolder' })).status, 409);
    assert.equal((await upload('nested.txt', 'nested fixture', 'subfolder/nested')).status, 201);
    assert.equal(await (await get('/api/download?folder=subfolder%2Fnested&name=nested.txt')).text(), 'nested fixture');
    assert.deepEqual(await (await get('/api/folders?folder=')).json(), [{ path: 'subfolder', depth: 0 }]);
    assert.deepEqual(await (await get('/api/folders?folder=subfolder')).json(), [{ path: 'subfolder/nested', depth: 1 }]);
    assert.deepEqual((await (await get('/api/images?folder=subfolder')).json()).folders, ['nested']);
    assert.deepEqual((await (await get('/api/images?folder=subfolder%2Fnested')).json()).folders, []);
    const sizes = await (await get('/api/folder-sizes')).json();
    assert.equal(sizes.folders['subfolder/nested'], Buffer.byteLength('nested fixture'));
    assert.deepEqual(sizes.tree, [{ path: 'subfolder', depth: 0 }, { path: 'subfolder/nested', depth: 1 }]);
    assert.deepEqual(await (await postJson('/api/folder-delete', { folder: 'subfolder' })).json(), {
      requiresConfirmation: true, fileCount: 2, confirmation: 'delete subfolder',
    });
    // Baseline: a wrong phrase repeats the confirmation prompt without deleting.
    const wrongConfirmation = await postJson('/api/folder-delete', { folder: 'subfolder', confirmation: 'wrong' });
    assert.equal(wrongConfirmation.status, 200);
    assert.equal((await wrongConfirmation.json()).requiresConfirmation, true);
    assert.equal((await postJson('/api/folder-delete', { folder: 'subfolder', confirmation: 'delete subfolder' })).status, 200);
    assert.equal((await get('/api/download?folder=subfolder%2Fnested&name=nested.txt')).status, 404);
    assert.deepEqual(await (await get('/api/folders')).json(), []);
    const index = new DatabaseSync(databaseFile);
    try { assert.equal(index.prepare("SELECT COUNT(*) AS count FROM files WHERE folder <> ''").get().count, 0); }
    finally { index.close(); }
  });

  await t.test('preserves note limits, edits, deletion, and public share revocation', async () => {
    assert.equal((await postJson('/api/notes', { text: 'x'.repeat(4001) })).status, 400);
    assert.equal((await postJson('/api/notes', { text: '   ' })).status, 400);
    const created = await postJson('/api/notes', { text: 'x'.repeat(4000) });
    assert.equal(created.status, 201);
    const note = await created.json();
    assert.equal((await postJson('/api/notes', { action: 'update', id: note.id, text: 'Updated **fixture**' })).status, 200);
    assert.ok((await (await get('/api/notes')).json()).some(item => item.id === note.id && item.text === 'Updated **fixture**'));
    const key = `/share/note?id=${note.id}`;
    assert.equal((await postJson('/api/share', { key, enabled: true })).status, 200);
    assert.match(await (await fetch(base + key)).text(), /Updated <strong>fixture<\/strong>/);
    assert.equal((await postJson('/api/share', { key, enabled: false })).status, 200);
    assert.equal((await fetch(base + key, { redirect: 'manual' })).status, 302);
    assert.equal((await postJson('/api/notes', { action: 'delete', ids: [note.id] })).status, 200);
    assert.ok(!(await (await get('/api/notes')).json()).some(item => item.id === note.id));
    assert.equal((await get(key)).status, 404);
  });

  await t.test('keeps internal database and temporary names out of file APIs', async () => {
    const listing = await (await get('/api/images')).json();
    assert.ok(listing.files.every(file => !file.name.startsWith('.')));
    for (const name of ['.dropfiles-data.sqlite', '.dropfiles-data.sqlite-wal', '.dropfiles-data.sqlite-shm', '.dropfiles-fixture']) {
      assert.equal((await get(`/api/download?name=${encodeURIComponent(name)}`)).status, 404);
      assert.equal((await upload(name, 'fixture')).status, 400);
      assert.equal((await postJson('/api/download-zip', { folder: '', names: [name] })).status, 400);
    }
  });

  const badHost = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: Number(new URL(base).port), path: '/', headers: { Host: 'evil.example' } }, response => { response.resume(); resolve(response); });
    request.on('error', reject); request.end();
  });
  assert.equal(badHost.statusCode, 403);
});

test('persists sessions, files, notes, links, shares, and app state across restarts', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dropfiles-restart-'));
  const dataFolder = path.join(temp, 'data');
  const children = [];
  t.after(async () => {
    for (const child of children) child.kill('SIGTERM');
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null)
      .map(child => once(child, 'exit')));
    await rm(temp, { recursive: true, force: true });
  });
  const start = async () => {
    const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--bind', '127.0.0.1', '--port', '0', '--folder', dataFolder], { cwd: ROOT, env: await fixtureEnv(temp) });
    children.push(child);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    for (let attempt = 0; attempt < 100; attempt++) {
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) return `http://127.0.0.1:${match[1]}`;
      if (child.exitCode !== null) throw new Error(`Backend exited: ${output}`);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(`Backend did not start: ${output}`);
  };
  let base = await start();
  let cookie = '';
  const call = (route, init = {}) => fetch(base + route, { ...init, headers: { ...(init.headers ?? {}), ...(cookie ? { Cookie: cookie } : {}) } });
  const login = await call('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: bootstrapPassword }) });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  const changed = await call('/api/auth/change-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'another-secure-password' }) });
  assert.equal(changed.status, 200);
  cookie = changed.headers.get('set-cookie').split(';')[0];
  const state = { tab: 'links', folder: '', view: 'tiles' };
  assert.equal((await call('/api/state', { method: 'PUT', headers, body: JSON.stringify(state) })).status, 200);
  assert.equal((await call('/api/links', { method: 'POST', headers, body: JSON.stringify({ url: 'https://example.test/persisted' }) })).status, 201);
  const noteResponse = await call('/api/notes', { method: 'POST', headers, body: JSON.stringify({ text: 'Persistent **note**' }) });
  assert.equal(noteResponse.status, 201);
  const note = await noteResponse.json();
  const shareKey = `/share/note?id=${note.id}`;
  assert.equal((await call('/api/share', { method: 'POST', headers, body: JSON.stringify({ key: shareKey, enabled: true }) })).status, 200);
  assert.equal((await call('/api/files?name=persistent.txt', {
    method: 'POST', headers: { 'X-Dropfiles-Upload': '1', 'Content-Type': 'application/octet-stream' }, body: 'persistent bytes',
  })).status, 201);
  children[0].kill('SIGTERM');
  await once(children[0], 'exit');

  base = await start();
  assert.deepEqual(await (await call('/api/state')).json(), state);
  assert.deepEqual(await (await call('/api/links')).json(), [
    { url: 'https://example.test/persisted', title: 'https://example.test/persisted' }, note,
  ]);
  assert.equal(await (await call('/api/download?name=persistent.txt')).text(), 'persistent bytes');
  assert.equal(await readFile(path.join(dataFolder, 'persistent.txt'), 'utf8'), 'persistent bytes');
  assert.deepEqual(await (await call(`/api/share?key=${encodeURIComponent(shareKey)}`)).json(), { key: shareKey, enabled: true });
  assert.match(await (await fetch(base + shareKey)).text(), /Persistent <strong>note<\/strong>/);
  const loggedOut = await call('/api/auth/logout', { method: 'POST', headers, body: '{}' });
  assert.equal(loggedOut.status, 200);
  assert.equal((await call('/api/notes')).status, 401);
  const oldPassword = await call('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'naphou' }),
  });
  assert.equal(oldPassword.status, 401);
  const newPassword = await call('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'another-secure-password' }),
  });
  assert.equal(newPassword.status, 200);
  assert.deepEqual(await newPassword.json(), { mustChangePassword: false });
});
