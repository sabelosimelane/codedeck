import { describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyMainChanges, clearMainChanges, findMovedCommit, listMainChanges, snapshotMainChanges } from '../tasks/main-changes.js';
import { createHostExecFile } from '../host-exec.js';

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const describeLive = hasGit() ? describe : describe.skip;

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(root, file, text) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

/** A repository on `develop` with a tracked README, a tracked file to delete, an ignore rule, and a task worktree cut from HEAD. */
function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'cd-main-changes-'));
  const main = path.join(base, 'repo');
  const task = path.join(base, 'task');
  mkdirSync(main);
  git(main, ['init', '-b', 'develop']);
  git(main, ['config', 'user.email', 'pipeline@test.local']);
  git(main, ['config', 'user.name', 'Pipeline Test']);
  write(main, 'README.md', '# app\n');
  write(main, 'old.md', 'remove me\n');
  write(main, '.gitignore', '.env.local\n');
  git(main, ['add', '.']);
  git(main, ['commit', '-m', 'init']);
  git(main, ['worktree', 'add', '-b', 'task/rota-export', task]);
  return { base, main, task, head: git(main, ['rev-parse', 'HEAD']) };
}

/** Untracked spec and todo, a modified README, a deleted file, a staged new file, and an ignored local file. */
function makeChanges(main) {
  write(main, 'docs/specifications/rota-export-spec.md', '# spec\n');
  write(main, 'docs/todos/rota-export.md', '# todo\n');
  write(main, 'README.md', '# app\nmore\n');
  rmSync(path.join(main, 'old.md'));
  write(main, 'src/staged.js', 'export {};\n');
  git(main, ['add', 'src/staged.js']);
  write(main, '.env.local', 'LOCAL=1\n');
}

