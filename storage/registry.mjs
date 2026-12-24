import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as local from './local.mjs';
import * as smb from '../plugins/smb/index.mjs';
import { openStorageMetadata } from './metadata.mjs';
import { StorageError, storageError } from './errors.mjs';

export const storageContext = new AsyncLocalStorage();
export const currentStorage = () => storageContext.getStore();
export const validProviderId = id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(id);
const contains = (parent, child) => { const relative = path.relative(parent, child); return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); };

export async function storageConfiguration(env, { localRoot, dataRoot }) {
  if (!env.SMB_MOUNTS_FILE) return [];
  const configurationFile = await realpath(env.SMB_MOUNTS_FILE);
  if (contains(localRoot, configurationFile)) throw new Error('SMB_MOUNTS_FILE must be outside upload storage.');
  const text = await readFile(configurationFile, { encoding: 'utf8', signal: AbortSignal.timeout(5000) });
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('SMB configuration is too large.');
  const configurations = JSON.parse(text);
  const allowed = JSON.parse(env.ALLOWED_STORAGE_ROOTS || '[]');
  if (!Array.isArray(allowed) || allowed.some(root => typeof root !== 'string' || !path.isAbsolute(root))) throw new Error('ALLOWED_STORAGE_ROOTS must be a JSON array of absolute mount roots.');
  if (!Array.isArray(configurations) || configurations.length > 16) throw new Error('SMB_MOUNTS_FILE must contain at most 16 mounted storage configurations.');
  const ids = new Set(['local']), roots = new Set();
  return configurations.map(config => {
    if (!config || !validProviderId(config.id) || ids.has(config.id) || typeof config.label !== 'string' || !config.label.trim() || config.label.length > 80 ||
      typeof config.root !== 'string' || !path.isAbsolute(config.root) || typeof config.source !== 'string' ||
      !/^\/\/[^/@\s\\]+\/[^/\r\n\0\\]+$/.test(config.source) || (config.mountRoot !== undefined && (typeof config.mountRoot !== 'string' || !config.mountRoot.startsWith('/') || config.mountRoot.split('/').includes('..') || /[\r\n\0]/.test(config.mountRoot))) || Object.keys(config).some(key => !['id', 'label', 'root', 'source', 'mountRoot'].includes(key))) {
      throw new Error('Invalid SMB configuration. Use unique IDs, labels, allowlisted absolute roots and //server/share sources only.');
    }
    const root = path.resolve(config.root);
    if (root === path.parse(root).root || !allowed.some(value => path.resolve(value) === root) ||
      [localRoot, dataRoot, ...roots].some(other => contains(root, other) || contains(other, root))) {
      throw new Error('SMB roots must be individually allowlisted, non-overlapping and separate from local uploads and metadata.');
    }
    ids.add(config.id); roots.add(root);
    return { ...config, root, label: config.label.trim(), type: 'smb' };
  });
}

// Only trusted bundled factories are registered. No module path comes from HTTP or configuration.
export function createRegistry({ db, localRoot, mounts = [], factories = { local: local.createProvider, smb: smb.createProvider } }) {
  const metadata = openStorageMetadata(db.file, db);
  const providers = new Map();
  try {
    for (const config of [{ id: 'local', type: 'local', label: 'Local disk', root: localRoot }, ...mounts]) {
      const driver = factories[config.type]?.(config);
      if (!driver || driver.id !== config.id || driver.type !== config.type || driver.apiVersion !== 1 || ['withAccess', 'testConnection', 'list', 'stat', 'uploadStream', 'downloadStream', 'delete', 'rename', 'move'].some(method => typeof driver[method] !== 'function')) {
        throw new Error('Unsupported storage plugin contract.');
      }
      metadata.register(config, config.type === 'local' ? null : createHash('sha256').update(`${config.root}\0${config.source}\0${config.mountRoot ?? '/'}`).digest('hex'));
      providers.set(config.id, driver);
    }
  } catch (error) { metadata.close(); throw error; }
  const inFlight = new Map();
  const registry = {
    metadata,
    close: () => metadata.close(),
    defaultProvider: () => metadata.defaultProvider(),
    async withProvider(id, action, options = {}) {
      if (!validProviderId(id)) throw new StorageError('invalid-provider', 'Choose a valid storage destination.', 400);
      const driver = providers.get(id);
      if (!driver) throw new StorageError('unknown-provider', 'Storage destination is no longer configured. Select an available destination.', 404);
      if (!metadata.provider(id)?.enabled) throw new StorageError('disabled-provider', 'This storage destination is disabled. Enable it in Settings.');
      return driver.withAccess(scoped => {
        if (scoped.id !== id || scoped.type !== driver.type || typeof scoped.root !== 'string' || !path.isAbsolute(scoped.root)) {
          throw new StorageError('invalid-plugin', 'Storage plugin returned an invalid filesystem lease; no fallback was used.');
        }
        return storageContext.run(scoped, () => action(scoped));
      }, options);
    },
    async health(id, write = false) {
      try {
        const driver = providers.get(id);
        if (!driver) throw new StorageError('unknown-provider', 'Storage destination is not configured.', 404);
        let task = inFlight.get(id);
        if (task && write) { await task; task = null; }
        if (!task) {
          task = driver.testConnection({ write });
          inFlight.set(id, task);
          const cleanup = () => { if (inFlight.get(id) === task) inFlight.delete(id); };
          task.then(cleanup, cleanup);
        }
        let timer;
        try {
          return await Promise.race([task, new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new StorageError('storage-timeout', 'Storage check timed out. Check the host mount and NAS connection.')), 5000);
          })]);
        } finally { clearTimeout(timer); }
      } catch (error) { const safe = storageError(error); return { status: safe.code, message: safe.message }; }
    },
    async settings() {
      const results = await Promise.all([...providers].map(async ([id, driver]) => {
        const row = metadata.provider(id);
        const health = row.enabled ? await this.health(id) : { status: 'disabled', message: 'Disabled by administrator.' };
        return { id, type: driver.type, label: row.label, enabled: Boolean(row.enabled), capabilities: driver.capabilities, ...health };
      }));
      return { plugins: [local.manifest, smb.manifest], providers: results, defaultProvider: metadata.defaultProvider(), operationsNeedingReview: metadata.needsReview() };
    },
    async update(input) {
      const { id, label, enabled, makeDefault, action } = input;
      if (!providers.has(id)) throw new StorageError('unknown-provider', 'Storage destination is not configured.', 404);
      if (Object.keys(input).some(key => !['id', 'label', 'enabled', 'makeDefault', 'action'].includes(key))) throw new StorageError('invalid-settings', 'Only labels, enabled state and default selection may be changed here.', 400);
      if (action === 'test') return this.health(id, true);
      if (action !== 'update' || (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 80)) ||
          (enabled !== undefined && typeof enabled !== 'boolean') || (makeDefault !== undefined && typeof makeDefault !== 'boolean')) throw new StorageError('invalid-settings', 'Enter valid storage settings.', 400);
      if (makeDefault) {
        if (enabled === false || (!metadata.provider(id).enabled && enabled !== true)) throw new StorageError('disabled-provider', 'Enable the destination before making it the default.', 409);
        const health = await this.health(id, true);
        if (health.status !== 'ready') throw new StorageError(health.status, health.message);
      }
      metadata.update(id, { label: label?.trim(), enabled, makeDefault });
      return this.settings();
    },
  };
  return registry;
}
