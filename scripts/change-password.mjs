#!/usr/bin/env node
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { passwordRecord } from '../auth.mjs';
import { openDatabase, databasePath } from '../database.mjs';
import { assertLocalMetadata } from '../plugins/smb/index.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const folderIndex = args.indexOf('--folder');
const folder = await realpath(folderIndex >= 0 && args[folderIndex + 1] ? args[folderIndex + 1] : path.join(root, 'saved-files'));
const dataIndex = args.indexOf('--data-dir');
const dataFolder = await realpath(dataIndex >= 0 && args[dataIndex + 1] ? args[dataIndex + 1] : process.env.DATA_DIR || folder);
if (dataFolder !== folder && dataFolder.startsWith(folder + path.sep)) throw new Error('DATA_DIR must be outside upload storage.');
await assertLocalMetadata(dataFolder);
if (dataFolder !== folder && await access(databasePath(folder)).then(() => true, () => false) &&
    !await access(databasePath(dataFolder)).then(() => true, () => false)) throw new Error('Migrate and verify legacy metadata before selecting a new DATA_DIR.');
if (!process.stdin.isTTY) throw new Error('Run this command in an interactive terminal so the password can be entered privately.');

function readSecret(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const wasRaw = input.isRaw;
    let value = '';
    process.stdout.write(prompt);
    input.setRawMode(true); input.resume();
    const done = (result, error) => {
      input.off('data', onData); input.setRawMode(wasRaw ?? false); input.pause();
      process.stdout.write('\n'); error ? reject(error) : resolve(result);
    };
    const onData = buffer => {
      for (const char of buffer.toString('utf8')) {
        if (char === '\u0003') return done('', new Error('Password change cancelled.'));
        if (char === '\r' || char === '\n') return done(value);
        if (char === '\u007f' || char === '\b') value = [...value].slice(0, -1).join('');
        else if (char >= ' ' && char !== '\u007f') value += char;
      }
    };
    input.on('data', onData);
  });
}

const password = await readSecret('New password (minimum 12 characters): ');
const confirmation = await readSecret('Confirm new password: ');
if (password.length < 12 || password.length > 1024) throw new Error('Password must be 12–1024 characters long.');
if (password !== confirmation) throw new Error('Passwords do not match.');
const db = openDatabase(dataFolder, { initialPassword: password, forbiddenSecretRoots: [folder] });
db.writeAuthRecord(passwordRecord(password, false));
const databaseFile = db.file;
db.close();
console.log(`Password updated for admin. Database: ${databaseFile}`);
