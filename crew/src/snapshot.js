/** A worktree's files as a Git tree, made without changing its index, branch or files (Spec §9.1). */
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitOutput } from './git.js';
import { absolute, text } from './guard.js';

/** Runs `work` with an environment that names a temporary index, a copy of the worktree's own. */
export async function withTemporaryIndex(worktree, work) {
  absolute(worktree, 'the worktree');
  const index = (await gitOutput(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
  const folder = mkdtempSync(path.join(tmpdir(), 'crew-index-'));
  try {
    const copy = path.join(folder, 'index');
    if (existsSync(index)) {
      copyFileSync(index, copy);
      // Git compares a file's time with the index's to notice a change made in the same moment.
      const { atime, mtime } = statSync(index);
      utimesSync(copy, atime, mtime);
    }
    return await work({ GIT_INDEX_FILE: copy });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Everything Git does not ignore, committed or not. */
export const snapshotTree = worktree => withTemporaryIndex(worktree, async env => {
  await gitOutput(worktree, ['add', '-A'], { env });
  return (await gitOutput(worktree, ['write-tree'], { env })).trim();
});

export async function commitTree(worktree, tree, parents, message) {
  text(tree, 'commitTree: tree');
  text(message, 'commitTree: message');
  const from = parents.flatMap(parent => ['-p', text(parent, 'commitTree: parent')]);
  return (await gitOutput(worktree, ['commit-tree', tree, ...from, '-m', message])).trim();
}

export async function commitSnapshot(worktree, message) {
  const head = (await gitOutput(worktree, ['rev-parse', 'HEAD'])).trim();
  const tree = await snapshotTree(worktree);
  return { tree, commit: await commitTree(worktree, tree, [head], message) };
}
