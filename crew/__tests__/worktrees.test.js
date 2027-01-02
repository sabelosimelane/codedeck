import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { validateProjectConfig } from '../src/config.js';
import { createMemberWorktree } from '../src/worktrees.js';
import { createServices } from '../src/services/stack.js';
import { composeDocument, fakeDocker } from '../test-support/fake-docker.js';
import { git, linkedWorktree, repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

const RUN = '0a1b2c3d-0000-4000-8000-000000000000';
let folder, home, main, run, commit, order, services;
beforeEach(() => {
  folder = temporaryFolder();
  home = path.join(folder.root, 'home');
  main = repository(folder.root, { '.gitignore': '.env.local\nsecret/\nlink*\n', 'src/a.js': 'a\n' });
  run = linkedWorktree(main);
  writeFiles(run, { '.env.local': 'TOKEN=invented\n', 'secret/deep/key': 'k\n' });
  commit = git(run, 'rev-parse', 'HEAD');
  order = [];
  services = {
    preflight: async (worktree, options) => { order.push(['preflight', existsSync(path.join(home, 'worktrees')), worktree, options]); },
    start: async (worktree, options) => {
      order.push(['start', existsSync(path.join(worktree, '.env.local')), options]);
      return { env: { APP_PORT: '20007' } };
    },
    init: async worktree => { order.push(['init', existsSync(path.join(worktree, 'port.txt'))]); },
  };
});
afterEach(() => folder.remove());

const create = (change = {}, member = 'm1') => createMemberWorktree({
  runWorktree: run, commit, home, runId: RUN, memberId: member, services,
  config: validateProjectConfig({ version: 1, copy: ['.env.local', 'secret/deep/key'], setup: ['printf %s "$APP_PORT" > port.txt'], checks: { piece: ['true'] }, ...change }),
});
const SERVICES = { services: { compose: 'compose.yml', include: ['db'], memoryMb: 16384 } };
const failure = async promise => promise.then(() => { throw new Error('it succeeded'); }, error => error);
const worktrees = () => git(main, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length;

describe('a member worktree', () => {
  it('is detached at the commit, under the crew folder and away from the run worktree', async () => {
    const made = await create();
    expect(made.path).toBe(path.join(home, 'worktrees', '0a1b2c3d', 'm1'));
    expect(path.relative(run, made.path).startsWith('..')).toBe(true);
    expect(path.dirname(made.path)).not.toBe(path.dirname(run));
    expect(git(made.path, 'rev-parse', 'HEAD')).toBe(commit);
    expect(git(made.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect(git(main, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['feature/fix', 'main']);
  });

  it('copies the ignored files, then starts services, runs setup and services.init, in that order', async () => {
    const made = await create();
    expect(readFileSync(path.join(made.path, '.env.local'), 'utf8')).toBe('TOKEN=invented\n');
    expect(readFileSync(path.join(made.path, 'secret/deep/key'), 'utf8')).toBe('k\n');
    expect(order.map(step => step[0])).toEqual(['preflight', 'start', 'init']);
    expect(order[2]).toEqual(['init', true]); // setup had run
    expect(order[0]).toEqual(['preflight', false, run, { identity: { run: '0a1b2c3d', member: 'm1' }, active: 1, config: expect.any(Object) }]);
    expect(order[1]).toEqual(['start', true, { identity: { run: '0a1b2c3d', member: 'm1' }, config: expect.any(Object) }]);
    expect(readFileSync(path.join(made.path, 'port.txt'), 'utf8')).toBe('20007');
  });

  it('makes several at once, one after another', async () => {
    const made = await Promise.all(['m1', 'm2', 'm3', 'm4'].map(member => create({}, member)));
    expect(new Set(made.map(m => m.path)).size).toBe(4);
    expect(worktrees()).toBe(6);
  });

  it.each([
    ['a link that leads outside', () => symlinkSync('/etc/hosts', path.join(run, 'link-out')), 'link-out', /link-out.*outside/],
    ['a folder link that leads outside', () => symlinkSync('/etc', path.join(run, 'linkdir')), 'linkdir/hosts', /linkdir\/hosts.*outside/],
    ['a file Git does not ignore', () => writeFiles(run, { 'notes.txt': '' }), 'notes.txt', /notes\.txt.*not ignore/],
    ['a tracked file', () => {}, 'src/a.js', /src\/a\.js.*not ignore/],
    ['a folder', () => {}, 'secret', /secret.*not a file/],
    ['a file that is not there', () => {}, 'nope', /nope.*not there/],
  ])('refuses %s, before any worktree exists', async (_, arrange, entry, finding) => {
    arrange();
    const error = await failure(create({ copy: ['.env.local', entry] }));
    expect(error.message).toMatch(finding);
    expect(worktrees()).toBe(2);
    expect(existsSync(path.join(home, 'worktrees'))).toBe(false);
  });

  it('does not write through a tracked link in the member worktree', async () => {
    const outside = path.join(folder.root, 'outside');
    writeFiles(outside, { keep: '' });
    symlinkSync(outside, path.join(main, 'cfg'));
    git(main, 'add', 'cfg');
    git(main, 'commit', '-q', '-m', 'link');
    commit = git(main, 'rev-parse', 'HEAD');
    writeFiles(run, { '.gitignore': '.env.local\ncfg/\n', 'cfg/local': 'x\n' });
    const error = await failure(create({ copy: ['cfg/local'] }));
    expect(error.message).toMatch(/cfg\/local.*outside/);
    expect(readdirSync(outside)).toEqual(['keep']);
  });

  it('refuses the main checkout', async () => {
    run = main;
    expect((await failure(create({ copy: [] }))).message).toMatch(/main checkout/);
    expect(worktrees()).toBe(2);
  });

  it('stops at a failing setup, with the command, the exit code and the last 40 lines', async () => {
    const command = 'i=0; while [ $i -lt 60 ]; do i=$((i+1)); echo line $i; done; echo oops >&2; exit 7';
    const error = await failure(create({ setup: [command, 'touch second'] }));
    const [first, ...output] = error.message.split('\n');
    expect(first).toContain(command);
    expect(first).toContain('exit code 7');
    expect(output).toEqual([...Array.from({ length: 39 }, (_, i) => `line ${i + 22}`), 'oops']);
    expect(order.map(step => step[0])).toEqual(['preflight', 'start']);
    expect(existsSync(path.join(home, 'worktrees', '0a1b2c3d', 'm1', 'second'))).toBe(false);
  });

  it('creates no worktree when the services cannot be copied, and lists every finding', async () => {
    writeFiles(run, {
      'compose.yml': '', 'db.test.js': 'connect(5432)\n',
      'crew.json': JSON.stringify({ version: 1, ...SERVICES, checks: { piece: ['true'] } }),
    });
    git(run, 'add', 'compose.yml', 'db.test.js', 'crew.json');
    const fake = fakeDocker();
    fake.state.document = name => {
      const document = composeDocument(name);
      document.services.db.network_mode = 'host';
      return document;
    };
    services = createServices({ home, docker: fake.docker });
    const error = await failure(create(SERVICES));
    expect(error.problems).toEqual([
      expect.stringMatching(/host networking/), expect.stringMatching(/75%/), expect.stringMatching(/db\.test\.js:1/),
    ]);
    expect(worktrees()).toBe(2);
    expect(existsSync(path.join(home, 'worktrees'))).toBe(false);
  });

  it.each([
    ['Docker is missing', state => { state.missing = true; }, /Docker is not installed/],
    ['Compose is too old', state => { state.version = '2.24.3'; }, /2\.24\.3 is too old/],
  ])('creates no worktree when %s', async (_, change, finding) => {
    writeFiles(run, {
      'compose.yml': '',
      'crew.json': JSON.stringify({ version: 1, services: { compose: 'compose.yml', include: ['db'], memoryMb: 128 }, checks: { piece: ['true'] } }),
    });
    git(run, 'add', 'compose.yml', 'crew.json');
    const fake = fakeDocker();
    change(fake.state);
    services = createServices({ home, docker: fake.docker });
    expect((await failure(create({ services: { compose: 'compose.yml', include: ['db'], memoryMb: 128 } }))).problems).toEqual([expect.stringMatching(finding)]);
    expect(worktrees()).toBe(2);
    expect(existsSync(path.join(home, 'worktrees'))).toBe(false);
  });

  it('stops when the services do not start', async () => {
    services.start = async () => { throw new Error('no memory'); };
    expect((await failure(create())).message).toContain('no memory');
    expect(existsSync(path.join(home, 'worktrees', '0a1b2c3d', 'm1', 'port.txt'))).toBe(false);
  });

  it.each([
    ['runId', { runId: 'x' }], ['memberId', { memberId: '../m' }], ['commit', { commit: '--force' }],
    ['home', { home: 'relative' }], ['runWorktree', { runWorktree: 'relative' }], ['services', { services: null }], ['config', { config: null }],
  ])('refuses a bad %s', async (name, change) => {
    const options = { runWorktree: run, commit, home, runId: RUN, memberId: 'm1', services, config: validateProjectConfig({ version: 1, checks: { piece: ['true'] } }) };
    expect((await failure(createMemberWorktree({ ...options, ...change }))).message).toContain(name);
  });

  it('refuses before creating a worktree when free disk space is below the required floor', async () => {
    const error = await failure(createMemberWorktree({
      runWorktree: run, commit, home, runId: RUN, memberId: 'm2', services,
      config: validateProjectConfig({ version: 1, setup: ['npm ci --no-audit --no-fund'], checks: { piece: ['true'] } }),
      freeBytes: () => 512 * 1024 * 1024,
    }));
    expect(error.message).toMatch(/free disk space/i);
    expect(worktrees()).toBe(2);
    expect(existsSync(path.join(home, 'worktrees'))).toBe(false);
  });

  it('refuses free space it cannot tell, instead of going on', async () => {
    const error = await failure(createMemberWorktree({
      runWorktree: run, commit, home, runId: RUN, memberId: 'm2', services, freeBytes: () => NaN,
      config: validateProjectConfig({ version: 1, checks: { piece: ['true'] } }),
    }));
    expect(error.message).toMatch(/free disk space/i);
    expect(worktrees()).toBe(2);
  });

  it('runs one npm install at a time, and looks at the disk again when its turn comes', async () => {
    const log = path.join(folder.root, 'installs');
    writeFiles(folder.root, { 'bin/npm': `#!/bin/sh\necho start >> "${log}"\nsleep 0.3\necho end >> "${log}"\n` });
    chmodSync(path.join(folder.root, 'bin/npm'), 0o755);
    services.start = async () => ({ env: { PATH: `${path.join(folder.root, 'bin')}:${process.env.PATH}` } });
    const installs = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
    const install = memberId => createMemberWorktree({
      runWorktree: run, commit, home, runId: RUN, memberId, services,
      config: validateProjectConfig({ version: 1, setup: ['npm install'], checks: { piece: ['true'] } }),
      // The second install uses up the space that was there when the last one asked first.
      freeBytes: () => (installs().length < 4 ? 8 * 1024 ** 3 : 1024 ** 3),
    });
    const done = await Promise.allSettled([install('m1'), install('m2'), install('m3')]);
    expect(installs()).toEqual(['start', 'end', 'start', 'end']);
    // Git makes the worktrees in no fixed order, so any of the three can be the last.
    const refused = done.filter(one => one.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0].reason.message).toMatch(/free disk space to prepare m\d/);
  });

  it('allows creating a worktree when free disk space meets the floor', async () => {
    const made = await createMemberWorktree({
      runWorktree: run, commit, home, runId: RUN, memberId: 'm1', services,
      config: validateProjectConfig({ version: 1, copy: ['.env.local'], setup: ['printf %s "$APP_PORT" > port.txt'], checks: { piece: ['true'] } }),
      freeBytes: () => 8 * 1024 ** 3,
    });
    expect(existsSync(made.path)).toBe(true);
  });
});
