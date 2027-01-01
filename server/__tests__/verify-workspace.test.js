import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), 'verify-workspace-'));
  t.onTestFinished(() => fs.rm(base, { recursive: true, force: true }));
  const root = await fs.realpath(base);
  const repositories = [];
  for (const repository of ['app', 'library']) {
    const worktreePath = join(root, repository);
    await fs.mkdir(worktreePath);
    const git = (...args) => execFileSync('git', ['-C', worktreePath, ...args], { stdio: 'pipe' });
    git('init', '-q');
    await fs.writeFile(join(worktreePath, '.gitignore'), 'node_modules/\n.verify/\nignored.txt\n');
    await fs.writeFile(join(worktreePath, 'existing.test.js'), 'before');
    await fs.writeFile(join(worktreePath, 'removed.js'), 'before');
    await fs.writeFile(join(worktreePath, 'ignored.txt'), 'ignored');
    await fs.mkdir(join(worktreePath, 'node_modules/local-fixture'), { recursive: true });
    await fs.writeFile(join(worktreePath, 'node_modules/local-fixture/index.js'), 'module.exports = 10;');
    git('add', '.');
    await fs.writeFile(join(worktreePath, 'existing.test.js'), 'dirty');
    await fs.chmod(join(worktreePath, 'existing.test.js'), 0o751);
    await fs.unlink(join(worktreePath, 'removed.js'));
    await fs.writeFile(join(worktreePath, 'untracked.js'), 'new');
    await fs.symlink('untracked.js', join(worktreePath, 'alias.js'));
    repositories.push({ repository, worktreePath });
  }
  const api = await import('../pipelines/verify-workspace.js').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('/pipelines/verify-workspace.js')) throw error;
    return {};
  });
  const options = { worktreePath: repositories[0].worktreePath, notesDir: '.verify', stepIndex: 2, attempt: 1, repositories, execFile };
  return { api, options, repositories };
}

test('isolates dirty bytes, deletions, permission bits and links in two repositories', async t => {
  const { api, options } = await fixture(t);
  assert.equal(typeof api.openVerifyWorkspace, 'function');
  const { root, places } = await api.openVerifyWorkspace(options);
  assert.equal(root, join(options.worktreePath, '.verify/workspace-2-1'));
  assert.deepEqual(await fs.readdir(root), ['app', 'library']);
  for (const place of places) {
    const checkout = place.worktreePath;
    assert.equal(await fs.readFile(join(place.path, 'existing.test.js'), 'utf8'), 'dirty');
    assert.equal((await fs.stat(join(place.path, 'existing.test.js'))).mode & 0o777, 0o751);
    assert.equal(await fs.readFile(join(place.path, 'untracked.js'), 'utf8'), 'new');
    assert.equal(await fs.readlink(join(place.path, 'alias.js')), 'untracked.js');
    const dependencies = await fs.lstat(join(place.path, 'node_modules'));
    assert.ok(dependencies.isDirectory(), 'dependencies are a copy, not a link into the checkout');
    assert.equal(await fs.readFile(join(place.path, 'node_modules/local-fixture/index.js'), 'utf8'), 'module.exports = 10;');
    for (const name of ['.git', 'removed.js', 'ignored.txt']) await assert.rejects(fs.lstat(join(place.path, name)), { code: 'ENOENT' });
    await fs.writeFile(join(place.path, 'existing.test.js'), 'workspace edit');
    assert.equal(await fs.readFile(join(checkout, 'existing.test.js'), 'utf8'), 'dirty');
  }
  assert.deepEqual(await api.openVerifyWorkspace(options), { root, places });
  assert.equal(await fs.readFile(join(places[0].path, 'existing.test.js'), 'utf8'), 'workspace edit');
  const otherStep = await api.openVerifyWorkspace({ ...options, stepIndex: 3 });
  const next = await api.openVerifyWorkspace({ ...options, attempt: 2 });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
  assert.equal(await fs.readFile(join(next.places[0].path, 'existing.test.js'), 'utf8'), 'dirty');
  assert.ok((await fs.stat(otherStep.root)).isDirectory());
  await api.discardVerifyWorkspace({ root: next.root });
  await assert.rejects(fs.lstat(next.root), { code: 'ENOENT' });
});

