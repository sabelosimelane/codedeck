import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

const bin = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));

let folder, app, env;
beforeEach(() => {
  folder = temporaryFolder();
  app = repository(folder.root, {
    'crew.json': JSON.stringify({ version: 1, ports: ['APP_PORT'], env: { APP_URL: 'http://127.0.0.1:${ports.APP_PORT}' }, checks: { piece: ['true'] } }),
  });
  // No services, so Docker is only asked by `prune`. This stand-in lists nothing.
  writeFiles(folder.root, { 'bin/docker': '#!/bin/sh\ncase "$*" in "compose ls"*) echo "[]";; esac\n' });
  chmodSync(path.join(folder.root, 'bin/docker'), 0o755);
  env = { ...process.env, HOME: path.join(folder.root, 'user'), PATH: `${path.join(folder.root, 'bin')}:${process.env.PATH}` };
});
afterEach(() => folder.remove());

const run = (args, cwd = app) => spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8' });

describe('codedeck-crew services', () => {
  it('up, env, status and down work on the current directory', () => {
    const up = run(['services', 'up']);
    expect(up.stderr).toBe('');
    expect(up.stdout).toMatch(/cdcrew-[0-9a-f]{8}-wt/);
    const exported = run(['services', 'env']).stdout;
    expect(exported).toMatch(/^export APP_PORT='2\d{4}'\nexport APP_URL='http:\/\/127\.0\.0\.1:2\d{4}'\n$/);
    expect(execFileSync('/bin/sh', ['-c', `${exported}printf %s "$APP_URL"`], { encoding: 'utf8' })).toMatch(/^http:/);
    const json = JSON.parse(run(['services', 'env', '--json']).stdout);
    expect(json.APP_URL).toBe(`http://127.0.0.1:${json.APP_PORT}`);
    expect(run(['services', 'status']).stdout).toMatch(/: up[\s\S]*APP_PORT/);
    expect(run(['services', 'down']).status).toBe(0);
    expect(run(['services', 'status']).stdout).toMatch(/: down/);
  });

  it('takes --worktree', () => {
    expect(run(['services', 'up', '--worktree', app], folder.root).status).toBe(0);
    expect(JSON.parse(run(['services', 'env', '--json', '--worktree', app], folder.root).stdout).APP_PORT).toBeDefined();
  });

  it('prune says what it removed', () => {
    const result = run(['prune'], folder.root);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('nothing to remove\n');
  });

  it.each([
    [['services'], /up, env, status or down/],
    [['services', 'restart'], /up, env, status or down/],
    [['services', 'up', '--force'], /unknown option "--force"/],
    [['services', 'up', '--json'], /unknown option "--json"/],
    [['services', 'env', '--worktree'], /--worktree needs a path/],
    [['prune', '--all'], /unknown option "--all"/],
  ])('refuses %j', (args, message) => {
    const result = run(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(message);
  });

  it('reports a refusal with every finding and exits 1', () => {
    writeFiles(app, { 'crew.json': '{"version":2}' });
    const result = run(['services', 'up']);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^codedeck-crew: [\s\S]*version: [\s\S]*checks: /);
  });
});
