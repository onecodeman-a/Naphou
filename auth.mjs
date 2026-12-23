import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

const KEY_LENGTH = 64;
export const DEFAULT_USERNAME = 'admin';
export const DEFAULT_PASSWORD = 'naphou';
export const authFile = folder => path.join(folder, '.naphou-auth.json');

export function passwordRecord(password, mustChange = false) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LENGTH);
  return { salt: salt.toString('hex'), hash: hash.toString('hex'), mustChange };
}

export function verifyPassword(password, record) {
  try {
    const salt = Buffer.from(record.salt, 'hex');
    const expected = Buffer.from(record.hash, 'hex');
    if (salt.length !== 16 || expected.length !== KEY_LENGTH) return false;
    return timingSafeEqual(scryptSync(password, salt, KEY_LENGTH), expected);
  } catch { return false; }
}