test('reports additions, deletions, link retypes and mode changes while ignoring only Git-ignored files', async t => {
  const { api, options } = await fixture(t);
  assert.equal(typeof api.readWorkspaceChanges, 'function');
  const { places } = await api.openVerifyWorkspace(options);
  const dir = places[0].path;
  await fs.chmod(join(dir, 'existing.test.js'), 0o644);
  await fs.unlink(join(dir, 'untracked.js'));
  await fs.unlink(join(dir, 'alias.js'));
  await fs.writeFile(join(dir, 'alias.js'), 'a file');
  await fs.writeFile(join(dir, 'new.test.js'), 'corrected test');
  await fs.writeFile(join(dir, 'ignored.txt'), 'ignored');
  await fs.mkdir(join(dir, 'node_modules', '.vite', 'vitest'), { recursive: true });
  await fs.writeFile(join(dir, 'node_modules', '.vite', 'vitest', 'results.json'), 'ignored');
  const changes = await api.readWorkspaceChanges({ places, execFile });
  assert.deepEqual(changes.map(change => [change.repository, change.path, change.kind]), [
    ['app', 'alias.js', 'retyped'],
    ['app', 'existing.test.js', 'retyped'],
    ['app', 'new.test.js', 'added'],
    ['app', 'untracked.js', 'deleted'],
  ]);
  const modeChange = changes[1];
  assert.equal(modeChange.before.toString(), 'dirty');
  assert.equal(modeChange.beforeDigest, createHash('sha256').update('dirty').digest('hex'));
  assert.equal(modeChange.afterDigest, modeChange.beforeDigest);
  assert.equal(modeChange.beforeMode, 0o751);
  assert.equal(modeChange.afterMode, 0o644);
  assert.equal(changes[2].beforeDigest, null);
  assert.equal(changes[3].afterDigest, null);
});

test('checks all participating repositories before promoting and preserves a concurrent checkout edit', async t => {
  const { api, options } = await fixture(t);
  assert.equal(typeof api.promoteWorkspaceChanges, 'function');
  const { places } = await api.openVerifyWorkspace(options);
  for (const place of places) await fs.writeFile(join(place.path, 'existing.test.js'), 'corrected');
  const changes = await api.readWorkspaceChanges({ places, execFile });
  const app = join(places[0].worktreePath, 'existing.test.js');
  const library = join(places[1].worktreePath, 'existing.test.js');
  await fs.writeFile(library, 'another writer');
  await assert.rejects(api.promoteWorkspaceChanges({ places, changes }), /library.*existing\.test\.js/);
  assert.equal(await fs.readFile(app, 'utf8'), 'dirty');
  assert.equal(await fs.readFile(library, 'utf8'), 'another writer');
  await fs.writeFile(library, 'dirty');
  await api.promoteWorkspaceChanges({ places, changes });
  assert.equal(await fs.readFile(app, 'utf8'), 'corrected');
  assert.equal(await fs.readFile(library, 'utf8'), 'corrected');
  assert.equal((await fs.stat(app)).mode & 0o777, 0o751);
});

for (const interveningWrite of [false, true]) {
  test(`rolls back a failed second promotion with intervening write=${interveningWrite}`, async t => {
    const { api, options } = await fixture(t);
    assert.equal(typeof api.promoteWorkspaceChanges, 'function');
    const { places } = await api.openVerifyWorkspace(options);
    const [app, library] = places.map(place => join(place.worktreePath, 'existing.test.js'));
    for (const place of places) await fs.writeFile(join(place.path, 'existing.test.js'), 'corrected');
    const changes = await api.readWorkspaceChanges({ places, execFile });
    const rename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === library) {
        if (interveningWrite) await fs.writeFile(app, 'concurrent change');
        throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
      }
      return rename(from, to);
    });
    await assert.rejects(api.promoteWorkspaceChanges({ places, changes }), /library.*existing\.test\.js/);
    assert.equal(await fs.readFile(app, 'utf8'), interveningWrite ? 'concurrent change' : 'dirty');
    assert.equal(await fs.readFile(library, 'utf8'), 'dirty');
    for (const target of [app, library]) {
      assert.equal((await fs.readdir(dirname(target))).some(name => name.startsWith('.verify-promote-')), false);
    }
  });
}

const sharedLauncher = '/home/example/git/dev-scripts/server.sh';

