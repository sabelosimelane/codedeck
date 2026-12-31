import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import path from 'node:path';
import { repository, temporaryFolder } from '../test-support/repo.js';

const cli = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));

describe('portable Crew', () => {
  it('packages the real command without a local checkout or native modules on the worker', () => {
    const built = spawnSync(process.execPath, [cli, 'portable'], { encoding: 'utf8' });
    expect(built.status, built.stderr).toBe(0);
    const packed = Buffer.from(built.stdout, 'base64');
    expect(packed.toString('base64') === built.stdout).toBe(true);
    expect(built.stdout.length).toBeLessThan(1024 * 1024);
    const source = brotliDecompressSync(packed).toString('utf8');
    expect(source.includes(path.dirname(cli))).toBe(false);
    expect(source.includes('CREW_SOCKET')).toBe(true);
    const home = temporaryFolder();
    try {
      const cwd = path.join(home.root, 'docs only');
      mkdirSync(path.join(cwd, '.git'), { recursive: true });
      writeFileSync(path.join(cwd, 'README.md'), 'Plan');
      const run = (...args) => {
        const result = spawnSync(process.execPath, ['--input-type=module', '-e',
          "import fs from 'node:fs'; await import('data:text/javascript;base64,' + fs.readFileSync(0).toString('base64'))",
          '--', 'codedeck-crew.mjs', ...args], {
          encoding: 'utf8', input: source, cwd, env: { HOME: home.root, PATH: '/usr/bin:/bin' }, timeout: 7000,
        });
        expect(result.status, result.stderr.slice(-500)).toBe(0);
        return result.stdout;
      };
      const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      expect(run('--version')).toBe(`codedeck-crew ${version}\n`);
      expect(JSON.parse(run('checks', '--worktree', cwd, '--intent', 'deliver'))).toEqual({ ready: true, bootstrap: true });
      expect(JSON.parse(run('settings')).enabled).toBe(true);
      writeFileSync(path.join(cwd, 'package.json'), '{"scripts":{"test":"node --test"}}');
      expect(JSON.parse(run('checks', '--worktree', cwd, '--intent', 'diagnose'))).toEqual({ ready: true });
      expect(readdirSync(home.root)).toEqual(['docs only']);
      const project = repository(home.root, {
        'package.json': JSON.stringify({ workspaces: ['packages/*', 'apps/*'],
          scripts: { 'check:imports': 'depcruise', 'check:repo': 'node scripts/check.js', test: 'vitest run --maxWorkers=1' } }),
        'packages/contracts/package.json': '{}', 'apps/server/package.json': '{"scripts":{"start":"node index.js"}}',
      }, 'workspace');
      expect(JSON.parse(run('checks', '--worktree', project))).toEqual({ ready: true });
      writeFileSync(path.join(project, 'package.json'), '{');
      expect(JSON.parse(run('checks', '--worktree', project, '--base', 'HEAD'))).toEqual({ ready: true });
    } finally { home.remove(); }
  }, 15000);

  it('rejects options to the packaging command', () => {
    const result = spawnSync(process.execPath, [cli, 'portable', 'file'], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/portable takes no options/);
    expect(result.stdout).toBe('');
  });
});

describe('standalone SQLite board', () => {
  it('guards filenames, options, statements and transaction callbacks', async () => {
    const { default: Database } = await import('../src/portable-database.js');
    for (const file of [null, '', 'x\0y']) expect(() => new Database(file)).toThrow(/file/);
    for (const options of [null, [], { unknown: true }, { readonly: 0 }, { fileMustExist: null }]) {
      expect(() => new Database(':memory:', options)).toThrow(/option/);
    }
    const db = new Database(':memory:');
    try {
      for (const name of ['exec', 'prepare', 'pragma']) expect(() => db[name]('')).toThrow(/SQL/);
      expect(() => db.transaction(null)).toThrow(/function/);
      expect(db.transaction(async () => 42)).toThrow(/synchronous/);
      expect(() => db.prepare('SELECT 1').pluck(null)).toThrow(/boolean/);
    } finally { db.close(); }
  });

  it('keeps parent updates when a nested transaction fails and enforces read-only access', async () => {
    const { default: Database } = await import('../src/portable-database.js');
    const home = temporaryFolder();
    try {
      const file = path.join(home.root, 'db');
      for (const options of [{ fileMustExist: true }, { readonly: true }]) {
        expect(() => new Database(file, options)).toThrow(/exist/);
      }
      const db = new Database(file);
      try {
        expect(db.pragma('busy_timeout')[0].timeout).toBe(5000);
        db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
        const insert = db.prepare('INSERT INTO items VALUES(?,?)');
        const list = db.prepare('SELECT label,id FROM items ORDER BY id').pluck();
        expect(list.get()).toBeUndefined();
        expect(db.transaction(n => {
          insert.run(1, 'one');
          expect(db.transaction(() => { insert.run(2, 'two'); throw Error('abort nested'); }).immediate).toThrow(/abort nested/);
          db.transaction(() => insert.run(3, 'three'))();
          return n;
        }).immediate(45)).toBe(45);
        expect(db.transaction(() => { db.transaction(() => insert.run(4, 'four'))(); throw Error('abort'); })).toThrow(/abort/);
        expect(list.all()).toEqual(['one', 'three']);
        expect(list.pluck(false).get()).toEqual({ label: 'one', id: 1 });
      } finally { db.close(); }
      const reader = new Database(file, { readonly: true, fileMustExist: true });
      try { expect(() => reader.exec('DELETE FROM items')).toThrow(/readonly/); } finally { reader.close(); }
    } finally { home.remove(); }
  });
});

it('only reuses the verified bundle and the exact loader argument list for a detached cleanup', async () => {
  const { cleanupLaunch } = await import('../src/portable-cleanup.js');
  const launch = ['--input-type=commonjs', '-e', 'loader', '--'];
  const input = Buffer.from('example').toString('base64');
  expect(cleanupLaunch(launch, input)).toEqual({ args: launch, input });
  for (const args of [null, [...launch, 'other'], ['other', ...launch.slice(1)], [launch[0], 'bad', ...launch.slice(2)],
    [...launch.slice(0, 2), '', '--'], [...launch.slice(0, 3), 'bad']]) {
    expect(() => cleanupLaunch(args, input)).toThrow(/loader/);
  }
  for (const bad of [null, '', 'invalid', input + ' ', 'A'.repeat(1024 * 1024 + 4)]) {
    expect(() => cleanupLaunch(launch, bad)).toThrow(/bundle/);
  }
});
