import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './database.mjs';
import { passwordRecord, verifyPassword } from './auth.mjs';
import { securityConfig, requestIsHttps, validMutation } from './security.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const initialPassword = 'synthetic-initial-password';
const headers = { 'Content-Type': 'application/json', 'X-Dropfiles-Upload': '1' };

async function fixture(t, overrides = {}, prepare) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'naphou-security-'));
  const folder = path.join(temp, 'uploads');
  await mkdir(folder);
  const secret = path.join(temp, 'admin.secret');
  await writeFile(secret, initialPassword + '\n', { mode: 0o600 });
  const env = { ...process.env };
  for (const key of ['ADMIN_PASSWORD_FILE', 'REQUIRE_HTTPS', 'PUBLIC_BASE_URL', 'TRUSTED_PROXY', 'TRUSTED_ORIGINS', 'PUBLIC_SHARING_ENABLED', 'DATA_DIR', 'SMB_MOUNTS_FILE', 'ALLOWED_STORAGE_ROOTS']) delete env[key];
  Object.assign(env, { ADMIN_PASSWORD_FILE: secret }, overrides);
  if (prepare) await prepare({ temp, folder, secret });
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--bind', '127.0.0.1', '--port', '0', '--folder', folder], { cwd: ROOT, env });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    await rm(temp, { recursive: true, force: true });
  });
  let port;
  for (let attempt = 0; attempt < 200; attempt++) {
    const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (match) { port = Number(match[1]); break; }
    if (child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const request = (route, init = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method: init.method ?? 'GET', headers: init.headers ?? {} }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text), cookie: res.headers['set-cookie']?.[0].split(';')[0] });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`Test request timed out: ${route}`)));
    req.end(init.body);
  });
  return { temp, folder, secret, request, port, output };
}
const post = (request, route, body, cookie, extra = {}) => request(route, {
  method: 'POST', headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}), ...extra }, body: JSON.stringify(body),
});
const login = (request, password = initialPassword, extra = {}) => post(request, '/api/auth/login', { username: 'admin', password }, null, extra);

test('security configuration validates deployment policy and never trusts arbitrary forwarding headers', () => {
  for (const env of [
    { REQUIRE_HTTPS: 'yes' }, { PUBLIC_SHARING_ENABLED: '0' }, { REQUIRE_HTTPS: 'true' },
    { TRUSTED_PROXY: '*' }, { TRUSTED_PROXY: '127.0.0.0/8' }, { PUBLIC_BASE_URL: 'https://hub.example' },
    { PUBLIC_BASE_URL: 'http://user:password@hub.example' }, { PUBLIC_BASE_URL: 'http://hub.example/path' },
    { TRUSTED_ORIGINS: 'null' },
  ]) assert.throws(() => securityConfig(env));
  const config = securityConfig({ REQUIRE_HTTPS: 'true', PUBLIC_BASE_URL: 'https://hub.example', TRUSTED_PROXY: '127.0.0.1' });
  const req = { method: 'POST', socket: { remoteAddress: '192.0.2.1' }, headers: { host: 'hub.example', 'x-forwarded-proto': 'https' } };
  assert.equal(requestIsHttps(req, config), false);
  req.socket.remoteAddress = '::ffff:127.0.0.1';
  assert.equal(requestIsHttps(req, config), true);
  req.headers['x-forwarded-proto'] = 'https,http';
  assert.equal(requestIsHttps(req, config), false);
  req.headers.origin = 'https://hub.example';
  assert.equal(validMutation(req, config), true);
  req.headers.origin = 'https://hub.example.evil.test';
  assert.equal(validMutation(req, config), false);
  const dev = securityConfig({ TRUSTED_ORIGINS: 'http://localhost:4200' });
  req.headers.origin = 'http://localhost:4200';
  assert.equal(validMutation(req, dev), true);
});

test('bootstrap requires a strong external secret; password resets revoke sessions atomically', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'naphou-bootstrap-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const folder = path.join(temp, 'uploads');
  await mkdir(folder);
  assert.throws(() => openDatabase(folder, { passwordFile: null }), /ADMIN_PASSWORD_FILE/);
  const secret = path.join(temp, 'admin.secret');
  await writeFile(secret, 'short');
  assert.throws(() => openDatabase(folder, { passwordFile: secret }), /ADMIN_PASSWORD_FILE/);
  const inside = path.join(folder, 'password.txt');
  await writeFile(inside, initialPassword);
  assert.throws(() => openDatabase(folder, { passwordFile: inside }), /outside/);
  await writeFile(secret, initialPassword + '\n');
  let db = openDatabase(folder, { passwordFile: secret });
  assert.equal(verifyPassword(initialPassword, db.ensureAuthRecord()), true);
  db.createSession('expired-session', Date.now() - 1);
  assert.equal(db.getSession('expired-session'), null);
  db.createSession('valid-session', Date.now() + 60_000);
  const previousHash = db.ensureAuthRecord().hash;
  db.writeAuthRecord(passwordRecord('new-synthetic-password'));
  assert.equal(db.getSession('valid-session'), null);
  assert.equal(db.createSession('stale-login', Date.now() + 60_000, previousHash), false);
  assert.equal(db.getSession('stale-login'), null);
  assert.equal(db.writeAuthRecord(passwordRecord('stale-password-change'), undefined, previousHash), false);
  assert.equal(verifyPassword('new-synthetic-password', db.ensureAuthRecord()), true);
  db.close();
  // Bootstrap is not an ongoing password override; missing old mounts are harmless.
  db = openDatabase(folder, { passwordFile: '/nonexistent/bootstrap/secret' });
  try { assert.equal(verifyPassword('new-synthetic-password', db.ensureAuthRecord()), true); }
  finally { db.close(); }
});