async function launcherLink(root, name = 'server.sh', link = sharedLauncher, tracked = true) {
  const path = join(root, name);
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.symlink(link, path);
  if (tracked) execFileSync('git', ['-C', root, 'add', '--', name], { stdio: 'pipe' });
  return path;
}

test('omits a tracked shared server launcher without following it or reporting a deletion', async t => {
  const { api, options, repositories } = await fixture(t);
  const launcher = await launcherLink(options.worktreePath);
  await launcherLink(repositories[1].worktreePath, 'server.sh', 'untracked.js');
  const stats = vi.spyOn(fs, 'lstat');
  const physical = vi.spyOn(fs, 'realpath');
  const { places } = await api.openVerifyWorkspace(options);
  await assert.rejects(fs.lstat(join(places[0].path, 'server.sh')), { code: 'ENOENT' });
  assert.equal(await fs.readlink(join(places[1].path, 'server.sh')), 'untracked.js');
  assert.deepEqual(await api.readWorkspaceChanges({ places, execFile }), []);
  assert.equal(await fs.readlink(launcher), sharedLauncher);
  assert.ok(!physical.mock.calls.some(([path]) => path === launcher || path === sharedLauncher));
  assert.ok(!stats.mock.calls.some(([path]) => path === sharedLauncher || path.startsWith(launcher + '/')));
});

for (const [kind, create] of [
  ['file', path => fs.writeFile(path, 'replacement')],
  ['link', path => fs.symlink(sharedLauncher, path)],
  ['directory', path => fs.mkdir(path)],
]) {
  test(`refuses recreating an omitted launcher as a ${kind} in Verify`, async t => {
    const { api, options } = await fixture(t);
    const launcher = await launcherLink(options.worktreePath);
    const { places } = await api.openVerifyWorkspace(options);
    await create(join(places[0].path, 'server.sh'));
    await assert.rejects(api.readWorkspaceChanges({ places, execFile }), /server\.sh/);
    assert.equal(await fs.readlink(launcher), sharedLauncher);
  });
}

const outsideLinks = [
  ['relative launcher', 'server.sh', '../dev-scripts/server.sh'],
  ['unnormalized launcher', 'server.sh', '/home/example/../dev-scripts/server.sh'],
  ['nested launcher', 'app/server.sh', sharedLauncher],
  ['renamed script', 'test-runner.sh', '/home/example/git/dev-scripts/test-runner.sh'],
];

for (const [kind, name, target] of outsideLinks) {
  test(`omits a tracked ${kind} link that leads outside without reporting or allowing a change to it`, async t => {
    const { api, options } = await fixture(t);
    const link = await launcherLink(options.worktreePath, name, target);
    const { places } = await api.openVerifyWorkspace(options);
    const copy = join(places[0].path, name);
    await assert.rejects(fs.lstat(copy), { code: 'ENOENT' });
    assert.deepEqual(await api.readWorkspaceChanges({ places, execFile }), []);
    await fs.mkdir(dirname(copy), { recursive: true });
    await fs.writeFile(copy, 'replacement');
    await assert.rejects(api.readWorkspaceChanges({ places, execFile }), error => error.message.includes(`app:${name} must be absent`));
    assert.equal(await fs.readlink(link), target);
  });
}

test('omits a tracked link that reaches outside through another link', async t => {
  const { api, options } = await fixture(t);
  const outside = join(dirname(options.worktreePath), 'shared.sh');
  await fs.writeFile(outside, 'shared');
  await launcherLink(options.worktreePath, 'server.sh', '../shared.sh');
  await launcherLink(options.worktreePath, 'start.sh', 'server.sh');
  const { places } = await api.openVerifyWorkspace(options);
  for (const name of ['server.sh', 'start.sh']) await assert.rejects(fs.lstat(join(places[0].path, name)), { code: 'ENOENT' });
  assert.deepEqual(await api.readWorkspaceChanges({ places, execFile }), []);
  assert.equal(await fs.readFile(outside, 'utf8'), 'shared');
});

for (const [kind, name, target] of outsideLinks) {
  test(`refuses an untracked ${kind} link that leads outside`, async t => {
    const { api, options } = await fixture(t);
    await launcherLink(options.worktreePath, name, target, false);
    await assert.rejects(api.openVerifyWorkspace(options), /relative link inside its repository/);
  });
}