describeLive('moving Main\'s uncommitted changes into a task', () => {
  it('lists every uncommitted path and leaves ignored files out', async () => {
    const repos = setup();
    try {
      makeChanges(repos.main);
      await expect(listMainChanges({ repoPath: repos.main, execFile })).resolves.toEqual([
        'README.md', 'docs/specifications/rota-export-spec.md', 'docs/todos/rota-export.md', 'old.md', 'src/staged.js',
      ]);
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('records the changes as one commit on Main\'s HEAD without touching Main', async () => {
    const repos = setup();
    try {
      makeChanges(repos.main);
      const before = git(repos.main, ['status', '--porcelain']);
      const snapshot = await snapshotMainChanges({ repoPath: repos.main, execFile });
      expect(snapshot.parent).toBe(repos.head);
      expect(git(repos.main, ['rev-parse', `${snapshot.commit}^`])).toBe(repos.head);
      expect(git(repos.main, ['diff', '--name-status', repos.head, snapshot.commit]).split('\n')).toEqual([
        'M\tREADME.md', 'A\tdocs/specifications/rota-export-spec.md', 'A\tdocs/todos/rota-export.md', 'D\told.md', 'A\tsrc/staged.js',
      ]);
      expect(git(repos.main, ['log', '-1', '--format=%s', snapshot.commit])).toBe('Uncommitted changes moved from Main');
      // Main's branch, index and files are as they were.
      expect(git(repos.main, ['rev-parse', 'HEAD'])).toBe(repos.head);
      expect(git(repos.main, ['status', '--porcelain'])).toBe(before);
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('finds the commit that holds the moved changes, also under later commits of the task', async () => {
    const repos = setup();
    try {
      await expect(findMovedCommit({ worktreePath: repos.task, baseCommit: repos.head, execFile })).resolves.toBeNull();
      makeChanges(repos.main);
      const snapshot = await snapshotMainChanges({ repoPath: repos.main, execFile });
      await applyMainChanges({ worktreePath: repos.task, snapshot, execFile });
      await expect(findMovedCommit({ worktreePath: repos.task, baseCommit: repos.head, execFile })).resolves.toBe(snapshot.commit);
      write(repos.task, 'src/feature.js', 'export {};\n');
      git(repos.task, ['add', '.']);
      git(repos.task, ['commit', '-m', 'feature']);
      await expect(findMovedCommit({ worktreePath: repos.task, baseCommit: repos.head, execFile })).resolves.toBe(snapshot.commit);
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('does not take the task\'s own commits for moved changes', async () => {
    const repos = setup();
    try {
      write(repos.task, 'src/feature.js', 'export {};\n');
      git(repos.task, ['add', '.']);
      git(repos.task, ['commit', '-m', 'feature']);
      await expect(findMovedCommit({ worktreePath: repos.task, baseCommit: repos.head, execFile })).resolves.toBeNull();
      // The same subject on a later commit is work of the task: only a commit made directly on the base was moved.
      git(repos.task, ['commit', '--allow-empty', '-m', 'Uncommitted changes moved from Main']);
      await expect(findMovedCommit({ worktreePath: repos.task, baseCommit: repos.head, execFile })).resolves.toBeNull();
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('refuses to look for moved changes without a worktree, a base commit or Git', async () => {
    const baseCommit = 'b'.repeat(40);
    await expect(findMovedCommit({ worktreePath: 'task', baseCommit, execFile })).rejects.toThrow('worktreePath must be an absolute path');
    await expect(findMovedCommit({ worktreePath: '/task', baseCommit: 'main', execFile })).rejects.toThrow('baseCommit must be a commit id');
    await expect(findMovedCommit({ worktreePath: '/task', baseCommit })).rejects.toThrow('execFile is required');
  });

  it('brings the task to that commit, then leaves Main clean with its ignored files kept', async () => {
    const repos = setup();
    try {
      makeChanges(repos.main);
      const snapshot = await snapshotMainChanges({ repoPath: repos.main, execFile });
      await applyMainChanges({ worktreePath: repos.task, snapshot, execFile });
      expect(git(repos.task, ['rev-parse', 'HEAD'])).toBe(snapshot.commit);
      expect(readFileSync(path.join(repos.task, 'docs/todos/rota-export.md'), 'utf8')).toBe('# todo\n');
      expect(git(repos.task, ['status', '--porcelain'])).toBe('');

      await clearMainChanges({ repoPath: repos.main, snapshot, execFile });
      expect(git(repos.main, ['status', '--porcelain'])).toBe('');
      expect(git(repos.main, ['rev-parse', 'HEAD'])).toBe(repos.head);
      expect(existsSync(path.join(repos.main, 'docs/todos/rota-export.md'))).toBe(false);
      expect(readFileSync(path.join(repos.main, 'README.md'), 'utf8')).toBe('# app\n');
      expect(readFileSync(path.join(repos.main, '.env.local'), 'utf8')).toBe('LOCAL=1\n');
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('leaves Main\'s index and files byte for byte as they were through the host\'s local Git runner', async () => {
    const repos = setup();
    try {
      makeChanges(repos.main);
      const status = () => execFileSync('git', ['-C', repos.main, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
      const before = status();
      await snapshotMainChanges({ repoPath: repos.main, execFile: createHostExecFile(null, { localExecFile: execFile }) });
      expect(status()).toBe(before);
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('changes nothing in Main when Git is run without the temporary index', async () => {
    const repos = setup();
    try {
      makeChanges(repos.main);
      const status = () => execFileSync('git', ['-C', repos.main, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
      const before = status();
      // A runner that drops the environment, as a remote host's does.
      const dropsEnv = (command, args, options, callback) => { const { env: _dropped, ...rest } = options; return execFile(command, args, rest, callback); };
      await expect(snapshotMainChanges({ repoPath: repos.main, execFile: dropsEnv }))
        .rejects.toThrow('Git did not use a temporary index, so Main\'s changes were not read; nothing was changed');
      expect(status()).toBe(before);
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('refuses to bring a task that is not at Main\'s commit', async () => {
    const repos = setup();
    try {
      makeChanges(repos.main);
      const snapshot = await snapshotMainChanges({ repoPath: repos.main, execFile });
      write(repos.task, 'other.md', 'x\n');
      git(repos.task, ['add', 'other.md']);
      git(repos.task, ['-c', 'user.email=pipeline@test.local', '-c', 'user.name=Pipeline Test', 'commit', '-m', 'other']);
      await expect(applyMainChanges({ worktreePath: repos.task, snapshot, execFile }))
        .rejects.toThrow(`The task is not at ${repos.head.slice(0, 7)}, the commit Main's changes were made on`);
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('removes nothing from Main when its files changed after the snapshot', async () => {
    const repos = setup();
    try {
      makeChanges(repos.main);
      const snapshot = await snapshotMainChanges({ repoPath: repos.main, execFile });
      write(repos.main, 'docs/todos/rota-export.md', '# todo\nedited since\n');
      await expect(clearMainChanges({ repoPath: repos.main, snapshot, execFile }))
        .rejects.toThrow('Main changed while its changes were being moved; nothing was removed from Main');
      expect(readFileSync(path.join(repos.main, 'docs/todos/rota-export.md'), 'utf8')).toBe('# todo\nedited since\n');
      expect(readFileSync(path.join(repos.main, 'README.md'), 'utf8')).toBe('# app\nmore\n');
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('refuses a snapshot of a Main with nothing uncommitted', async () => {
    const repos = setup();
    try {
      await expect(snapshotMainChanges({ repoPath: repos.main, execFile })).rejects.toThrow('Main has no uncommitted changes to move');
    } finally {
      rmSync(repos.base, { recursive: true, force: true });
    }
  });

  it('rejects missing arguments', async () => {
    await expect(listMainChanges({ repoPath: 'relative', execFile })).rejects.toThrow('repoPath must be an absolute path');
    await expect(snapshotMainChanges({ repoPath: '/repo' })).rejects.toThrow('execFile is required');
    await expect(applyMainChanges({ worktreePath: '/task', snapshot: { parent: 'x' }, execFile })).rejects.toThrow('snapshot must have a parent, commit and tree');
    await expect(clearMainChanges({ repoPath: '/repo', snapshot: null, execFile })).rejects.toThrow('snapshot must have a parent, commit and tree');
  });
});
