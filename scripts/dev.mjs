#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ng = path.join(ROOT, 'node_modules', '@angular', 'cli', 'bin', 'ng.js');
const children = [
  spawn(process.execPath, ['--watch', path.join(ROOT, 'server.mjs'), '--bind', '127.0.0.1', '--port', '8000'], {
    cwd: ROOT, stdio: 'inherit',
    env: { ...process.env, TRUSTED_ORIGINS: process.env.TRUSTED_ORIGINS ?? 'http://localhost:4200,http://127.0.0.1:4200' },
  }),
  spawn(process.execPath, [ng, 'serve', '--port', '4200', '--proxy-config', path.join(ROOT, 'proxy.conf.json')], {
    cwd: ROOT, stdio: 'inherit',
  }),
];

let shuttingDown = false;
function stop(signal = 'SIGTERM', exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  let alive = 0;
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    alive++;
    child.once('exit', () => {
      alive--;
      if (alive <= 0) process.exit(exitCode);
    });
    child.kill(signal);
  }
  setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* Ignore already-exited children. */ }
      }
    }
    process.exit(exitCode);
  }, 3000).unref();
  if (alive === 0) process.exit(exitCode);
}

process.on('SIGINT', () => stop('SIGINT', 0));
process.on('SIGTERM', () => stop('SIGTERM', 0));
children.forEach((child, index) => {
  child.on('error', error => {
    console.error(error);
    stop('SIGTERM', 1);
  });
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    const label = index === 0 ? 'Backend' : 'Frontend';
    console.error(`${label} stopped${signal ? ` (${signal})` : code ? ` (code ${code})` : ''}.`);
    stop('SIGTERM', code || 1);
  });
});