test('refuses a tracked file or link changed to lead outside, before and after the copy is made', async t => {
  const { api, options } = await fixture(t);
  const { places } = await api.openVerifyWorkspace(options);
  const file = join(options.worktreePath, 'existing.test.js');
  await fs.unlink(file);
  await fs.symlink('../outside.js', file);
  await assert.rejects(api.openVerifyWorkspace({ ...options, attempt: 2 }), /existing\.test\.js must be a relative link inside/);
  await assert.rejects(api.readWorkspaceChanges({ places, execFile }), /existing\.test\.js must be a relative link inside/);
  await fs.unlink(file);
  await fs.writeFile(file, 'dirty');
  const launcher = await launcherLink(options.worktreePath);
  await fs.unlink(launcher);
  await fs.symlink('../elsewhere.sh', launcher);
  await assert.rejects(api.openVerifyWorkspace({ ...options, attempt: 2 }), /server\.sh must be a relative link inside/);
});

test('refuses a link made in Verify that leads outside', async t => {
  const { api, options } = await fixture(t);
  const { places } = await api.openVerifyWorkspace(options);
  await fs.symlink('../../../../outside.js', join(places[0].path, 'escape.js'));
  await assert.rejects(api.readWorkspaceChanges({ places, execFile }), /escape\.js must be a relative link inside/);
});

test('refuses escaping links and never publishes a partial workspace', async t => {
  const { api, options, repositories } = await fixture(t);
  assert.equal(typeof api.openVerifyWorkspace, 'function');
  await fs.symlink('../app/untracked.js', join(repositories[1].worktreePath, 'escape.js'));
  await assert.rejects(api.openVerifyWorkspace(options), /escape\.js/);
  assert.deepEqual(await fs.readdir(join(options.worktreePath, options.notesDir)), []);
});

test('rejects invalid workspace inputs and unsafe promotion paths', async t => {
  const { api, options } = await fixture(t);
  assert.equal(typeof api.openVerifyWorkspace, 'function');
  for (const [field, value] of Object.entries({ worktreePath: 'relative', stepIndex: -1, attempt: null, notesDir: '../outside', repositories: [], execFile: null })) {
    await assert.rejects(api.openVerifyWorkspace({ ...options, [field]: value }), new RegExp(field));
  }
  const { places } = await api.openVerifyWorkspace(options);
  await fs.writeFile(join(places[0].path, 'existing.test.js'), 'corrected');
  const [change] = await api.readWorkspaceChanges({ places, execFile });
  for (const [field, value] of Object.entries({ repository: 'unknown', path: '../outside', kind: 'deleted', before: null, after: null, beforeDigest: null, afterDigest: 'bad', beforeType: 'link', afterType: 'link', beforeMode: -1, afterMode: -1 })) {
    await assert.rejects(api.promoteWorkspaceChanges({ places, changes: [{ ...change, [field]: value }] }), new RegExp(field));
  }
});

test('reports nested files when a dangling link is replaced by a directory', async t => {
  const { api, options, repositories } = await fixture(t);
  await fs.symlink('missing', join(repositories[0].worktreePath, 'directory-link'));
  const { places } = await api.openVerifyWorkspace(options);
  const dir = join(places[0].path, 'directory-link');
  await fs.unlink(dir);
  await fs.mkdir(join(dir, 'nested'), { recursive: true });
  await fs.writeFile(join(dir, 'nested', 'file.js'), 'new');
  const changes = await api.readWorkspaceChanges({ places, execFile });
  assert.deepEqual(changes.map(({ path, kind }) => [path, kind]), [
    ['directory-link', 'deleted'], ['directory-link/nested/file.js', 'added'],
  ]);
});

test('reopening an already published attempt discards an older attempt left after publication', async t => {
  const { api, options } = await fixture(t);
  const next = await api.openVerifyWorkspace({ ...options, attempt: 2 });
  const olderRoot = join(dirname(next.root), 'workspace-2-1');
  await fs.mkdir(olderRoot);
  assert.deepEqual(await api.openVerifyWorkspace({ ...options, attempt: 2 }), next);
  await assert.rejects(fs.lstat(olderRoot), { code: 'ENOENT' });
});

