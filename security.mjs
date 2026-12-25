import { isIP } from 'node:net';

function boolean(value, fallback, name) {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} must be true or false.`);
}
function origin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Configure an HTTP(S) origin without credentials, path, query or fragment.');
  }
  return url.origin;
}
const address = value => value?.replace(/^::ffff:/, '');

export function securityConfig(env = process.env) {
  const requireHttps = boolean(env.REQUIRE_HTTPS, false, 'REQUIRE_HTTPS');
  const publicSharing = boolean(env.PUBLIC_SHARING_ENABLED, true, 'PUBLIC_SHARING_ENABLED');
  const publicOrigin = env.PUBLIC_BASE_URL ? origin(env.PUBLIC_BASE_URL) : null;
  const trustedOrigins = new Set((env.TRUSTED_ORIGINS || '').split(',').filter(Boolean).map(value => origin(value.trim())));
  const trustedProxies = new Set((env.TRUSTED_PROXY || '').split(',').filter(Boolean).map(value => {
    const ip = address(value.trim());
    if (!isIP(ip)) throw new Error('TRUSTED_PROXY must contain explicit IP addresses, not wildcards or CIDRs.');
    return ip;
  }));
  if (publicOrigin) trustedOrigins.add(publicOrigin);
  if (requireHttps && (!publicOrigin?.startsWith('https://') || !trustedProxies.size)) {
    throw new Error('REQUIRE_HTTPS needs an HTTPS PUBLIC_BASE_URL and explicit TRUSTED_PROXY addresses.');
  }
  if (publicOrigin?.startsWith('https://') && !requireHttps) {
    throw new Error('An HTTPS PUBLIC_BASE_URL requires REQUIRE_HTTPS=true.');
  }
  return { requireHttps, publicSharing, publicOrigin, trustedOrigins, trustedProxies };
}

export function requestIsHttps(req, config) {
  return Boolean(req.socket.encrypted) || (config.trustedProxies.has(address(req.socket.remoteAddress)) && req.headers['x-forwarded-proto'] === 'https');
}

export function validMutation(req, config) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const supplied = req.headers.origin;
  if (supplied === undefined) return true; // CLI clients still need JSON/custom-header protection.
  const expected = config.publicOrigin ?? `${config.requireHttps ? 'https' : 'http'}://${req.headers.host}`;
  return supplied === expected || config.trustedOrigins.has(supplied);
}

export function securityHeaders(res, https = false) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // Angular binds inline styles; scripts remain same-origin, with no eval/inline scripts.
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self'; worker-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}
