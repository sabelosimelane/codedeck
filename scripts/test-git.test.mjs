import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

test('both single-worker suites resolve Git once, alongside server tmux isolation', async () => {
  for (const name of ['crew', 'server']) {
    const { test: config } = (await import('../' + name + '/vitest.config.js')).default;
    assert.equal(config.maxWorkers, 1);
    const setups = [config.globalSetup].flat().map(file => resolve(name, file));
    assert.ok(setups.includes(resolve('scripts/test-git.mjs')));
    if (name === 'server') assert.ok(setups.includes(resolve('server/vitest.tmux-isolation.js')));
  }
});

test('only the macOS system launcher is replaced and invalid resolutions fail', async () => {
  const { directGit } = await import('./test-git.mjs');
  const unexpected = () => assert.fail('must not resolve Xcode Git');
  assert.equal(directGit('linux', unexpected), undefined);
  assert.equal(directGit('darwin', () => '/opt/bin/git'), undefined);
  const output = (path, version = 'git version 1') => cmd =>
    ({ '/bin/sh': '/usr/bin/git', '/usr/bin/xcrun': path, '/usr/bin/git': 'git version 1', [path]: version })[cmd];
  assert.equal(directGit('darwin', output('/Developer/bin/git')), '/Developer/bin/git');
  for (const bad of ['', 'git', '/other/tool', '/usr/bin/git', '/x/git\n/y/git']) {
    assert.throws(() => directGit('darwin', output(bad)), /Git executable/);
  }
  assert.throws(() => directGit('darwin', output('/Developer/bin/git', 'different')), /Git version/);
});

test('the suite exposes just the chosen Git and restores PATH on teardown', async () => {
  const setup = (await import('./test-git.mjs')).default;
  const before = process.env.PATH;
  const which = () => execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const original = which();
  const teardown = setup();
  if (process.platform !== 'darwin' || original !== '/usr/bin/git') {
    assert.equal(teardown, undefined);
    assert.equal(process.env.PATH, before);
    return;
  }
  const selected = which();
  try {
    const actual = execFileSync('/usr/bin/xcrun', ['--find', 'git'], { encoding: 'utf8' }).trim();
    assert.equal(realpathSync(selected), realpathSync(actual));
  } finally {
    teardown();
  }
  assert.equal(process.env.PATH, before);
  assert.equal(existsSync(selected), false);
});
