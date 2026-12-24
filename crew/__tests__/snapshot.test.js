import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { commitSnapshot, snapshotTree } from '../src/snapshot.js';
import { git, linkedWorktree, repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

let folder, worktree;
beforeEach(() => {
  folder = temporaryFolder();
  const main = repository(folder.root, { 'a.txt': 'one\n', 'gone.txt': 'bye\n', '.gitignore': 'secret.env\n', 'bin.dat': Buffer.from([0, 1, 2, 3]) });
  worktree = linkedWorktree(main);
});
afterEach(() => folder.remove());

const state = () => ({
  head: git(worktree, 'rev-parse', 'HEAD'),
  branch: git(worktree, 'symbolic-ref', 'HEAD'),
  status: git(worktree, 'status', '--porcelain=v1'),
  index: readFileSync(git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'index')).toString('base64'),
});

describe('the snapshot of a run worktree', () => {
  it('holds uncommitted, staged, untracked, deleted and binary files, not ignored ones', async () => {
    writeFileSync(path.join(worktree, 'a.txt'), 'two\n');
    rmSync(path.join(worktree, 'gone.txt'));
    writeFiles(worktree, { 'docs/todo.md': 'plan\n', 'staged.txt': 's\n', 'secret.env': 'x\n' });
    writeFileSync(path.join(worktree, 'bin.dat'), Buffer.from([0, 9, 9, 0]));
    git(worktree, 'add', 'staged.txt');
    const before = state();

    const { tree, commit } = await commitSnapshot(worktree, 'crew: snapshot');

    expect(state()).toEqual(before);
    expect(git(worktree, 'ls-tree', '-r', '--name-only', tree).split('\n').sort()).toEqual(['.gitignore', 'a.txt', 'bin.dat', 'docs/todo.md', 'staged.txt']);
    expect(git(worktree, 'show', `${tree}:a.txt`)).toBe('two');
    expect(git(worktree, 'rev-list', '--parents', '-n1', commit)).toBe(`${commit} ${before.head}`);
    expect(git(worktree, 'rev-parse', `${commit}^{tree}`)).toBe(tree);
  });

  it('sees a change of the same size made at once', async () => {
    const first = await snapshotTree(worktree);
    writeFileSync(path.join(worktree, 'a.txt'), 'uno\n');
    expect(await snapshotTree(worktree)).not.toBe(first);
  });

  it('refuses a folder that is not absolute', async () => {
    await expect(snapshotTree('relative')).rejects.toThrow(/absolute/);
  });
});
