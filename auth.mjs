import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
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

export async function writeAuthRecord(folder, record) {
  const target = authFile(folder);
  await writeFile(target, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await chmod(target, 0o600);
}

export async function ensureAuthRecord(folder) {
  try {
    const parsed = JSON.parse(await readFile(authFile(folder), 'utf8'));
    if (typeof parsed.salt !== 'string' || typeof parsed.hash !== 'string' || typeof parsed.mustChange !== 'boolean') throw new Error('Invalid auth file.');
    return parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const record = passwordRecord(DEFAULT_PASSWORD, true);
    await writeAuthRecord(folder, record);
    return record;
  }
}