test('keeps a checkout change made while staging the second repository', async t => {
  const { api, options } = await fixture(t);
  const { places } = await api.openVerifyWorkspace(options);
  const [app, library] = places.map(place => join(place.worktreePath, 'existing.test.js'));
  for (const place of places) await fs.writeFile(join(place.path, 'existing.test.js'), 'corrected');
  await fs.mkdir(join(places[0].path, 'tests'));
  await fs.writeFile(join(places[0].path, 'tests', 'added.test.js'), 'new test');
  const changes = await api.readWorkspaceChanges({ places, execFile });
  const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementation(async (path, ...args) => {
    if (dirname(path) === dirname(library) && args[0] === 'wx') await fs.writeFile(library, 'concurrent change');
    return open(path, ...args);
  });
  await assert.rejects(api.promoteWorkspaceChanges({ places, changes }), /library.*existing\.test\.js/);
  assert.equal(await fs.readFile(app, 'utf8'), 'dirty');
  assert.equal(await fs.readFile(library, 'utf8'), 'concurrent change');
  await assert.rejects(fs.lstat(join(dirname(app), 'tests')), { code: 'ENOENT' });
});

test('classifies changed link targets and files with changed modes and bytes as retyped', async t => {
  const { api, options } = await fixture(t);
  const { places } = await api.openVerifyWorkspace(options);
  const dir = places[0].path;
  await fs.unlink(join(dir, 'alias.js'));
  await fs.symlink('existing.test.js', join(dir, 'alias.js'));
  await fs.chmod(join(dir, 'existing.test.js'), 0o644);
  await fs.writeFile(join(dir, 'existing.test.js'), 'correction');
  const changes = await api.readWorkspaceChanges({ places, execFile });
  assert.deepEqual(changes.map(({ path, kind }) => [path, kind]), [
    ['alias.js', 'retyped'], ['existing.test.js', 'retyped'],
  ]);
});

const MODULE = 'node_modules/local-fixture/index.js';

async function put(root, name, text, mode) {
  const file = join(root, name);
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  if (mode) await fs.chmod(file, mode);
}

for (const [name, edits, expected] of [
  ['dependency edit alone', { [MODULE]: 'module.exports = 11;' }, [MODULE]],
  ['dependency plus product edit', { [MODULE]: 'module.exports = 11;', 'untracked.js': 'product' }, [MODULE, 'untracked.js']],
  ['unchanged dependency read', {}, []],
  ['mixed', { 'existing.test.js': 'corrected', 'untracked.js': 'product' }, ['existing.test.js', 'untracked.js']],
  ['product alone', { 'untracked.js': 'product' }, ['untracked.js']],
  ['clean', {}, []],
]) {
  test(`preserves the candidate: ${name}`, async t => {
    const { api, options } = await fixture(t);
    const { places } = await api.openVerifyWorkspace(options);
    const names = [MODULE, 'untracked.js', 'existing.test.js'];
    for (const place of places) {
      const read = root => Promise.all(names.map(file => fs.readFile(join(root, file), 'utf8')));
      const before = await read(place.worktreePath);
      assert.deepEqual(await read(place.path), before);
      for (const [file, text] of Object.entries(edits)) await fs.writeFile(join(place.path, file), text);
      assert.deepEqual(await read(place.worktreePath), before);
    }
    const changes = await api.readWorkspaceChanges({ places, execFile });
    assert.deepEqual(changes.map(({ repository, path }) => [repository, path]),
      ['app', 'library'].flatMap(repository => expected.map(path => [repository, path])));
    for (const place of places) assert.equal(await fs.readFile(join(place.worktreePath, MODULE), 'utf8'), 'module.exports = 10;');
  });
}

