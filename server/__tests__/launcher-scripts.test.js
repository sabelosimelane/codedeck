import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let root;
let launcher;
const script = (file, body) => { writeFileSync(file, `#!/bin/bash\n${body}\n`); chmodSync(file, 0o755); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'launcher-'));
  for (const name of ['start.sh', 'server.sh']) copyFileSync(path.join(ROOT, name), path.join(root, name));
  for (const dir of ['bin', 'server', 'client', 'logs']) mkdirSync(path.join(root, dir));
});
afterEach(() => {
  if (launcher?.exitCode === null && launcher.signalCode === null) process.kill(-launcher.pid, 'SIGKILL');
  launcher = undefined;
  rmSync(root, { recursive: true, force: true });
});
const env = () => {
  const own = { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, TMPDIR: root };
  delete own.CODEDECK_CAFFEINATE;
  return own;
};

it.each([['SIGTERM', 143], ['SIGINT', 130]])('start.sh stops both servers and exits on %s', async (signal, code) => {
  // Each service writes its pid, then waits.
  script(path.join(root, 'bin/npm'), 'echo $$ > service.pid\nexec /bin/sleep 60');
  launcher = spawn('bash', ['./start.sh'], { cwd: root, env: env(), detached: true, stdio: 'ignore' });
  const files = ['server', 'client'].map(dir => path.join(root, dir, 'service.pid'));
  for (let i = 0; i < 100 && !files.every(file => existsSync(file) && readFileSync(file, 'utf8').trim()); i++) await delay(50);
  const services = files.map(file => Number(readFileSync(file, 'utf8')));

  const exited = once(launcher, 'exit');
  launcher.kill(signal);
  expect(await Promise.race([exited, delay(5000, 'still running')])).toEqual([code, null]);
  expect(services.map(alive)).toEqual([false, false]);
}, 15_000);

it('server.sh stop waits longer than the backend may take to finish its work', async () => {
  const backendMs = Number(/timeoutMs: ([\d_]+)/.exec(readFileSync(path.join(ROOT, 'server/index.js'), 'utf8'))[1].replaceAll('_', ''));
  // Counts the seconds server.sh waits instead of spending them.
  script(path.join(root, 'bin/sleep'), 'echo "$1" >> waited');
  script(path.join(root, 'bin/ps'), 'exit 0');
  launcher = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
  // A launcher that ignores the stop signal: ps always finds it.
  writeFileSync(path.join(root, 'logs/.server.pid'), `${launcher.pid}\n`);
  const killed = once(launcher, 'exit');
  const { stdout } = spawnSync('bash', ['./server.sh', 'stop'], { cwd: root, env: env(), encoding: 'utf8' });
  expect(stdout).toContain('force-killed');
  await killed;
  const waited = readFileSync(path.join(root, 'waited'), 'utf8').trim().split('\n').reduce((sum, value) => sum + Number(value), 0);
  expect(waited * 1000).toBeGreaterThan(backendMs);
});
