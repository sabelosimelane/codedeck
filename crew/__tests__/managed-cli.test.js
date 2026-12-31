import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, linkedWorktree, repository } from '../test-support/repo.js';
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

describe('New task check discovery', () => {
  const check = (root, ...args) => {
    const result = run('checks', '--worktree', root, '--intent', 'deliver', ...args);
    return JSON.parse(result.stdout);
  };

  it('previews committed docs without untracked files and rechecks the actual task after creation', () => {
    const root = repository(dir, { 'AGENTS.md': 'Instructions', 'docs/todos/plan.md': '# Plan' });
    writeFileSync(path.join(root, '.env'), 'fixture only');
    const before = git(root, 'status', '--porcelain');
    expect(check(root)).toMatchObject({ refused: 'unreadable' });
    expect(check(root, '--base', 'HEAD')).toEqual({ ready: true, bootstrap: true });
    const task = linkedWorktree(root);
    expect(check(task)).toEqual({ ready: true, bootstrap: true });
    writeFileSync(path.join(task, 'server.js'), '');
    expect(check(task)).toMatchObject({ refused: 'unreadable' });
    expect(git(root, 'status', '--porcelain')).toBe(before);
    expect(JSON.parse(run('checks', '--worktree', root, '--base', 'HEAD', '--intent', 'diagnose').stdout))
      .toMatchObject({ refused: 'unreadable' });
  });

  it('uses the requested branch for workspace checks even with a different manifest in Main', () => {
    const root = repository(dir, { 'package.json': JSON.stringify({ workspaces: ['packages/*', 'apps/*'] }),
      'packages/contracts/package.json': '{}', 'apps/server/package.json': '{"scripts":{"test":"node --test"}}' });
    git(root, 'branch', 'release/one');
    writeFileSync(path.join(root, 'apps/server/package.json'), '{}');
    git(root, 'commit', '-am', 'Remove test');
    writeFileSync(path.join(root, 'package.json'), '{');
    expect(check(root, '--base', 'refs/heads/release/one')).toEqual({ ready: true });
    expect(check(root, '--base', 'HEAD').problems[0]).toMatch(/No supported test/);
    expect(check(root).problems[0]).toMatch(/JSON/);
  });

  it('keeps manifest, symlink and size checks on committed files', () => {
    const root = repository(dir, { 'package.json': ' '.repeat(262145) });
    expect(check(root, '--base', 'HEAD').problems[0]).toMatch(/size/);
    writeFileSync(path.join(root, 'package.json'), '{"workspaces":["apps/*"],"scripts":{"test":"node --test"}}');
    symlinkSync('outside', path.join(root, 'apps'));
    git(root, 'add', 'apps', 'package.json');
    git(root, 'commit', '-m', 'Link');
    expect(check(root, '--base', 'HEAD').problems[0]).toMatch(/workspaces/);
  });

  it('accepts a checkout path ending in a slash', () => {
    const root = repository(dir, { 'package.json': '{"scripts":{"test":"node --test"}}' });
    expect(check(root + '/', '--base', 'HEAD')).toEqual({ ready: true });
  });

  it('reads committed build metadata for other projects too', () => {
    const root = repository(dir, { 'Makefile': 'test:\n\tnode --test\n' });
    writeFileSync(path.join(root, 'Makefile'), '');
    expect(check(root, '--base', 'HEAD')).toEqual({ ready: true });
    expect(check(root)).toMatchObject({ refused: 'unreadable' });
  });

  it('refuses invalid or missing branches without looking at uncommitted tests', () => {
    const root = repository(dir, { 'package.json': '{"scripts":{"test":"node --test"}}' });
    for (const base of ['HEAD~1', 'refs/tags/v1', 'refs/heads/../main', 'refs/heads/missing', 'refs/heads/main:file', '-h']) {
      const failure = check(root, '--base', base);
      expect(failure.refused).toBe('unreadable');
      expect(failure.problems[0]).toMatch(/base branch/);
    }
  });
});
