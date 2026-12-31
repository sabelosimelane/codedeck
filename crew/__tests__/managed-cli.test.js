import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXAMPLE } from '../src/profiles.js';

const program = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));
let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'managed-cli-'));
  mkdirSync(path.join(dir, '.git'));
  writeFileSync(path.join(dir, 'README.md'), 'New project');
});
afterEach(() => rmSync(dir, { recursive: true }));
const run = (...args) => spawnSync(process.execPath, [program, ...args], {
  cwd: dir, env: { HOME: dir, PATH: process.env.PATH }, encoding: 'utf8',
});
const encode = value => deflateRawSync(JSON.stringify(value)).toString('base64url');

it('reports first setup only for delivery, without writing to the checkout', () => {
  const checks = (...args) => run('checks', '--worktree', dir, ...args);
  expect(JSON.parse(checks().stdout)).toEqual({ ready: true, bootstrap: true });
  expect(JSON.parse(checks('--intent', 'diagnose').stdout)).toMatchObject({ refused: 'unreadable' });
  expect(checks('--intent', 'bogus').stderr).toMatch(/deliver.*diagnose/);
  expect(readdirSync(dir).sort()).toEqual(['.git', 'README.md']);
  writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
  expect(JSON.parse(checks('--intent', 'diagnose').stdout)).toEqual({ ready: true });
});

it('accepts one validated profile without reading local settings, rejecting malformed or excessive input', () => {
  const start = data => run('run', '--profile', 'example', '--profile-data', data, '--auto-checks');
  expect(start(encode(EXAMPLE.profiles.standard)).stderr).toMatch(/needs a terminal/);
  for (const data of ['not@data', 'bad', encode({}), encode({ other: 'x'.repeat(100000) })]) {
    const result = start(data);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid .*profile/i);
    expect(result.stderr).not.toContain(data);
  }
});
