import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createLocalManifest } from '../pipelines/review-protocol.js';
import { createRunPlaces } from '../pipelines/run-places.js';
import { MOVED_CHANGES_MESSAGE } from '../tasks/main-changes.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createTaskService } from '../tasks/task-service.js';
import { git, groupFixture } from './helpers/group-fixture.js';
import { setTaskState } from './helpers/task-state.js';

const ID = '7a000000-0000-4000-8000-000000000001';
const databases = [];
afterEach(() => databases.splice(0).forEach(db => db.close()));

async function setup({ link = true } = {}) {
  const ctx = groupFixture();
  if (link) {
    await ctx.service.add('Demo', { path: ctx.mobile });
    await ctx.service.add('Demo', { path: ctx.frontendMain });
  }
  const db = new Database(':memory:');
  databases.push(db);
  const taskStore = createTaskStore(db);
  const ids = [ID];
  const tasks = createTaskService({ isRunWorking: () => false, taskStore, findProject: ctx.findProject, execFile, startSession: async () => ({ id: 'Demo-1' }), pathExists: async target => existsSync(target), newId: () => ids.shift() });
  const places = createRunPlaces({ taskStore, findProject: ctx.findProject, execFile });
  return { ...ctx, taskStore, tasks, places };
}

describe('where a run may work and read', { timeout: 30_000 }, () => {
  it('names every open worktree of the run\'s task to work in, and the project\'s other repositories to read', async () => {
    const { tasks, places, frontendMain } = await setup();
    const task = await tasks.create({ project: 'Demo', title: 'Replies', repositories: ['mobile-app', 'backend'] });
    const [mobile, backend] = task.worktrees;
    expect(await places({ project: 'Demo', taskId: ID, worktreePath: backend.worktreePath })).toEqual({
      current: 'backend',
      worktrees: [{ repository: 'mobile-app', path: mobile.worktreePath }, { repository: 'backend', path: backend.worktreePath }],
      readOnly: [{ repository: 'frontend', path: frontendMain }],
    });
  });

  it('reads a repository of the task at its own checkout again once its worktree there is finished', async () => {
    const { tasks, places, taskStore, mobile, frontendMain } = await setup();
    const task = await tasks.create({ project: 'Demo', title: 'Replies', repositories: ['mobile-app', 'backend'] });
    setTaskState(taskStore, ID, { state: 'closed' });
    expect(await places({ project: 'Demo', taskId: ID, worktreePath: task.worktrees[1].worktreePath })).toEqual({
      current: 'backend',
      worktrees: [{ repository: 'backend', path: task.worktrees[1].worktreePath }],
      readOnly: [{ repository: 'mobile-app', path: mobile }, { repository: 'frontend', path: frontendMain }],
    });
  });

  it('gives a run in Main the checkout it runs in, and the project\'s other repositories to read', async () => {
    const { places, backend, mobile, frontendMain } = await setup();
    expect(await places({ project: 'Demo', taskId: null, worktreePath: backend })).toEqual({
      current: 'backend', worktrees: [{ repository: 'backend', path: backend }],
      readOnly: [{ repository: 'mobile-app', path: mobile }, { repository: 'frontend', path: frontendMain }],
    });
    expect(await places({ project: 'Demo', taskId: null, worktreePath: mobile })).toEqual({
      current: 'mobile-app', worktrees: [{ repository: 'mobile-app', path: mobile }],
      readOnly: [{ repository: 'backend', path: backend }, { repository: 'frontend', path: frontendMain }],
    });
  });

  it('gives a run in a project with one repository its worktree and nothing else', async () => {
    const { places, group } = await setup({ link: false });
    const worktreePath = path.join(group, 'worktrees', 'backend-run-12345678');
    expect(await places({ project: 'Demo', taskId: null, worktreePath })).toEqual({ current: 'backend', worktrees: [{ repository: 'backend', path: worktreePath }], readOnly: [] });
  });

  it('refuses a run whose project is gone, whose worktree is not one of its task\'s, and malformed runs', async () => {
    const { tasks, places } = await setup();
    await tasks.create({ project: 'Demo', title: 'Replies' });
    await expect(places({ project: 'Nope', taskId: null, worktreePath: '/tmp/x' })).rejects.toThrow('Project Nope of this run no longer exists');
    await expect(places({ project: 'Demo', taskId: ID, worktreePath: '/tmp/elsewhere' })).rejects.toThrow('is not a worktree of its task');
    await expect(places({ project: '', taskId: null, worktreePath: '/tmp/x' })).rejects.toThrow('run.project');
    await expect(places({ project: 'Demo', taskId: null, worktreePath: 'relative' })).rejects.toThrow('run.worktreePath');
    await expect(places({ project: 'Demo', taskId: 7, worktreePath: '/tmp/x' })).rejects.toThrow('run.taskId');
    expect(() => createRunPlaces({})).toThrow('taskStore is required');
  });
});