test('fresh startup without bootstrap and HTTPS startup with a legacy default fail closed', async t => {
  const missing = await fixture(t, { ADMIN_PASSWORD_FILE: '' });
  assert.equal(missing.port, undefined);
  assert.match(missing.output, /ADMIN_PASSWORD_FILE/);
  assert.ok(!missing.output.includes(initialPassword));
  const legacy = await fixture(t, { REQUIRE_HTTPS: 'true', PUBLIC_BASE_URL: 'https://hub.example', TRUSTED_PROXY: '127.0.0.1' }, async ({ folder }) => {
    const db = openDatabase(folder, { initialPassword });
    db.writeAuthRecord(passwordRecord('naphou', true));
    db.close();
  });
  assert.equal(legacy.port, undefined);
  assert.match(legacy.output, /Reset the legacy default password/);
});

test('HTTP security guards, private authorization, session rotation, rate limits and online reset', async t => {
  const { request, port, folder } = await fixture(t);
  assert.ok(port);
  const home = await request('/');
  assert.equal(home.status, 200);
  const health = await request('/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json(), { ok: true });
  assert.equal(home.headers['x-frame-options'], 'DENY');
  assert.equal(home.headers['referrer-policy'], 'no-referrer');
  assert.match(home.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.ok(!home.headers['strict-transport-security']);
  for (const route of ['/api/notes', '/api/links', '/api/settings', '/api/state', '/api/folders', '/api/folder-sizes', '/api/images', '/api/share?key=x']) {
    assert.equal((await request(route)).status, 401, route);
  }
  for (const route of ['/api/files', '/api/group', '/api/delete', '/api/rename', '/api/notes', '/api/links', '/api/folders', '/api/folder-delete', '/api/share', '/api/download-zip', '/api/auth/change-password']) {
    assert.equal((await post(request, route, {})).status, 401, route);
  }
  assert.equal((await request('/%ZZ')).status, 400);
  assert.equal((await request('/api/%E0%A4%A')).status, 400);
  assert.equal((await request('/')).status, 200); // Malformed URLs must not kill the process.
  assert.equal((await request('/', { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await request('/api/auth/login', { method: 'POST', headers, body: 'null' })).status, 400);
  assert.equal((await request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: 'x'.repeat(17 * 1024) }) })).status, 413);
  assert.equal((await login(request, initialPassword, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await login(request, initialPassword, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const first = await login(request, initialPassword, { Origin: `http://127.0.0.1:${port}` });
  assert.equal(first.status, 200);
  assert.match(first.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  const second = await login(request);
  assert.equal((await request('/api/settings', { headers: { Cookie: first.cookie } })).status, 401); // Forced change.
  const changed = await post(request, '/api/auth/change-password', { password: 'changed-synthetic-password' }, first.cookie);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.cookie, first.cookie);
  for (const cookie of [first.cookie, second.cookie]) assert.equal((await request('/api/notes', { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await request('/api/notes', { headers: { Cookie: changed.cookie } })).status, 200);
  assert.equal((await post(request, '/api/auth/logout', {}, changed.cookie, { Origin: 'null' })).status, 403);
  assert.equal((await post(request, '/api/notes', { text: 'blocked' }, changed.cookie, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(request, '/api/auth/change-password', { password: 'next-synthetic-password' }, changed.cookie)).status, 403);
  assert.equal((await post(request, '/api/auth/change-password', { password: 'next-synthetic-password', currentPassword: 'wrong' }, changed.cookie)).status, 403);
  const next = await post(request, '/api/auth/change-password', { password: 'next-synthetic-password', currentPassword: 'changed-synthetic-password' }, changed.cookie);
  assert.equal(next.status, 200);
  assert.equal((await request('/api/notes', { headers: { Cookie: changed.cookie } })).status, 401);
  const db = openDatabase(folder, { passwordFile: null });
  db.writeAuthRecord(passwordRecord('reset-synthetic-password'));
  db.close();
  assert.equal((await request('/api/notes', { headers: { Cookie: next.cookie } })).status, 401);
  assert.equal((await login(request, 'reset-synthetic-password')).status, 200); // No server restart.
  const failures = await Promise.all(Array.from({ length: 6 }, () => login(request, 'wrong-password')));
  assert.deepEqual(failures.map(result => result.status).sort(), [401, 401, 401, 401, 401, 429]);
  const throttled = await login(request, 'reset-synthetic-password', { 'X-Forwarded-For': '192.0.2.100' });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers['retry-after'], '60');
});

test('file and shared routes reject symlink parents, leaf symlinks and encoded traversal', async t => {
  const { request, folder, temp, port } = await fixture(t);
  assert.ok(port);
  const signedIn = await login(request);
  const changed = await post(request, '/api/auth/change-password', { password: 'path-test-password' }, signedIn.cookie);
  const cookie = changed.cookie;
  const oversized = await request('/api/files?name=oversized.bin', {
    method: 'POST', headers: { ...headers, Cookie: cookie, 'Content-Length': String(256 * 1024 * 1024 + 1) }, body: 'x',
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.connection, 'close');
  const outside = path.join(temp, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'outside.png'), 'private outside fixture');
  await symlink(outside, path.join(folder, 'escape'), 'dir');
  await symlink(path.join(outside, 'outside.png'), path.join(folder, 'leaf.png'));
  for (const route of ['/api/download?name=outside.png&folder=escape', '/api/image?name=outside.png&folder=escape', '/api/download?name=leaf.png', '/api/image?name=leaf.png', '/api/images?folder=escape', '/api/download?name=outside.png&folder=%2E%2E%2Foutside', '/api/download?name=%2E%2E%2Foutside.png']) {
    assert.equal((await request(route, { headers: { Cookie: cookie } })).status, 404, route);
  }
  assert.equal((await post(request, '/api/download-zip', { folder: 'escape', names: ['outside.png'] }, cookie)).status, 404);
  const key = '/share/file?name=outside.png&folder=escape';
  assert.equal((await post(request, '/api/share', { key, enabled: true }, cookie)).status, 404);
  const db = openDatabase(folder, { passwordFile: null });
  db.enableShare(key); // Simulate an already-enabled legacy link whose parent was replaced.
  db.close();
  assert.equal((await request(key)).status, 404);
  assert.equal(await readFile(path.join(outside, 'outside.png'), 'utf8'), 'private outside fixture');
  // Active content is never served as executable HTML, including SVG previews.
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  assert.equal((await request('/api/files?name=active.svg', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', Cookie: cookie }, body: svg })).status, 201);
  const image = await request('/api/image?name=active.svg', { headers: { Cookie: cookie } });
  assert.match(image.headers['content-security-policy'], /sandbox; default-src 'none'/);
  const note = await post(request, '/api/notes', { text: '<script>alert(1)</script> [x](javascript:alert(1))' }, cookie);
  const noteKey = `/share/note?id=${note.json().id}`;
  assert.equal((await post(request, '/api/share', { key: noteKey, enabled: true }, cookie)).status, 200);
  const page = await request(noteKey);
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes('<script>'));
  assert.ok(!page.text.includes('href="javascript:'));
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
});

test('global sharing disable hides legacy shares without deleting flags and blocks re-enabling', async t => {
  const key = '/share/note?id=1';
  const { request, port, folder } = await fixture(t, { PUBLIC_SHARING_ENABLED: 'false' }, async ({ folder }) => {
    const db = openDatabase(folder, { initialPassword });
    db.addNote('private fixture');
    db.enableShare(key);
    db.close();
  });
  assert.ok(port);
  assert.equal((await request(key)).status, 302);
  const signedIn = await login(request);
  const changed = await post(request, '/api/auth/change-password', { password: 'sharing-test-password' }, signedIn.cookie);
  const state = await request(`/api/share?key=${encodeURIComponent(key)}`, { headers: { Cookie: changed.cookie } });
  assert.equal(state.json().enabled, false);
  assert.equal((await post(request, '/api/share', { key, enabled: true }, changed.cookie)).status, 403);
  const db = openDatabase(folder, { passwordFile: null });
  try { assert.equal(db.isShared(key), true); } finally { db.close(); }
});

test('HTTPS mode requires a trusted TLS proxy and sets Secure cookies', async t => {
  const env = { REQUIRE_HTTPS: 'true', PUBLIC_BASE_URL: 'https://hub.example', TRUSTED_PROXY: '127.0.0.1' };
  const { request, port } = await fixture(t, env);
  assert.ok(port);
  assert.equal((await request('/')).status, 426);
  const proxy = { Host: 'hub.example', 'X-Forwarded-Proto': 'https', Origin: 'https://hub.example' };
  const signedIn = await login(request, initialPassword, proxy);
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.headers['set-cookie'][0], /; Secure/);
  assert.equal(signedIn.headers['strict-transport-security'], 'max-age=31536000');
  const logout = await post(request, '/api/auth/logout', {}, signedIn.cookie, proxy);
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0; Secure/);
  assert.equal((await login(request, initialPassword, { ...proxy, Origin: 'https://evil.example' })).status, 403);
  const untrusted = await fixture(t, { ...env, TRUSTED_PROXY: '192.0.2.1' });
  assert.ok(untrusted.port);
  assert.equal((await untrusted.request('/', { headers: proxy })).status, 426);
});
