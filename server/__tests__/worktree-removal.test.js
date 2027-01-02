import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { createTasksRouter } from '../routes/tasks.js';
import { createTaskLanding } from '../tasks/task-landing.js';
import { createTaskService } from '../tasks/task-service.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createWorktreeRemoval } from '../tasks/worktree-removal.js';

const cleanups = [];
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); cleanups.splice(0).reverse().forEach(clean => clean()); });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
function commit(folder, file, text = file, date) {
  fs.writeFileSync(path.join(folder, file), text);
  git(folder, 'add', '-f', file);
  const env = date ? { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : process.env;
  execFileSync('git', ['-C', folder, 'commit', '-m', file], { env, stdio: 'pipe' });
}

/** `app` with the worktree `fix`, whose one commit is merged into main unless `merged` is false. */
function fixture({ merged = true, run = execFile, working = () => false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedeck-removal-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  fs.mkdirSync(app);
  git(app, 'init', '-b', 'main');
  git(app, 'config', 'user.email', 'ops@example.test');
  git(app, 'config', 'user.name', 'ops');
  commit(app, '.gitignore', '.env.local\nnode_modules\n.claude\n');
  const fix = path.join(root, 'worktrees', 'app-fix');
  git(app, 'worktree', 'add', '-b', 'feature/fix', fix);
  commit(fix, 'fix.txt');
  if (merged) git(app, 'merge', '--no-ff', '--no-edit', 'feature/fix');
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  const taskStore = createTaskStore(db);
  const project = { name: 'Demo', path: app };
  const findProject = name => (name === 'Demo' ? project : null);
  const pathExists = async target => fs.existsSync(target);
  const service = createTaskService({ taskStore, findProject, execFile: run, startSession: async () => ({ id: 's1' }), pathExists,
    isRunWorking: () => false, listRuns: () => [], reservedWorktreePaths: () => new Set() });
  const closeTerminals = vi.fn(async () => ({ closed: ['Demo-1'], notClosed: [] }));
  const landing = createTaskLanding({ taskStore, findProject, execFile: run, pathExists, hasActiveRun: () => false, onTaskFinished: vi.fn(), onWorktreeFinished: vi.fn(), closeTerminals });
  const removal = createWorktreeRemoval({ service, landing, isRunWorking: working });
  const facts = async target => (await service.listProjectWorktrees('Demo')).find(entry => entry.path === target);
  const remove = (options = {}) => removal.remove({ project: 'Demo', worktreePath: fix, ...options });
  const refused = async (codes, options) => {
    const error = await remove(options).catch(failure => failure);
    expect(error).toMatchObject({ status: 409 });
    expect(error.extra.reasons.map(reason => reason.code)).toEqual(codes);
    expect(fs.existsSync(options?.worktreePath ?? fix)).toBe(true);
    return error;
  };
  return { root, app, fix, project, service, landing, removal, taskStore, closeTerminals, facts, remove, refused };
}

describe('how a listed worktree stands', () => {
  it('is merged once every commit of it is in the branch Main is on', async () => {
    const { app, fix, facts } = fixture({ merged: false });
    expect(await facts(fix)).toMatchObject({ base: 'main', commitsAhead: 1, merged: false });
    git(app, 'merge', '--no-edit', 'feature/fix');
    expect(await facts(fix)).toMatchObject({ base: 'main', commitsAhead: 0, merged: true });
  });

  it('is not merged when it has made no commit, with a branch or without one', async () => {
    const { app, root, facts } = fixture();
    const fresh = path.join(root, 'fresh'), detached = path.join(root, 'detached');
    git(app, 'worktree', 'add', '-b', 'feature/new', fresh);
    git(app, 'worktree', 'add', '--detach', detached);
    for (const target of [fresh, detached]) expect(await facts(target)).toMatchObject({ commitsAhead: 0, merged: false });
  });

  it.each(['commit', 'cherry-pick', 'revert'])('is merged when it left its branch and its HEAD log begins with its one %s', async kind => {
    const { app, fix, facts } = fixture();
    // Some tools make a worktree without a log entry for it, so that its first own commit is the oldest entry.
    const log = git(fix, 'rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD');
    const own = fs.readFileSync(log, 'utf8').trim().split('\n').at(-1);
    expect(own).toContain('\tcommit: fix.txt');
    fs.writeFileSync(log, `${own.replace('\tcommit:', `\t${kind}:`)}\n`);
    git(fix, 'switch', '--detach');
    expect(git(app, 'worktree', 'list', '--porcelain')).toContain('detached');
    expect(await facts(fix)).toMatchObject({ branch: null, commitsAhead: 0, merged: true });
  });

  it('is not merged when it left its branch without a commit and its HEAD log does not show its making', async () => {
    const { app, root, facts } = fixture();
    const fresh = path.join(root, 'fresh');
    git(app, 'worktree', 'add', '-b', 'feature/new', fresh);
    fs.writeFileSync(git(fresh, 'rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD'), '');
    git(fresh, 'switch', '--detach');
    expect(await facts(fresh)).toMatchObject({ branch: null, commitsAhead: 0, merged: false });
  });

  it('is merged also when an old merged branch was checked out again', async () => {
    const { app, fix, facts } = fixture();
    git(app, 'worktree', 'remove', fix);
    git(app, 'worktree', 'add', fix, 'feature/fix');
    expect(await facts(fix)).toMatchObject({ merged: true });
  });

  it('was last updated when its HEAD moved, or later when a changed file was written', async () => {
    const { fix, facts } = fixture();
    const before = await facts(fix);
    expect(Math.abs(Date.now() - Date.parse(before.updatedAt))).toBeLessThan(60_000);
    expect(before.uncommitted).toBe(0);
    fs.writeFileSync(path.join(fix, 'new file.txt'), 'x');
    const later = new Date('2031-02-03T04:05:06.000Z');
    fs.utimesSync(path.join(fix, 'new file.txt'), later, later);
    fs.rmSync(path.join(fix, 'fix.txt'));
    expect(await facts(fix)).toMatchObject({ updatedAt: later.toISOString(), uncommitted: 2 });
  });

  it('says nothing it does not know: a folder that is gone or unreadable, and a Main without a branch', async () => {
    const { app, fix, facts } = fixture();
    const unknown = { updatedAt: null, base: null, commitsAhead: null, merged: null, uncommitted: null };
    git(app, 'checkout', '--detach');
    expect(await facts(fix)).toMatchObject({ base: null, commitsAhead: null, merged: null, uncommitted: 0 });
    git(app, 'checkout', 'main');
    fs.writeFileSync(path.join(fix, '.git'), 'gitdir: /nowhere');
    expect(await facts(fix)).toMatchObject(unknown);
    fs.rmSync(fix, { recursive: true });
    expect(await facts(fix)).toMatchObject({ missing: true, ...unknown });
  });
});

describe('removing a merged worktree', () => {
  it('removes the folder and keeps the branch', async () => {
    const { app, fix, remove, service } = fixture();
    fs.mkdirSync(path.join(fix, 'node_modules'));
    fs.writeFileSync(path.join(fix, 'node_modules', 'x.js'), '');
    expect(await remove()).toEqual({ path: fix, removed: true, branchKept: 'feature/fix', closedTask: null });
    expect(fs.existsSync(fix)).toBe(false);
    expect(git(app, 'branch', '--list', 'feature/fix')).toContain('feature/fix');
    expect(await service.listProjectWorktrees('Demo')).toEqual([]);
    await expect(remove()).rejects.toMatchObject({ status: 404 });
  });

  it('refuses one that is not merged, and one that has made no commit', async () => {
    const { app, root, refused } = fixture({ merged: false });
    expect((await refused(['not_merged'])).message).toContain('1 commit that is not in main');
    const fresh = path.join(root, 'fresh');
    git(app, 'worktree', 'add', '-b', 'feature/new', fresh);
    await refused(['not_merged'], { worktreePath: fresh });
  });

  it('refuses uncommitted or untracked work, also when asked to delete ignored files', async () => {
    const { fix, refused } = fixture();
    fs.writeFileSync(path.join(fix, 'note.txt'), 'x');
    await refused(['uncommitted'], { deleteIgnored: true });
  });

  it('refuses a locked worktree, one the project uses as its Main, and one that holds another', async () => {
    const { app, fix, project, refused } = fixture();
    git(app, 'worktree', 'lock', fix);
    await refused(['locked']);
    git(app, 'worktree', 'unlock', fix);
    git(app, 'worktree', 'add', '--detach', path.join(fix, '.claude', 'inner'));
    await refused(['holds_worktrees']);
    git(app, 'worktree', 'remove', path.join(fix, '.claude', 'inner'));
    project.repositories = [{ name: 'copy', path: fix }];
    expect((await refused(['main_checkout'])).message).toContain('Main');
  });

  it('refuses while a run works in it or a program is open in it', async () => {
    let working = true;
    const { fix, refused, remove } = fixture({ working: target => working && target.endsWith('app-fix') });
    await refused(['run_active']);
    working = false;
    const child = spawn('sleep', ['30'], { cwd: fix, stdio: 'ignore' });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    try {
      const error = await refused(['in_use']);
      expect(error.message).toContain(`sleep (PID ${child.pid})`);
    }
    finally { const gone = new Promise(resolve => child.once('exit', resolve)); child.kill(); await gone; }
    expect(await remove()).toMatchObject({ removed: true });
  });

  it('identifies programs in the tree and subfolders without disclosing sibling processes', async () => {
    const { fix, refused } = fixture({ run: (file, args, options, done) => args.some(arg => String(arg).includes('lsof'))
      ? done(null, `p21\0cclaude\0\nfcwd\0n${fix}\0\np22\0czsh\0\nfcwd\0n${fix}/src\0\np23\0cother\0\nfcwd\0n${fix}-copy\0\n`, '')
      : execFile(file, args, options, done) });
    const error = await refused(['in_use']);
    expect(error.message).toContain('claude (PID 21)');
    expect(error.message).toContain('zsh (PID 22)');
    expect(error.message).not.toContain('other');
  });

  it.each(['p0\0capp\0\nfcwd\0n/tmp', 'p3\0c\0\nfcwd\0n/tmp', 'p3\0capp\0\nfcwd\0nrelative'])('rejects malformed process data %s', async record => {
    const { remove } = fixture({ run: (file, args, options, done) => args.some(arg => String(arg).includes('lsof'))
      ? done(null, `p1\0cinit\0\nfcwd\0n/tmp/line\n/second\0\n${record}\0\n`, '') : execFile(file, args, options, done) });
    await expect(remove()).rejects.toMatchObject({ status: 503 });
  });

  it('uses an unknown placeholder for blank Linux process names so unrelated processes do not block removal', async () => {
    const fakeProc = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedeck-proc-')));
    cleanups.push(() => fs.rmSync(fakeProc, { recursive: true, force: true }));
    fs.mkdirSync(path.join(fakeProc, '42'));
    fs.symlinkSync('/', path.join(fakeProc, '42', 'cwd'));
    fs.writeFileSync(path.join(fakeProc, '42', 'comm'), '');
    fs.mkdirSync(path.join(fakeProc, 'self'));
    fs.symlinkSync('/', path.join(fakeProc, 'self', 'cwd'));
    const { remove } = fixture({ run: (file, args, options, done) => {
      if (args.some(arg => String(arg).includes('lsof'))) {
        const script = String(args[1]).replaceAll('/proc', fakeProc);
        return execFile(file, ['-c', script], options, done);
      }
      return execFile(file, args, options, done);
    } });
    expect(await remove()).toMatchObject({ removed: true });
  });

  it('refuses when it cannot tell whether a program is open in it', async () => {
    const { fix, remove } = fixture({ run: (file, args, options, done) => (args.some(arg => String(arg).includes('lsof'))
      ? done(null, '', '') : execFile(file, args, options, done)) });
    await expect(remove()).rejects.toMatchObject({ status: 503 });
    expect(fs.existsSync(fix)).toBe(true);
  });

  it('names ignored files that exist nowhere else, and deletes them only when told to', async () => {
    const { fix, refused, remove } = fixture();
    fs.writeFileSync(path.join(fix, '.env.local'), 'A=1');
    expect((await refused(['ignored_files'])).message).toContain('.env.local');
    expect(await remove({ deleteIgnored: true })).toMatchObject({ removed: true });
  });

  it('closes the task it belongs to, and that task\'s terminals', async () => {
    const { fix, service, remove, refused, taskStore, closeTerminals } = fixture();
    const task = await service.adoptWorktree({ project: 'Demo', worktreePath: fix, title: 'Fix it' });
    fs.writeFileSync(path.join(fix, '.env.local'), 'A=1');
    await refused(['ignored_files']);
    expect(taskStore.get(task.id).state).toBe('active');
    expect(await remove({ deleteIgnored: true })).toEqual({ path: fix, removed: true, branchKept: 'feature/fix', closedTask: { id: task.id, title: 'Fix it', finished: true } });
    expect(taskStore.get(task.id).state).toBe('closed');
    expect(closeTerminals).toHaveBeenCalledTimes(1);
  });

  it('removes only a listed linked worktree, once when asked twice at once', async () => {
    const { app, root, remove, fix } = fixture();
    for (const worktreePath of [app, root, '/']) await expect(remove({ worktreePath })).rejects.toMatchObject({ status: 404 });
    for (const worktreePath of [undefined, 'relative']) await expect(remove({ worktreePath })).rejects.toMatchObject({ status: 400 });
    const results = await Promise.allSettled([remove(), remove()]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    // It is gone, or going, when the other request looks.
    expect([404, 409]).toContain(results.find(result => result.status === 'rejected').reason.status);
    expect(fs.existsSync(fix)).toBe(false);
    expect(fs.existsSync(app)).toBe(true);
  });
});

describe('DELETE /api/tasks/project-worktrees', () => {
  async function serve() {
    const ctx = fixture();
    const app = express();
    app.use(createTasksRouter({ service: ctx.service, taskStore: ctx.taskStore, landing: ctx.landing, changes: { list: () => [] }, worktreeRemoval: ctx.removal }));
    return { ...ctx, server: await loopbackTestServer(app), url: query => `/api/tasks/project-worktrees?${new URLSearchParams(query)}` };
  }

  it('answers a refusal with its reasons, then the removal', async () => {
    const { server, url, fix } = await serve();
    fs.writeFileSync(path.join(fix, '.env.local'), 'A=1');
    const refused = await request(server).delete(url({ project: 'Demo', worktreePath: fix }));
    expect(refused.status).toBe(409);
    expect(refused.type).toBe('application/problem+json');
    expect(refused.body).toMatchObject({ traceId: refused.headers['x-trace-id'], reasons: [{ code: 'ignored_files', message: expect.stringContaining('.env.local') }] });
    const removed = await request(server).delete(url({ project: 'Demo', worktreePath: fix, deleteIgnored: 'true' }));
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ path: fix, removed: true, branchKept: 'feature/fix', closedTask: null });
  });

  it.each([
    [{}, ['project', 'worktreePath']], [{ project: 'Demo', worktreePath: 'a' }, ['worktreePath']], [{ project: 'Demo', worktreePath: '/a', host: '' }, ['host']],
    [{ project: 'Demo', worktreePath: '/a', deleteIgnored: 'yes' }, ['deleteIgnored']], [{ project: 'Demo', worktreePath: '/a', force: 'true' }, ['force']],
  ])('refuses the query %j', async (query, fields) => {
    const { server, url, fix } = await serve();
    const response = await request(server).delete(url(query));
    expect(response.status).toBe(400);
    expect(response.body.errors.map(error => error.field).sort()).toEqual([...fields].sort());
    expect(fs.existsSync(fix)).toBe(true);
  });
});
