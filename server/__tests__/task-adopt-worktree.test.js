import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile as gitExecFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { createTasksRouter } from '../routes/tasks.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createTaskService } from '../tasks/task-service.js';

const roots = [];
const databases = [];
afterEach(() => {
  databases.splice(0).forEach(db => db.close());
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function fixture({ execFile = gitExecFile, reservedWorktreePaths = () => new Set() } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedeck-adopt-')));
  roots.push(root);
  const own = path.join(root, 'backend');
  const other = path.join(root, 'mobile-app');
  for (const checkout of [own, other]) {
    fs.mkdirSync(checkout);
    git(checkout, 'init', '-b', 'main');
    git(checkout, 'config', 'user.email', 'test@example.test');
    git(checkout, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(checkout, 'README.md'), 'base');
    git(checkout, 'add', 'README.md');
    git(checkout, 'commit', '-m', 'base');
  }
  const ownTree = path.join(root, 'worktrees', 'backend-feature-one');
  const otherTree = path.join(root, 'worktrees', 'mobile-feature-two');
  fs.mkdirSync(path.dirname(ownTree));
  git(own, 'worktree', 'add', '-b', 'feature/first_spec', ownTree);
  git(other, 'worktree', 'add', '-b', 'feature/second_spec', otherTree);
  fs.writeFileSync(path.join(ownTree, 'draft.md'), 'untracked spec');
  const db = new Database(':memory:');
  databases.push(db);
  const store = createTaskStore(db);
  const runs = [];
  const service = createTaskService({ taskStore: store, findProject: name => name === 'Demo' ? { name, path: own, repositories: [{ name: 'mobile-app', path: other }] } : null,
    execFile, startSession: async () => ({ id: 's1' }), pathExists: async target => fs.existsSync(target), isRunWorking: () => false,
    listRuns: () => runs, reservedWorktreePaths });
  return { root, own, other, ownTree, otherTree, store, service, runs };
}

describe('creating a branch in an existing detached worktree', () => {
  const endpoint = '/api/tasks/worktree-branch';
  const input = worktreePath => ({ project: 'Demo', worktreePath, branch: 'feature/new-work' });

  it('handles duplicate requests once, keeping HEAD, the index, tracked edits and untracked files intact for adoption', async () => {
    const { ownTree, store, service } = fixture();
    git(ownTree, 'switch', '--detach');
    fs.writeFileSync(path.join(ownTree, 'README.md'), 'staged');
    git(ownTree, 'add', 'README.md');
    fs.writeFileSync(path.join(ownTree, 'README.md'), 'local edit');
    const original = git(ownTree, 'rev-parse', 'HEAD');
    const app = express();
    const landing = { status: vi.fn(), commit: vi.fn(), merge: vi.fn(), pullRequest: vi.fn(),
      close: vi.fn(), worktrees: vi.fn(), closeWorktree: vi.fn() };
    app.use(createTasksRouter({ service, taskStore: store, landing, changes: { list: vi.fn() } }));
    const server = await loopbackTestServer(app);
    const body = { ...input(ownTree), host: 'local' };
    const send = () => request(server).post(endpoint).send(body);
    const responses = await Promise.all([send(), send()]);
    expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
    expect(responses.find(r => r.status === 201).body).toEqual({ worktreePath: ownTree, branch: body.branch });
    expect(responses.find(r => r.status === 409).body).toMatchObject({ status: 409, traceId: expect.any(String) });
    expect(store.findOpenByWorktreePath(ownTree)).toBeFalsy();
    expect(git(ownTree, 'rev-parse', 'HEAD')).toBe(original);
    expect(git(ownTree, 'branch', '--show-current')).toBe(body.branch);
    expect(git(ownTree, 'show', ':README.md')).toBe('staged');
    expect(fs.readFileSync(path.join(ownTree, 'README.md'), 'utf8')).toBe('local edit');
    expect(fs.readFileSync(path.join(ownTree, 'draft.md'), 'utf8')).toBe('untracked spec');
    expect(await service.adoptWorktree({ project: 'Demo', worktreePath: ownTree })).toMatchObject({ branch: body.branch });
  });

  it('rejects unregistered, main, attached, wrong-host and task-owned worktrees', async () => {
    const { service, own, ownTree, root } = fixture();
    for (const target of [own, root]) await expect(service.createWorktreeBranch(input(target))).rejects.toMatchObject({ status: 404 });
    await expect(service.createWorktreeBranch({ ...input(ownTree), host: 'other' })).rejects.toMatchObject({ status: 404 });
    await expect(service.createWorktreeBranch(input(ownTree))).rejects.toMatchObject({ status: 409 });
    await service.adoptWorktree({ project: 'Demo', worktreePath: ownTree });
    git(ownTree, 'switch', '--detach');
    await expect(service.createWorktreeBranch(input(ownTree))).rejects.toMatchObject({ status: 409 });
    expect(git(ownTree, 'branch', '--show-current')).toBe('');
  });

  it('detects reservations, active runs, locks, and an unknown base before offering branch creation', async () => {
    const reserved = new Set();
    const { service, ownTree, own, runs } = fixture({ reservedWorktreePaths: () => reserved });
    git(ownTree, 'switch', '--detach');
    const refused = async (code, message) => {
      const candidate = (await service.listWorktreeCandidates('Demo')).find(c => c.path === ownTree);
      expect(candidate.reason).toMatchObject({ code, message: expect.stringMatching(message) });
      await expect(service.createWorktreeBranch(input(ownTree))).rejects.toMatchObject({ status: 409, message: candidate.reason.message });
      expect(git(ownTree, 'branch', '--show-current')).toBe('');
    };
    reserved.add(ownTree);
    await refused('in_use', /workflow/i);
    reserved.clear();
    runs.push({ worktreePath: ownTree, taskId: null, status: 'running', worktreeState: 'present' });
    await refused('in_use', /workflow/i);
    runs.pop();
    git(own, 'worktree', 'lock', ownTree);
    await refused('in_use', /locked/i);
    git(own, 'worktree', 'unlock', ownTree);
    git(own, 'switch', '--detach');
    await refused('base_unknown', /base/i);
  });

  it('refuses an unreadable detached candidate', async () => {
    const { service, ownTree } = fixture({ execFile: (file, args, options, callback) => {
      if (args.includes('status') && args[1] === ownTree) return callback(new Error('read denied'));
      return gitExecFile(file, args, options, callback);
    } });
    git(ownTree, 'switch', '--detach');
    await expect(service.createWorktreeBranch(input(ownTree))).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/cannot read/i) });
    expect(git(ownTree, 'branch', '--show-current')).toBe('');
  });

  it.each(['attached', 'reserved', 'replaced'])('rechecks a candidate that became %s while reading status', async change => {
    let changed = false;
    const reserved = new Set();
    const { service, ownTree, otherTree } = fixture({
      reservedWorktreePaths: () => new Set(reserved),
      execFile: (file, args, options, callback) => {
        if (!changed && args.includes('status') && args[1] === ownTree) {
          changed = true;
          if (change === 'attached') git(ownTree, 'switch', 'feature/first_spec');
          if (change === 'reserved') reserved.add(ownTree);
          if (change === 'replaced') {
            fs.renameSync(ownTree, ownTree + '-original');
            fs.symlinkSync(otherTree, ownTree, 'dir');
          }
        }
        return gitExecFile(file, args, options, callback);
      },
    });
    git(ownTree, 'switch', '--detach');
    git(otherTree, 'switch', '--detach');
    await expect(service.createWorktreeBranch(input(ownTree))).rejects.toMatchObject({ status: 409 });
    expect(changed).toBe(true);
    expect(git(ownTree, 'branch', '--show-current')).toBe(change === 'attached' ? 'feature/first_spec' : '');
    expect(git(otherTree, 'branch', '--show-current')).toBe('');
  });

  it('does not overwrite an existing branch and accepts boundary lengths in linked repositories', async () => {
    const { service, ownTree, otherTree } = fixture();
    git(ownTree, 'switch', '--detach');
    git(otherTree, 'switch', '--detach');
    await expect(service.createWorktreeBranch({ ...input(ownTree), branch: 'feature/first_spec' })).rejects.toMatchObject({ status: 409 });
    expect(git(ownTree, 'branch', '--show-current')).toBe('');
    for (const [target, branch] of [[ownTree, 'a'], [otherTree, 'b'.repeat(200)]]) {
      await service.createWorktreeBranch({ ...input(target), branch });
      expect(git(target, 'branch', '--show-current')).toBe(branch);
    }
  });
});

