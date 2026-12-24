import { filesystemProvider } from './filesystem.mjs';

export const manifest = Object.freeze({ type: 'local', name: 'Local disk', apiVersion: 1 });
export function createProvider({ root }) {
  return filesystemProvider({ id: 'local', type: 'local', acquire: async () => ({ root, close: async () => {} }) });
}
