import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DEFAULT_USERNAME, ensureAuthRecord, passwordRecord, verifyPassword, writeAuthRecord } from './auth.mjs';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 12;
const cookieName = 'naphou_session';

export class AuthService {
  #folder;
  #record;
  #sessions = new Map();
  #failures = new Map();

  async initialize(folder) { this.#folder = folder; this.#record = await ensureAuthRecord(folder); }

  #session(req) {
    const cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map(part => {
      const at = part.indexOf('='); return at < 0 ? ['', ''] : [part.slice(0, at).trim(), part.slice(at + 1).trim()];
    }));
    const token = cookies[cookieName];
    if (!token) return null;
    const session = this.#sessions.get(token);
    if (!session || session.expiresAt < Date.now()) { this.#sessions.delete(token); return null; }
    return { token, session };
  }

  authenticated(req) { return !!this.#session(req); }
  mustChange(req) { return !!this.#session(req) && this.#record.mustChange; }

  async handle(req, res, pathname, json, error) {
    if (req.method === 'GET' && pathname === '/api/auth/status') {
      const signedIn = this.authenticated(req);
      json(res, 200, { authenticated: signedIn, mustChangePassword: signedIn && this.#record.mustChange }); return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      let body;
      try { body = await this.#body(req); } catch { error(res, 400, 'Invalid request body.'); return true; }
      const ip = req.socket.remoteAddress ?? 'unknown';
      const failures = this.#failures.get(ip) ?? { count: 0, until: 0 };
      if (failures.until > Date.now()) { error(res, 429, 'Too many login attempts. Try again later.'); return true; }
      const password = typeof body?.password === 'string' ? body.password : '';
      const username = typeof body?.username === 'string' ? body.username : '';
      const usernameMatches = Buffer.from(username).length === Buffer.from(DEFAULT_USERNAME).length && timingSafeEqual(Buffer.from(username), Buffer.from(DEFAULT_USERNAME));
      if (!usernameMatches || !verifyPassword(password, this.#record)) {
        failures.count++;
        if (failures.count >= 5) { failures.count = 0; failures.until = Date.now() + 60_000; }
        this.#failures.set(ip, failures);
        error(res, 401, 'Incorrect username or password.'); return true;
      }
      this.#failures.delete(ip);
      const token = randomBytes(32).toString('base64url');
      this.#sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
      res.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${req.socket.encrypted ? '; Secure' : ''}`);
      json(res, 200, { mustChangePassword: this.#record.mustChange }); return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const active = this.#session(req);
      if (active) this.#sessions.delete(active.token);
      res.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${req.socket.encrypted ? '; Secure' : ''}`);
      json(res, 200, { ok: true }); return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/change-password') {
      if (!this.authenticated(req)) { error(res, 401, 'Sign in first.'); return true; }
      let body;
      try { body = await this.#body(req); } catch { error(res, 400, 'Invalid request body.'); return true; }
      if (typeof body?.password !== 'string' || body.password.length < MIN_PASSWORD_LENGTH || body.password.length > 1024) {
        error(res, 400, `Choose a password with at least ${MIN_PASSWORD_LENGTH} characters.`); return true;
      }
      this.#record = passwordRecord(body.password, false);
      await writeAuthRecord(this.#folder, this.#record);
      json(res, 200, { ok: true, mustChangePassword: false }); return true;
    }
    return false;
  }

  async #body(req) {
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4096) throw new Error('body-too-large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
}
