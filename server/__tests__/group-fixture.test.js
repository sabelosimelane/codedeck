import { expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git, groupFixture } from './helpers/group-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

it('reuses committed fixtures while keeping repository files and linked worktrees independent', () => {
  const first = groupFixture();
  writeFileSync(path.join(first.backend, 'README.md'), 'edited\n');
  git(first.backend, ['config', 'user.name', 'Changed']);
  git(first.frontend, ['branch', 'only-first']);

  execFileSync.mockClear();
  const next = groupFixture();
  const commands = execFileSync.mock.calls.filter(([file]) => file === 'git').map(([, args]) => args[2]);

  expect(readFileSync(path.join(next.backend, 'README.md'), 'utf8')).toBe('# backend\n');
  expect(git(next.backend, ['config', 'user.name'])).toBe('Repo Test');
  expect(git(next.backend, ['status', '--porcelain'])).toBe('');
  expect(git(next.frontend, ['branch', '--list', 'only-first'])).toBe('');
  expect(git(next.frontendMain, ['branch', '--show-current'])).toBe('main');
  expect(git(next.frontendMain, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
    .toBe(path.join(next.frontend, '.git'));
  for (const file of ['README.md', '.git/index', '.git/config', '.git/refs/heads/main']) {
    const inode = folder => statSync(path.join(folder, file)).ino;
    expect(inode(next.backend)).not.toBe(inode(first.backend));
    expect(inode(next.backend)).not.toBe(inode(next.otherBackend));
  }
  expect(commands).toEqual(['worktree']);
});