it('resolves recorded branches, repository checkouts and base revisions for verification and Commit', async () => {
  const { tasks, places, backend, mobile } = await setup();
  const task = await tasks.create({ project: 'Demo', title: 'Proof', repositories: ['backend', 'mobile-app'] });
  const run = { project: 'Demo', taskId: ID, worktreePath: task.worktrees[0].worktreePath, worktreeBranch: task.branch, baseCommit: task.baseCommit, homePath: backend };
  const work = await places(run, { includeGit: true });
  expect(work.worktrees).toEqual(task.worktrees.map(w => ({ repository: w.repository, path: w.worktreePath, branch: w.branch, baseCommit: w.baseCommit, originalBaseCommit: w.baseCommit, repositoryPath: w.repository === 'backend' ? backend : mobile })));
  const standalone = await places({ ...run, taskId: null }, { includeGit: true });
  expect(standalone.worktrees).toEqual([work.worktrees[0]]);
  await expect(places({ ...run, taskId: '7a000000-0000-4000-8000-000000000002' }, { includeGit: true })).rejects.toThrow(/task.*no longer exists/);
});

describe('a task that took in its base branch after it started', { timeout: 30_000 }, () => {
  const write = (cwd, file) => writeFileSync(path.join(cwd, file), `${file}\n`);
  const commit = (cwd, file, message = `add ${file}`) => {
    write(cwd, file);
    git(cwd, ['add', file]);
    git(cwd, ['commit', '-q', '-m', message]);
    return git(cwd, ['rev-parse', 'HEAD']);
  };
  async function started() {
    const { tasks, places, backend } = await setup({ link: false });
    const task = await tasks.create({ project: 'Demo', title: 'Replies' });
    const run = { id: 'run-1', project: 'Demo', taskId: ID, worktreePath: task.worktreePath, worktreeBranch: task.branch, baseCommit: task.baseCommit, homePath: backend, definition: { progressFile: null, steps: [] } };
    return { backend, task, run, places, change: async () => (await createLocalManifest({ listRunPlaces: places, execFile })(run)).repositories[0] };
  }

  it('is judged on its own changes and not on the commits of that branch', async () => {
    const { backend, task, run, places, change } = await started();
    write(task.worktreePath, 'own.js');
    const before = await change();
    expect(before.inputFiles.map(file => file.path)).toEqual(['own.js']);

    const taken = commit(backend, 'upstream.js');
    git(task.worktreePath, ['merge', '-q', '--ff-only', 'main']);

    expect((await places(run, { includeGit: true })).worktrees[0]).toMatchObject({ baseCommit: taken, originalBaseCommit: task.baseCommit });
    const after = await change();
    expect(after.inputFiles).toEqual(before.inputFiles);
    expect(after).toMatchObject({ baseCommit: taken, originalBaseCommit: task.baseCommit, baseChanged: true, upstreamOnlyCommits: [taken] });
  });

  it.each([['merged', ['merge', '-q', '--no-edit', 'main']], ['rebased onto', ['rebase', '-q', 'main']]])('still knows the changes moved from Main once it %s that branch', async (_how, take) => {
    const { backend, task, change } = await started();
    commit(task.worktreePath, 'moved.js', MOVED_CHANGES_MESSAGE);
    commit(task.worktreePath, 'own.js');
    commit(backend, 'upstream.js');
    git(task.worktreePath, take);

    const { movedCommit, inputFiles } = await change();
    expect(git(task.worktreePath, ['show', '-s', '--format=%s', movedCommit])).toBe(MOVED_CHANGES_MESSAGE);
    expect(inputFiles.map(file => file.path)).toEqual(['moved.js', 'own.js']);
  });
});

it('uses the run host location and host execFile for remote workflow runs', async () => {
  const db = new Database(':memory:');
  databases.push(db);
  const taskStore = createTaskStore(db);
  const remoteExecCalls = [];
  const remoteExecFile = (cmd, args, optsOrCb, maybeCb) => {
    const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
    remoteExecCalls.push({ cmd, args });
    if (args.includes('--git-common-dir')) {
      cb(null, '/home/dev/git/demo/backend/.git\n', '');
      return;
    }
    cb(null, '', '');
  };
  const project = {
    name: 'Demo',
    path: '/Users/local/git/demo/backend',
    defaultHost: 'local',
    locations: [
      { host: 'local', path: '/Users/local/git/demo/backend', repositories: [{ name: 'frontend', path: '/Users/local/git/demo/frontend' }] },
      { host: 'devbox', path: '/home/dev/git/demo/backend', repositories: [{ name: 'frontend', path: '/home/dev/git/demo/frontend' }] },
    ],
  };
  const places = createRunPlaces({
    taskStore,
    findProject: () => project,
    execFile: () => { throw new Error('local execFile should not be called for remote run'); },
    resolveHostTools: host => ({ host, execFile: remoteExecFile }),
  });

  const resolved = await places({
    project: 'Demo',
    host: 'devbox',
    taskId: null,
    worktreePath: '/home/dev/git/demo/worktrees/bugfix/backend',
  });

  expect(remoteExecCalls.length).toBeGreaterThan(0);
  expect(resolved).toEqual({
    current: 'backend',
    worktrees: [{ repository: 'backend', path: '/home/dev/git/demo/worktrees/bugfix/backend' }],
    readOnly: [{ repository: 'frontend', path: '/home/dev/git/demo/frontend' }],
  });
});