test('reports every kind of dependency change, also one that restores size and times', async t => {
  const { api, options, repositories } = await fixture(t);
  const checkout = repositories[0].worktreePath;
  for (const file of ['deleted.js', 'mode.js', 'retyped.js', 'same-size.js']) await put(checkout, `node_modules/pkg/${file}`, 'abc');
  await put(checkout, 'packages/one/index.js', 'one');
  await put(checkout, 'packages/one/node_modules/nested/index.js', 'nested');
  await fs.symlink('pkg/mode.js', join(checkout, 'node_modules/link.js'));
  const { places } = await api.openVerifyWorkspace(options);
  const dir = places[0].path;
  const sameSize = join(dir, 'node_modules/pkg/same-size.js');
  const { atime, mtime } = await fs.stat(sameSize);
  await fs.writeFile(sameSize, 'abd');
  await fs.utimes(sameSize, atime, mtime);
  await fs.unlink(join(dir, 'node_modules/pkg/deleted.js'));
  await fs.chmod(join(dir, 'node_modules/pkg/mode.js'), 0o755);
  await fs.unlink(join(dir, 'node_modules/pkg/retyped.js'));
  await fs.symlink('mode.js', join(dir, 'node_modules/pkg/retyped.js'));
  await fs.unlink(join(dir, 'node_modules/link.js'));
  await fs.symlink(join(checkout, 'untracked.js'), join(dir, 'node_modules/link.js'));
  await put(dir, 'node_modules/new/index.js', 'new');
  await put(dir, 'packages/one/node_modules/nested/index.js', 'NESTED');
  await put(dir, 'packages/node_modules/shadow/index.js', 'shadow');
  for (const cache of ['.vite', '.vite-temp', '.vitest', '.cache']) await put(dir, `node_modules/${cache}/entry`, 'cache');
  await put(dir, 'node_modules/pkg/.cache/entry', 'not a tool cache');
  const changes = await api.readWorkspaceChanges({ places, execFile });
  assert.deepEqual(changes.map(({ path, kind }) => [path, kind]), [
    ['node_modules/link.js', 'retyped'],
    ['node_modules/new/index.js', 'added'],
    ['node_modules/pkg/.cache/entry', 'added'],
    ['node_modules/pkg/deleted.js', 'deleted'],
    ['node_modules/pkg/mode.js', 'retyped'],
    ['node_modules/pkg/retyped.js', 'retyped'],
    ['node_modules/pkg/same-size.js', 'modified'],
    ['packages/node_modules/shadow/index.js', 'added'],
    ['packages/one/node_modules/nested/index.js', 'modified'],
  ]);
  const change = changes[6];
  assert.deepEqual([change.before.toString(), change.after.toString(), change.beforeType, change.afterType], ['abc', 'abd', 'file', 'file']);
  assert.equal(change.afterDigest, createHash('sha256').update('abd').digest('hex'));
});

test('never promotes a dependency, also not one that looks like a test', async t => {
  const { api, options, repositories } = await fixture(t);
  const file = 'node_modules/local-fixture/a.test.js';
  await put(repositories[0].worktreePath, file, 'before');
  const { places } = await api.openVerifyWorkspace(options);
  await fs.writeFile(join(places[0].path, file), 'after');
  const changes = await api.readWorkspaceChanges({ places, execFile });
  assert.deepEqual(changes.map(change => change.path), [file]);
  await assert.rejects(api.promoteWorkspaceChanges({ places, changes }), /outside node_modules/);
  assert.equal(await fs.readFile(join(places[0].worktreePath, file), 'utf8'), 'before');
});

test('bounds the report when a whole dependency folder is gone', async t => {
  const { api, options, repositories } = await fixture(t);
  for (let index = 0; index < 60; index++) await put(repositories[0].worktreePath, `node_modules/pkg/${index}.js`, 'x');
  const { places } = await api.openVerifyWorkspace(options);
  await fs.rm(join(places[0].path, 'node_modules'), { recursive: true });
  const changes = await api.readWorkspaceChanges({ places, execFile });
  assert.ok(changes.length > 0 && changes.length < 60);
  assert.ok(changes.every(change => change.kind === 'deleted' && change.path.startsWith('node_modules/')));
});

