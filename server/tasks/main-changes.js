/**
 * Moves the uncommitted changes of a repository's Main checkout into a new task.
 *
 * The changes are recorded as one commit on Main's HEAD, made through a temporary index so that
 * Main's branch, index and files are untouched; the task's branch, cut from that same HEAD, is
 * then fast-forwarded to it. Only once the task holds the commit, and Main is still exactly as it
 * was recorded, are the changes removed from Main. Files Git ignores are neither moved nor removed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePorcelainPaths, runGit } from '../pipelines/run-worktree.js';

export const MOVED_CHANGES_MESSAGE = 'Uncommitted changes moved from Main';
const COMMIT_ID = /^[0-9a-f]{40,64}$/;

function requirePath(value, name) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new TypeError(`${name} must be an absolute path`);
}

function requireExecFile(execFile) {
  if (typeof execFile !== 'function') throw new Error('execFile is required');
}

function requireSnapshot(snapshot) {
  if (!snapshot || ![snapshot.parent, snapshot.commit, snapshot.tree].every(id => typeof id === 'string' && COMMIT_ID.test(id))) {
    throw new TypeError('snapshot must have a parent, commit and tree');
  }
}

const git = async (execFile, repoPath, args, options) => (await runGit(execFile, ['-C', repoPath, ...args], options)).stdout;

/** Every path with uncommitted changes in `repoPath`, untracked files one by one, ignored files left out; sorted. */
export async function listMainChanges({ repoPath, execFile } = {}) {
  requirePath(repoPath, 'repoPath');
  requireExecFile(execFile);
  const stdout = await git(execFile, repoPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  return [...parsePorcelainPaths(stdout, { nulTerminated: true })].sort();
}

/** The tree of `repoPath`'s working files as they are now (ignored files left out), built in a throw-away index. */
async function workingTree(repoPath, execFile) {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codedeck-index-'));
  const index = path.join(folder, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    // A runner that drops the environment (a remote host's) would have the next commands rewrite Main's own index.
    const used = (await git(execFile, repoPath, ['rev-parse', '--git-path', 'index'], { env })).trim();
    if (used !== index) throw new Error("Git did not use a temporary index, so Main's changes were not read; nothing was changed");
    await git(execFile, repoPath, ['read-tree', 'HEAD'], { env });
    await git(execFile, repoPath, ['add', '-A', '--', '.'], { env });
    return (await git(execFile, repoPath, ['write-tree'], { env })).trim();
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
}

async function headOf(repoPath, execFile) {
  return (await git(execFile, repoPath, ['rev-parse', 'HEAD'])).trim();
}

/**
 * Records Main's uncommitted changes as one commit whose parent is Main's HEAD; Main itself is
 * left as it is. Returns `{ parent, commit, tree, paths }`.
 */
export async function snapshotMainChanges({ repoPath, execFile } = {}) {
  requirePath(repoPath, 'repoPath');
  requireExecFile(execFile);
  const paths = await listMainChanges({ repoPath, execFile });
  if (paths.length === 0) throw new Error('Main has no uncommitted changes to move');
  const parent = await headOf(repoPath, execFile);
  const tree = await workingTree(repoPath, execFile);
  const commit = (await git(execFile, repoPath, ['commit-tree', tree, '-p', parent, '-m', MOVED_CHANGES_MESSAGE])).trim();
  const snapshot = { parent, commit, tree, paths };
  requireSnapshot(snapshot);
  return snapshot;
}

/**
 * The commit that holds the changes moved from Main into this task, or null when none were moved.
 * They are always the first commit on the task's base; the same subject on a later commit is work
 * of the task. Read from Git, so a run started before a restart is answered the same way.
 */
export async function findMovedCommit({ worktreePath, baseCommit, execFile } = {}) {
  requirePath(worktreePath, 'worktreePath');
  if (typeof baseCommit !== 'string' || !COMMIT_ID.test(baseCommit)) throw new TypeError('baseCommit must be a commit id');
  requireExecFile(execFile);
  const log = await git(execFile, worktreePath, ['--no-optional-locks', 'log', '--first-parent', '--format=%H%x09%P%x09%s', `${baseCommit}..HEAD`]);
  const [commit, parents, subject] = (log.trim().split('\n').at(-1) ?? '').split('\t');
  return parents === baseCommit && subject === MOVED_CHANGES_MESSAGE ? commit : null;
}

/** Fast-forwards the task's branch, which must be at the snapshot's parent with nothing uncommitted, to the snapshot. */
export async function applyMainChanges({ worktreePath, snapshot, execFile } = {}) {
  requirePath(worktreePath, 'worktreePath');
  requireSnapshot(snapshot);
  requireExecFile(execFile);
  if (await headOf(worktreePath, execFile) !== snapshot.parent) {
    throw new Error(`The task is not at ${snapshot.parent.slice(0, 7)}, the commit Main's changes were made on`);
  }
  await git(execFile, worktreePath, ['merge', '--ff-only', '--quiet', snapshot.commit]);
  if (await headOf(worktreePath, execFile) !== snapshot.commit) {
    throw new Error(`The task did not reach ${snapshot.commit.slice(0, 7)}, the commit holding Main's changes`);
  }
}

/**
 * Removes the moved changes from Main. Refuses, removing nothing, unless Main is still on the
 * snapshot's parent with exactly the files the snapshot recorded: everything removed is in the task.
 */
export async function clearMainChanges({ repoPath, snapshot, execFile } = {}) {
  requirePath(repoPath, 'repoPath');
  requireSnapshot(snapshot);
  requireExecFile(execFile);
  if (await headOf(repoPath, execFile) !== snapshot.parent || await workingTree(repoPath, execFile) !== snapshot.tree) {
    throw new Error('Main changed while its changes were being moved; nothing was removed from Main');
  }
  const untracked = parsePorcelainPaths(
    await git(execFile, repoPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']),
    { nulTerminated: true, detailed: true },
  ).untracked;
  // Tracked files back to HEAD, then the untracked ones the snapshot holds; ignored files are not touched.
  await git(execFile, repoPath, ['reset', '--quiet', '--hard', snapshot.parent]);
  if (untracked.length > 0) await git(execFile, repoPath, ['clean', '--quiet', '--force', '--', ...untracked]);
  const left = await listMainChanges({ repoPath, execFile });
  if (left.length > 0) throw new Error(`Main still has uncommitted changes after the move: ${left.slice(0, 5).join(', ')}`);
}
