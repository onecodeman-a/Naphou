import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DEFAULT_USERNAME, passwordRecord, verifyPassword } from './auth.mjs';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 15 * 60 * 1000;
const MAX_FAILURE_IPS = 1024;
const cookieName = 'naphou_session';

export class AuthService {
  #db;
  #secure;
  #failures = new Map();
  #attempts = { count: 0, until: 0 };

  async initialize(db, { secureCookies = false } = {}) {
    this.#db = db;
    this.#secure = secureCookies;
  }

  #cookie(req, res, token, maxAge) {
    res.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${this.#secure || req.socket.encrypted ? '; Secure' : ''}`);
  }

  #session(req) {
    const cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map(part => {
      const at = part.indexOf('='); return at < 0 ? ['', ''] : [part.slice(0, at).trim(), part.slice(at + 1).trim()];
    }));
    const token = cookies[cookieName];
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const session = this.#db.getSession(token);
    return session ? { token, session } : null;
  }

  authenticated(req) { return !!this.#session(req); }
  mustChange(req) { return !!this.#session(req) && this.#db.ensureAuthRecord().mustChange; }

  async handle(req, res, pathname, json, error) {
    if (req.method === 'GET' && pathname === '/api/auth/status') {
      const signedIn = this.authenticated(req);
      json(res, 200, { authenticated: signedIn, mustChangePassword: signedIn && this.#db.ensureAuthRecord().mustChange }); return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const now = Date.now();
      // Bound both memory and total scrypt work. Do not trust X-Forwarded-For.
      for (const [ip, failures] of this.#failures) if (failures.expires <= now) this.#failures.delete(ip);
      if (this.#attempts.until <= now) this.#attempts = { count: 0, until: now + 60_000 };
      const ip = req.socket.remoteAddress ?? 'unknown';
      const failures = this.#failures.get(ip) ?? { count: 0, until: 0, expires: now + FAILURE_TTL_MS };
      if (++this.#attempts.count > 100 || failures.until > now || (!this.#failures.has(ip) && this.#failures.size >= MAX_FAILURE_IPS)) {
        res.setHeader('Retry-After', '60');
        error(res, 429, 'Too many login attempts. Try again later.'); req.resume(); return true;
      }
      // Reserve one shared entry before awaiting input so concurrent failures cannot reset the count.
      this.#failures.set(ip, failures);
      let body;
      try { body = await this.#body(req); } catch { error(res, 400, 'Invalid request body.'); return true; }
      if (failures.until > Date.now()) {
        res.setHeader('Retry-After', '60');
        error(res, 429, 'Too many login attempts. Try again later.'); return true;
      }
      const password = typeof body?.password === 'string' ? body.password : '';
      const username = typeof body?.username === 'string' ? body.username : '';
      const record = this.#db.ensureAuthRecord(); // Also observes a password reset from the CLI.
      const usernameMatches = Buffer.byteLength(username) === Buffer.byteLength(DEFAULT_USERNAME) && timingSafeEqual(Buffer.from(username), Buffer.from(DEFAULT_USERNAME));
      if (!usernameMatches || password.length > 1024 || !verifyPassword(password, record)) {
        failures.count++;
        if (failures.count >= 5) { failures.count = 0; failures.until = now + 60_000; }
        failures.expires = now + FAILURE_TTL_MS;
        this.#failures.set(ip, failures);
        error(res, 401, 'Incorrect username or password.'); return true;
      }
      this.#failures.delete(ip);
      const active = this.#session(req);
      if (active) this.#db.deleteSession(active.token);
      const token = randomBytes(32).toString('base64url');
      if (!this.#db.createSession(token, Date.now() + SESSION_TTL_MS, record.hash)) {
        error(res, 401, 'Credentials changed. Sign in again.'); return true;
      }
      this.#cookie(req, res, token, SESSION_TTL_MS / 1000);
      json(res, 200, { mustChangePassword: record.mustChange }); return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const active = this.#session(req);
      if (active) this.#db.deleteSession(active.token);
      this.#cookie(req, res, '', 0);
      json(res, 200, { ok: true }); return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/change-password') {
      if (!this.authenticated(req)) { error(res, 401, 'Sign in first.'); return true; }
      let body;
      try { body = await this.#body(req); } catch { error(res, 400, 'Invalid request body.'); return true; }
      if (!this.authenticated(req)) { error(res, 401, 'Sign in again.'); return true; }
      if (typeof body?.password !== 'string' || body.password.length < 12 || body.password.length > 1024 || /[\r\n\0]/.test(body.password)) {
        error(res, 400, 'Choose a password with 12–1024 characters and no line breaks.'); return true;
      }
      const record = this.#db.ensureAuthRecord();
      if (!record.mustChange && (typeof body?.currentPassword !== 'string' || body.currentPassword.length > 1024 || !verifyPassword(body.currentPassword, record))) {
        error(res, 403, 'Enter your current password.'); return true;
      }
      if (verifyPassword(body.password, record)) { error(res, 400, 'Choose a different password.'); return true; }
      const token = randomBytes(32).toString('base64url');
      if (!this.#db.writeAuthRecord(passwordRecord(body.password, false), { token, expiresAt: Date.now() + SESSION_TTL_MS }, record.hash)) {
        error(res, 409, 'Credentials changed. Sign in again.'); return true;
      }
      this.#cookie(req, res, token, SESSION_TTL_MS / 1000);
      json(res, 200, { ok: true, mustChangePassword: false }); return true;
    }
    return false;
  }

  async #body(req) {
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16 * 1024) throw new Error('body-too-large');
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid-body');
    return body;
  }
}