test('leads no dependency link to a checkout, and keeps each one readable', async t => {
  const { api, options, repositories } = await fixture(t);
  const [app, library] = repositories.map(entry => entry.worktreePath);
  const outside = join(dirname(app), 'outside');
  await put(outside, 'index.js', 'outside');
  await put(outside, '.git/config', 'metadata');
  await fs.symlink('index.js', join(outside, 'main.js'));
  await fs.symlink(outside, join(outside, 'self'));
  await put(app, 'server/index.js', 'server');
  await put(app, '.verify/linked/index.js', 'ignored');
  await put(app, 'node_modules/tool/cli.js', 'cli', 0o755);
  await fs.mkdir(join(app, 'node_modules/.bin'));
  const links = {
    'workspace-package': '../server',
    '.bin/tool': '../tool/cli.js',
    'absolute-package': join(app, 'server'),
    'absolute-dependency': join(app, 'node_modules/tool'),
    'other-repository': '../../library',
    'other-dependency': join(library, 'node_modules/local-fixture'),
    'outside-package': outside,
    'outside-file': join(outside, 'index.js'),
    'ignored-package': '../.verify/linked',
    'dangling': join(dirname(app), 'missing'),
  };
  for (const [name, target] of Object.entries(links)) await fs.symlink(target, join(app, 'node_modules', name));
  const { root, places } = await api.openVerifyWorkspace(options);
  const modules = join(places[0].path, 'node_modules');
  for (const [name, file, text] of [
    ['workspace-package', 'index.js', 'server'], ['.bin/tool', '', 'cli'], ['absolute-package', 'index.js', 'server'],
    ['absolute-dependency', 'cli.js', 'cli'], ['other-repository', 'untracked.js', 'new'],
    ['other-dependency', 'index.js', 'module.exports = 10;'], ['outside-package', 'main.js', 'outside'],
    ['outside-package', 'self/index.js', 'outside'], ['outside-file', '', 'outside'], ['ignored-package', 'index.js', 'ignored'],
  ]) {
    const path = join(modules, name, file);
    assert.equal(await fs.readFile(path, 'utf8'), text, name);
    assert.ok((await fs.realpath(path)).startsWith(root + '/'), `${name} stays in the workspace`);
  }
  assert.equal(await fs.readlink(join(modules, 'workspace-package')), '../server');
  assert.equal((await fs.stat(join(modules, '.bin/tool'))).mode & 0o777, 0o755);
  for (const name of ['dangling', 'outside-package/.git']) await assert.rejects(fs.lstat(join(modules, name)), { code: 'ENOENT' });
  assert.deepEqual(await api.readWorkspaceChanges({ places, execFile }), []);
  await fs.writeFile(join(modules, 'outside-package/index.js'), 'edited');
  assert.equal(await fs.readFile(join(outside, 'index.js'), 'utf8'), 'outside');
  assert.deepEqual((await api.readWorkspaceChanges({ places, execFile })).map(change => change.path), ['node_modules/outside-package/index.js']);
});

test('copies a node_modules that is itself an ignored link', async t => {
  const { api, options, repositories } = await fixture(t);
  const app = repositories[0].worktreePath;
  const shared = join(dirname(app), 'shared');
  await fs.writeFile(join(app, '.gitignore'), 'node_modules\n.verify/\nignored.txt\n');
  await fs.rename(join(app, 'node_modules'), shared);
  await fs.symlink(shared, join(app, 'node_modules'));
  const { places } = await api.openVerifyWorkspace(options);
  assert.ok((await fs.lstat(join(places[0].path, 'node_modules'))).isDirectory());
  assert.deepEqual(await api.readWorkspaceChanges({ places, execFile }), []);
  await fs.writeFile(join(places[0].path, MODULE), 'edited');
  assert.equal(await fs.readFile(join(shared, 'local-fixture/index.js'), 'utf8'), 'module.exports = 10;');
  assert.deepEqual((await api.readWorkspaceChanges({ places, execFile })).map(change => change.path), [MODULE]);
});

test('keeps a dependency edit over a reopen and starts the next attempt from the checkout', async t => {
  const { api, options } = await fixture(t);
  const { root, places } = await api.openVerifyWorkspace(options);
  await fs.writeFile(join(places[1].path, MODULE), 'edited');
  assert.deepEqual(await api.openVerifyWorkspace(options), { root, places });
  assert.deepEqual((await api.readWorkspaceChanges({ places, execFile })).map(({ repository, path }) => [repository, path]), [['library', MODULE]]);
  const next = await api.openVerifyWorkspace({ ...options, attempt: 2 });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
  assert.equal(await fs.readFile(join(next.places[1].path, MODULE), 'utf8'), 'module.exports = 10;');
  await api.discardVerifyWorkspace({ root: next.root });
  assert.equal(await fs.readFile(join(next.places[1].worktreePath, MODULE), 'utf8'), 'module.exports = 10;');
});
