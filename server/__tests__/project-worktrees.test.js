import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile as realExecFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { createTasksRouter } from '../routes/tasks.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createTaskService, TaskError } from '../tasks/task-service.js';

const roots = [];
const databases = [];
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach(db => db.close());
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const MB = 1024 * 1024;
const fill = (folder, megabytes) => { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'filler.bin'), randomBytes(megabytes * MB)); };

/** A project with two repositories: `backend` has worktrees `one` and, inside its own checkout, `inner`; `mobile-app` has `two`. */
function fixture({ execFile = realExecFile, resolveHostTools = null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codedeck-worktrees-')));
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
  const one = path.join(root, 'worktrees', 'backend-one');
  const inner = path.join(own, '.claude', 'worktrees', 'inner');
  const two = path.join(root, 'worktrees', 'mobile-two');
  git(own, 'worktree', 'add', '-b', 'feature/one', one);
  git(own, 'worktree', 'add', '--detach', inner);
  git(other, 'worktree', 'add', '-b', 'feature/two', two);
  const db = new Database(':memory:');
  databases.push(db);
  const store = createTaskStore(db);
  const project = { name: 'Demo', path: own, repositories: [{ name: 'mobile-app', path: other }] };
  const service = createTaskService({ taskStore: store, findProject: name => (name === 'Demo' ? project : null), execFile, resolveHostTools,
    startSession: async () => ({ id: 's1' }), pathExists: async target => fs.existsSync(target), isRunWorking: () => false,
    listRuns: () => [], reservedWorktreePaths: () => new Set() });
  return { root, own, other, one, inner, two, store, service, project };
}

describe('the worktrees of a project', () => {
  it('lists every linked worktree of every repository, without the repositories\' own checkouts', async () => {
    const { service, own, one, inner, two } = fixture();
    const head = git(own, 'rev-parse', 'HEAD');
    const listed = await service.listProjectWorktrees('Demo');
    expect(listed.map(entry => entry.path).sort()).toEqual([one, inner, two].sort());
    expect(listed.find(entry => entry.path === one)).toEqual({ path: one, name: 'backend-one', repository: 'backend', own: true,
      branch: 'feature/one', head, missing: false, locked: false, main: false, task: null,
      updatedAt: expect.any(String), base: 'main', commitsAhead: 0, merged: false, uncommitted: 0 });
    expect(listed.find(entry => entry.path === inner)).toMatchObject({ branch: null, repository: 'backend' });
    expect(listed.find(entry => entry.path === two)).toMatchObject({ repository: 'mobile-app', own: false });
  });

  it('names the open task a worktree belongs to, which the list of adoptable worktrees leaves out', async () => {
    const { service, one } = fixture();
    const task = await service.adoptWorktree({ project: 'Demo', worktreePath: one, title: 'Faster start' });
    expect((await service.listProjectWorktrees('Demo')).find(entry => entry.path === one).task).toEqual({ id: task.id, title: 'Faster start' });
    expect((await service.listWorktreeCandidates('Demo')).map(entry => entry.path)).not.toContain(one);
  });

  it('marks a worktree that is locked, one whose folder is gone, and one the project uses as its Main', async () => {
    const { service, own, one, inner, project } = fixture();
    git(own, 'worktree', 'lock', one);
    fs.rmSync(inner, { recursive: true });
    const listed = await service.listProjectWorktrees('Demo');
    expect(listed.find(entry => entry.path === one)).toMatchObject({ locked: true, missing: false });
    expect(listed.find(entry => entry.path === inner)).toMatchObject({ missing: true });
    project.path = one;
    expect((await service.listProjectWorktrees('Demo')).find(entry => entry.path === one).main).toBe(true);
  });

  it('lists a worktree once when two listed repositories share it', async () => {
    const { service, project, one } = fixture();
    project.repositories = [{ name: 'backend-copy', path: one }];
    const paths = (await service.listProjectWorktrees('Demo')).map(entry => entry.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('refuses an unknown project or host, and names the repository Git cannot read', async () => {
    const { service, other } = fixture();
    await expect(service.listProjectWorktrees('Nope')).rejects.toMatchObject({ status: 404 });
    await expect(service.listProjectWorktrees('')).rejects.toMatchObject({ status: 400 });
    await expect(service.listProjectWorktrees('Demo', { host: 'devbox' })).rejects.toMatchObject({ status: 404 });
    fs.rmSync(other, { recursive: true });
    await expect(service.listProjectWorktrees('Demo')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('mobile-app') });
  });
});

describe('the size of a worktree', () => {
  const near = (bytes, megabytes) => { expect(bytes).toBeGreaterThanOrEqual(megabytes * MB); expect(bytes).toBeLessThan((megabytes + 0.5) * MB); };

  it('is the disk space of its folder, ignored and untracked files included', async () => {
    const { service, one } = fixture();
    fill(path.join(one, 'node_modules'), 3);
    const size = await service.measureWorktree({ project: 'Demo', worktreePath: one });
    expect(size).toEqual({ path: one, sizeBytes: expect.any(Number), complete: true });
    near(size.sizeBytes, 3);
  });

  it('leaves out other worktrees inside it, which have a size of their own', async () => {
    const { service, own, one } = fixture();
    const nested = path.join(one, '.claude', 'worktrees', 'nested');
    const deeper = path.join(nested, '.claude', 'worktrees', 'deeper');
    git(own, 'worktree', 'add', '--detach', nested);
    git(own, 'worktree', 'add', '--detach', deeper);
    fill(one, 1); fill(nested, 2); fill(deeper, 3);
    for (const [target, megabytes] of [[one, 1], [nested, 2], [deeper, 3]]) {
      near((await service.measureWorktree({ project: 'Demo', worktreePath: target })).sizeBytes, megabytes);
    }
  });

  it('does not take a folder whose name only begins the same for one inside it', async () => {
    const { service, own, one } = fixture();
    git(own, 'worktree', 'add', '--detach', `${one}-b`);
    fill(one, 1); fill(`${one}-b`, 2);
    near((await service.measureWorktree({ project: 'Demo', worktreePath: one })).sizeBytes, 1);
  });

  it('measures only a listed worktree, and refuses one whose folder is gone', async () => {
    const calls = [];
    const { service, own, root, inner } = fixture({ execFile: (file, ...rest) => { calls.push(file); return realExecFile(file, ...rest); } });
    for (const worktreePath of [own, root, '/', `${inner}/..`]) {
      await expect(service.measureWorktree({ project: 'Demo', worktreePath })).rejects.toMatchObject({ status: 404 });
    }
    for (const worktreePath of [undefined, '', 'relative', '/a\0b', `/${'a'.repeat(1024)}`]) {
      await expect(service.measureWorktree({ project: 'Demo', worktreePath })).rejects.toMatchObject({ status: 400, errors: [{ field: 'worktreePath' }] });
    }
    fs.rmSync(inner, { recursive: true });
    await expect(service.measureWorktree({ project: 'Demo', worktreePath: inner })).rejects.toMatchObject({ status: 409 });
    expect(calls).not.toContain('du');
  });

  const withDu = answer => (file, args, options, callback) => (file === 'du' ? answer(args, callback) : realExecFile(file, args, options, callback));

  it('says so when part of the folder could not be read, as while files are being deleted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { service, one } = fixture({ execFile: withDu((args, done) => done(Object.assign(new Error('exit 1'), { code: 1 }), `2048\t${args.at(-1)}\n`, 'du: gone: No such file or directory')) });
    expect(await service.measureWorktree({ project: 'Demo', worktreePath: one })).toEqual({ path: one, sizeBytes: 2 * MB, complete: false });
  });

  it.each([
    ['gave no total', done => done(Object.assign(new Error('exit 1'), { code: 1 }), '', 'du: no')],
    ['answered something else', done => done(null, 'nonsense\n', '')],
    ['was stopped at the time limit', done => done(Object.assign(new Error('timeout'), { killed: true, code: null }), '', '')],
  ])('fails, and never reports a size, when du %s', async (_name, answer) => {
    const { service, one } = fixture({ execFile: withDu((_args, done) => answer(done)) });
    const failure = await service.measureWorktree({ project: 'Demo', worktreePath: one }).catch(error => error);
    expect(failure).toBeInstanceOf(TaskError);
    expect(failure).toMatchObject({ status: 503, message: expect.stringContaining('backend-one') });
  });

  it('runs on the host of the project, with a time limit of its own', async () => {
    const seen = [];
    const resolveHostTools = vi.fn(host => ({ host, execFile: (file, args, options, callback) => {
      if (file === 'du') { seen.push({ args, timeout: options.timeout }); callback(null, `1024\t${args.at(-1)}\n`, ''); return; }
      realExecFile(file, args, options, callback);
    } }));
    const { service, one, project, own } = fixture({ resolveHostTools });
    Object.assign(project, { path: own, host: 'devbox' });
    expect(await service.measureWorktree({ project: 'Demo', worktreePath: one })).toMatchObject({ sizeBytes: MB });
    expect(resolveHostTools).toHaveBeenCalledWith('devbox');
    expect(seen).toEqual([{ args: ['-skP', one], timeout: expect.any(Number) }]);
    expect(seen[0].timeout).toBeGreaterThanOrEqual(60_000);
  });
});

describe('GET /api/tasks/project-worktrees', () => {
  const url = '/api/tasks/project-worktrees';
  const entry = n => ({ path: `/srv/worktrees/app-${n}`, name: `app-${n}`, repository: 'app', own: true, branch: `feature/fix-${n}`, head: 'a'.repeat(40),
    missing: false, locked: false, main: false, updatedAt: '2026-05-01T10:00:00.000Z', base: 'main', commitsAhead: 0, merged: true, uncommitted: 0, task: n === 1 ? { id: 't', title: '<script>x</script>', secret: 'no' } : null, secret: 'no' });
  async function serve(overrides = {}) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const service = Object.assign(Object.fromEntries(['create', 'get', 'rename', 'openTerminal', 'addRepository'].map(name => [name, vi.fn()])), {
      listProjectWorktrees: vi.fn(async () => [entry(3), entry(1), entry(2)]),
      measureWorktree: vi.fn(async ({ worktreePath }) => ({ path: worktreePath, sizeBytes: 4096, complete: true, secret: 'no' })),
    }, overrides);
    const landing = Object.fromEntries(['status', 'commit', 'merge', 'pullRequest', 'close', 'worktrees', 'closeWorktree'].map(name => [name, vi.fn()]));
    const app = express();
    app.use(createTasksRouter({ service, taskStore: { list: () => [] }, landing, changes: { list: () => [] } }));
    return { server: await loopbackTestServer(app), service };
  }
  const problem = (response, status, target) => {
    expect(response.status).toBe(status);
    expect(response.type).toBe('application/problem+json');
    expect(response.body).toMatchObject({ status, path: target, traceId: response.headers['x-trace-id'], timestamp: expect.any(String), message: expect.any(String) });
  };

  it('pages the worktrees by path with exactly their public fields', async () => {
    const { server, service } = await serve();
    const first = await request(server).get(`${url}?project=Demo&size=2`);
    expect(first.status).toBe(200);
    expect(first.body.data.map(item => item.name)).toEqual(['app-1', 'app-2']);
    expect(first.body.page).toEqual({ currentPage: 0, size: 2, totalElements: 3, totalPages: 2, hasNextPage: true });
    const { secret, ...shown } = entry(1);
    expect(first.body.data[0]).toEqual({ ...shown, task: { id: 't', title: '<script>x</script>' } });
    expect((await request(server).get(`${url}?project=Demo&size=2&page=1`)).body.data.map(item => item.name)).toEqual(['app-3']);
    expect((await request(server).get(`${url}?project=Demo&sort=path,desc`)).body.data.map(item => item.name)).toEqual(['app-3', 'app-2', 'app-1']);
    await request(server).get(`${url}?project=Demo&host=devbox`);
    expect(service.listProjectWorktrees).toHaveBeenLastCalledWith('Demo', { host: 'devbox' });
  });

  it('answers an empty page for a project without worktrees', async () => {
    const { server } = await serve({ listProjectWorktrees: async () => [] });
    expect((await request(server).get(`${url}?project=Demo`)).body).toEqual({ data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false } });
  });

  it.each([['', 'project'], ['project=', 'project'], ['project=Demo&host=', 'host'], ['project=Demo&size=0', 'size'], ['project=Demo&size=101', 'size'],
    ['project=Demo&page=-1', 'page'], ['project=Demo&page=x', 'page'], ['project=Demo&sort=sizeBytes,desc', 'sort'], ['project=Demo&branch=x', 'branch']])('refuses the query "%s"', async (query, field) => {
    const { server, service } = await serve();
    const response = await request(server).get(`${url}?${query}`);
    problem(response, 400, url);
    expect(response.body.errors.map(error => error.field)).toEqual([field]);
    expect(service.listProjectWorktrees).not.toHaveBeenCalled();
  });

  it('accepts the size limits, and answers the service\'s refusals as problems', async () => {
    const { server, service } = await serve();
    for (const size of [1, 100]) expect((await request(server).get(`${url}?project=Demo&size=${size}`)).status).toBe(200);
    for (const status of [404, 409, 503]) {
      service.listProjectWorktrees.mockRejectedValueOnce(new TaskError('Refused', status));
      problem(await request(server).get(`${url}?project=Demo`), status, url);
    }
    service.listProjectWorktrees.mockRejectedValueOnce(new Error('internal /srv/app'));
    const hidden = await request(server).get(`${url}?project=Demo`);
    problem(hidden, 500, url);
    expect(JSON.stringify(hidden.body)).not.toContain('internal');
  });

  it('measures one worktree, also when asked twice at once', async () => {
    const { server, service } = await serve();
    const target = `${url}/size?project=Demo&host=devbox&worktreePath=${encodeURIComponent('/srv/worktrees/app 1')}`;
    const [a, b] = await Promise.all([request(server).get(target), request(server).get(target)]);
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ path: '/srv/worktrees/app 1', sizeBytes: 4096, complete: true });
    expect(b.body).toEqual(a.body);
    expect(service.measureWorktree).toHaveBeenCalledWith({ project: 'Demo', host: 'devbox', worktreePath: '/srv/worktrees/app 1' });
  });

  it.each([
    ['', ['project', 'worktreePath']], ['project=Demo', ['worktreePath']], ['worktreePath=/a', ['project']], ['project=Demo&worktreePath=', ['worktreePath']],
    ['project=Demo&worktreePath=a', ['worktreePath']], ['project=Demo&worktreePath=/a&worktreePath=/b', ['worktreePath']],
    ['project=Demo&worktreePath=/a%00', ['worktreePath']], [`project=Demo&worktreePath=/${'a'.repeat(1024)}`, ['worktreePath']],
    ['project=Demo&worktreePath=/a&host=', ['host']], ['project=Demo&worktreePath=/a&depth=1', ['depth']],
  ])('refuses the size query "%s"', async (query, fields) => {
    const { server, service } = await serve();
    const response = await request(server).get(`${url}/size?${query}`);
    problem(response, 400, `${url}/size`);
    expect(response.body.errors.map(error => error.field)).toEqual(fields);
    expect(service.measureWorktree).not.toHaveBeenCalled();
  });
});