describe('adopting a Git worktree', () => {
  it('lists only unused linked worktrees with repository identity and untracked count', async () => {
    const { service, ownTree, otherTree } = fixture();
    expect(await service.listWorktreeCandidates('Demo')).toEqual([
      expect.objectContaining({ path: ownTree, repository: 'backend', own: true, branch: 'feature/first_spec', uncommittedCount: 1, selectable: true, reason: null }),
      expect.objectContaining({ path: otherTree, repository: 'mobile-app', own: false, branch: 'feature/second_spec', uncommittedCount: 0, selectable: true, reason: null }),
    ]);
  });

  it('counts each untracked file inside a directory', async () => {
    const { service, ownTree } = fixture();
    fs.mkdirSync(path.join(ownTree, 'specs'));
    fs.writeFileSync(path.join(ownTree, 'specs', 'one.md'), 'one');
    fs.writeFileSync(path.join(ownTree, 'specs', 'two.md'), 'two');
    expect((await service.listWorktreeCandidates('Demo')).find(entry => entry.path === ownTree).uncommittedCount).toBe(3);
  });

  it('records the merge base and derived title without changing untracked files', async () => {
    const { service, store, own, ownTree } = fixture();
    const before = fs.readFileSync(path.join(ownTree, 'draft.md'), 'utf8');
    const task = await service.adoptWorktree({ project: 'Demo', worktreePath: ownTree });
    expect(task).toMatchObject({ project: 'Demo', title: 'first spec', titleSource: 'input', worktreePath: ownTree,
      branch: 'feature/first_spec', baseBranch: 'main', baseCommit: git(own, 'rev-parse', 'HEAD'), folder: null });
    expect(store.findOpenByWorktreePath(ownTree)?.id).toBe(task.id);
    expect(fs.readFileSync(path.join(ownTree, 'draft.md'), 'utf8')).toBe(before);
    expect(await service.listWorktreeCandidates('Demo')).toEqual([expect.objectContaining({ repository: 'mobile-app' })]);
    await expect(service.adoptWorktree({ project: 'Demo', worktreePath: ownTree })).rejects.toMatchObject({ status: 409 });
  });

  it('refuses a path Git did not list and an in-use candidate', async () => {
    const { service, ownTree, runs } = fixture();
    await expect(service.adoptWorktree({ project: 'Demo', worktreePath: '/tmp/unknown' })).rejects.toMatchObject({ status: 404 });
    runs.push({ worktreePath: ownTree, taskId: null, status: 'running', worktreeState: 'external' });
    expect((await service.listWorktreeCandidates('Demo'))[0].reason.code).toBe('in_use');
    await expect(service.adoptWorktree({ project: 'Demo', worktreePath: ownTree })).rejects.toMatchObject({ status: 409 });
  });

  it('shows missing, detached and base-unknown reasons', async () => {
    const { service, own, ownTree, other, otherTree, root } = fixture();
    const detached = path.join(root, 'worktrees', 'backend-detached');
    git(own, 'worktree', 'add', '--detach', detached);
    fs.rmSync(ownTree, { recursive: true, force: true });
    git(other, 'checkout', '--detach');
    const candidates = await service.listWorktreeCandidates('Demo');
    expect(candidates.find(entry => entry.path === ownTree)).toMatchObject({ selectable: false, reason: { code: 'missing' }, uncommittedCount: null });
    expect(candidates.find(entry => entry.path === detached)).toMatchObject({ selectable: false, reason: { code: 'detached' } });
    expect(candidates.find(entry => entry.path === otherTree)).toMatchObject({ selectable: false, reason: { code: 'base_unknown' } });
  });

  it('marks a Git status failure unreadable', async () => {
    let unreadablePath;
    const execFile = (file, args, options, callback) => {
      if (args.includes('status') && args[1] === unreadablePath) return callback(Object.assign(new Error('cannot read'), { stderr: 'cannot read' }));
      return gitExecFile(file, args, options, callback);
    };
    const { service, ownTree } = fixture({ execFile });
    unreadablePath = ownTree;
    expect((await service.listWorktreeCandidates('Demo')).find(entry => entry.path === ownTree)).toMatchObject({
      selectable: false, reason: { code: 'unreadable' }, uncommittedCount: null,
    });
  });

  it('reports the worktree path and Git error when status cannot be read', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let unreadablePath;
      const execFile = (file, args, options, callback) => {
        if (args.includes('status') && args[1] === unreadablePath) return callback(Object.assign(new Error('status denied'), { stderr: 'status denied' }));
        return gitExecFile(file, args, options, callback);
      };
      const { service, ownTree } = fixture({ execFile });
      unreadablePath = ownTree;
      await service.listWorktreeCandidates('Demo');
      expect(warning).toHaveBeenCalledWith(expect.stringContaining(ownTree), expect.stringContaining('status denied'));
    } finally {
      warning.mockRestore();
    }
  });

  it('uses the pipeline run hold rule for an unfinished run in a present worktree', async () => {
    const { service, ownTree, runs } = fixture();
    runs.push({ worktreePath: ownTree, taskId: null, status: 'running', worktreeState: 'present' });
    expect((await service.listWorktreeCandidates('Demo')).find(entry => entry.path === ownTree)).toMatchObject({
      selectable: false, reason: { code: 'in_use' },
    });
  });

  it('marks a pending start reservation in use', async () => {
    const reserved = new Set();
    const { service, ownTree } = fixture({ reservedWorktreePaths: () => reserved });
    reserved.add(ownTree);
    expect((await service.listWorktreeCandidates('Demo'))[0].reason.code).toBe('in_use');
  });

  it('rejects a branch with no merge base and keeps the untracked file', async () => {
    const { service, ownTree } = fixture();
    git(ownTree, 'checkout', '--orphan', 'orphan');
    git(ownTree, 'rm', '-rf', '.');
    fs.writeFileSync(path.join(ownTree, 'orphan.md'), 'new root');
    git(ownTree, 'add', 'orphan.md');
    git(ownTree, 'commit', '-m', 'orphan root');
    fs.writeFileSync(path.join(ownTree, 'draft.md'), 'untracked spec');
    await expect(service.adoptWorktree({ project: 'Demo', worktreePath: ownTree })).rejects.toMatchObject({ status: 409 });
    expect(fs.readFileSync(path.join(ownTree, 'draft.md'), 'utf8')).toBe('untracked spec');
  });
});
