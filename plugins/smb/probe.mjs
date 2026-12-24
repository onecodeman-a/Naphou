// Trusted, short-lived health worker. No credentials or arbitrary module names are accepted.
import { createProvider } from './index.mjs';
import { storageError } from '../../storage/errors.mjs';

process.once('message', async ({ config, write }) => {
  let result;
  try { result = { ok: true, result: await createProvider(config, { inProcessProbe: true }).testConnection({ write }) }; }
  catch (error) { const safe = storageError(error); result = { ok: false, code: safe.code, message: safe.message }; }
  if (process.connected) process.send(result, () => process.exit(0));
  else process.exit(0);
});
