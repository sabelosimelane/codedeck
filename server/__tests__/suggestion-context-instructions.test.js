import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createHostFs } from '../host-fs.js';
import { resolveInstructions, resolveInstructionsNow } from '../prompt-suggestions/instructions.js';

const UNAVAILABLE = { reason: 'instructions_unavailable' };
let base;
let root;
let locked;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'instructions-')));
  root = path.join(base, 'app');
  locked = [];
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
});
afterEach(() => {
  locked.forEach(target => fs.chmodSync(target, 0o700));
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file, value) {
  const target = path.resolve(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, value);
  return target;
}
function folder(name) {
  const target = path.resolve(root, name);
  fs.mkdirSync(target, { recursive: true });
  return target;
}
function link(place, to) {
  const target = path.resolve(root, place);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(to, target);
}
function lock(target) {
  fs.chmodSync(target, 0);
  locked.push(target);
}
const found = (...entries) => ({ instructions: entries.map(([place, text]) => ({ path: place, text })) });
const syncHostFs = () => ({
  lstat: fs.lstatSync,
  realpath: fs.realpathSync.native,
  readFile: fs.readFileSync,
});

const modes = ['async', 'sync'];
function resolutionFor(mode) {
  const synchronous = mode === 'sync';
  const resolver = synchronous ? resolveInstructionsNow : resolveInstructions;
  const createFs = synchronous ? syncHostFs : createHostFs;
  const resolve = async (input = {}, deps = {}) => {
    const result = resolver(
      { hostId: 'local', provider: 'opencode', cwd: root, worktreeRoot: root, ...input },
      { hostId: 'local', fs: createFs(), ...deps },
    );
    if (synchronous) expect(result.then).toBeUndefined();
    return result;
  };
  return { resolve, resolver, createFs };
}

describe.each(modes)('%s resolver: applicable files', mode => {
  const { resolve } = resolutionFor(mode);
  it('reads inherited files from the worktree root down to the working folder, the nearest last', async () => {
    write('AGENTS.md', 'root agents\n');
    write('CLAUDE.md', 'root claude ✓\n');
    write('packages/AGENTS.md', 'packages agents');
    write('packages/api/CLAUDE.md', 'api claude');
    write('packages/web/AGENTS.md', 'a sibling');
    write('packages/api/src/AGENTS.md', 'below the working folder');
    write('../AGENTS.md', 'above the worktree');

    expect(await resolve({ cwd: path.join(root, 'packages/api') })).toEqual(found(
      ['AGENTS.md', 'root agents\n'],
      ['CLAUDE.md', 'root claude ✓\n'],
      ['packages/AGENTS.md', 'packages agents'],
      ['packages/api/CLAUDE.md', 'api claude'],
    ));
  });

  const own = {
    claude: [['.claude/CLAUDE.md', '.claude/CLAUDE.md'], ['CLAUDE.local.md', 'CLAUDE.local.md']],
    agy: [['GEMINI.md', 'GEMINI.md']],
  };
  it.each(SUGGESTION_PROVIDERS)('reads the shared files and only its own documented ones for %s', async provider => {
    const files = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'GEMINI.md', 'AGENTS.override.md'];
    files.forEach(file => write(file, file));
    const agents = provider === 'codex' ? 'AGENTS.override.md' : 'AGENTS.md';
    expect(await resolve({ provider })).toEqual(found([agents, agents], ['CLAUDE.md', 'CLAUDE.md'], ...(own[provider] ?? [])));
  });

  it('lets a Codex override replace the AGENTS.md of its own folder only, and an empty one replace nothing', async () => {
    write('AGENTS.md', 'root');
    write('AGENTS.override.md', '');
    write('api/AGENTS.md', 'replaced');
    write('api/AGENTS.override.md', 'override');
    expect(await resolve({ provider: 'codex', cwd: path.join(root, 'api') }))
      .toEqual(found(['AGENTS.md', 'root'], ['api/AGENTS.override.md', 'override']));
  });

  it('finds none after a successful check', async () => {
    expect(await resolve({ provider: 'claude', cwd: folder('src') })).toEqual({ instructions: [] });
  });

  it('reads current instructions after revision and removal', async () => {
    const file = write('AGENTS.md', 'Review schema');
    expect(await resolve()).toEqual(found(['AGENTS.md', 'Review schema']));
    write('AGENTS.md', 'Stop');
    expect(await resolve()).toEqual(found(['AGENTS.md', 'Stop']));
    fs.unlinkSync(file);
    expect(await resolve()).toEqual({ instructions: [] });
  });

  it('gives no entry for an empty file', async () => {
    write('AGENTS.md', '');
    write('CLAUDE.md', 'rules');
    expect(await resolve()).toEqual(found(['CLAUDE.md', 'rules']));
  });

  it('accepts a linked Git worktree, whose .git is a file', async () => {
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=ops', '-c', 'user.email=ops@example.test', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'pipe' });
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'committed');
    git(repo, 'add', 'AGENTS.md');
    git(repo, 'commit', '-qm', 'first');
    const linked = path.join(base, 'linked');
    git(repo, 'worktree', 'add', '-q', '--detach', linked);
    expect(fs.lstatSync(path.join(linked, '.git')).isFile()).toBe(true);
    expect(await resolve({ cwd: linked, worktreeRoot: linked })).toEqual(found(['AGENTS.md', 'committed']));
  });
});

describe.each(modes)('%s resolver: links', mode => {
  const { resolve } = resolutionFor(mode);
  it('follows one that stays in the worktree and names the place, not the target', async () => {
    write('docs/rules.md', 'rules');
    link('AGENTS.md', 'docs/rules.md');
    expect(await resolve()).toEqual(found(['AGENTS.md', 'rules']));
  });

  it('counts one file once, at the place with the higher precedence', async () => {
    write('AGENTS.md', 'shared');
    link('CLAUDE.md', 'AGENTS.md');
    write('api/AGENTS.md', 'api');
    link('api/CLAUDE.md', '../AGENTS.md');
    expect(await resolve()).toEqual(found(['CLAUDE.md', 'shared']));
    expect(await resolve({ cwd: path.join(root, 'api') })).toEqual(found(['api/AGENTS.md', 'api'], ['api/CLAUDE.md', 'shared']));
  });

  it('accepts a worktree and a working folder named through links', async () => {
    write('api/AGENTS.md', 'api');
    fs.symlinkSync(root, path.join(base, 'alias'));
    link('short', 'api');
    expect(await resolve({ worktreeRoot: path.join(base, 'alias'), cwd: path.join(root, 'short') }))
      .toEqual(found(['api/AGENTS.md', 'api']));
  });

  it.each([
    ['leaves the worktree', () => { write('../other/AGENTS.md', 'other'); link('AGENTS.md', '../other/AGENTS.md'); }],
    ['leaves for a folder whose name starts like the worktree', () => { write('../app-two/AGENTS.md', 'two'); link('AGENTS.md', '../app-two/AGENTS.md'); }],
    ['is broken', () => link('AGENTS.md', 'missing.md')],
    ['is a loop', () => link('AGENTS.md', 'AGENTS.md')],
    ['enters another repository in the worktree', () => { folder('vendor/lib/.git'); write('vendor/lib/AGENTS.md', 'lib'); link('AGENTS.md', 'vendor/lib/AGENTS.md'); }],
    ['enters the Git folder', () => { write('.git/config', 'private'); link('AGENTS.md', '.git/config'); }],
    ['is a broken folder on the way to the file', () => link('.claude', 'missing')],
    ['is a folder outside on the way to the file', () => { write('../other/CLAUDE.md', 'other'); link('.claude', '../other'); }],
  ])('is unavailable when one %s', async (_, arrange) => {
    write('CLAUDE.md', 'readable');
    arrange();
    expect(await resolve({ provider: 'claude' })).toEqual(UNAVAILABLE);
  });
});

describe.each(modes)('%s resolver: unavailable evidence', mode => {
  const { resolve, createFs } = resolutionFor(mode);
  it.each([
    ['is a folder', () => folder('AGENTS.md')],
    ['is not a regular file', () => execFileSync('mkfifo', [path.join(root, 'AGENTS.md')])],
    ['is not valid UTF-8', () => write('AGENTS.md', Buffer.from([0x72, 0x75, 0xc3, 0x28]))],
    ['ends in the middle of a character', () => write('AGENTS.md', Buffer.from('rules ✓').subarray(0, -1))],
  ])('never returns the others when one %s', async (_, arrange) => {
    write('CLAUDE.md', 'readable');
    arrange();
    expect(await resolve()).toEqual(UNAVAILABLE);
  });

  it.skipIf(process.getuid?.() === 0)('does not take an unreadable file or folder for an absent one', async () => {
    const file = write('AGENTS.md', 'rules');
    write('CLAUDE.md', 'readable');
    lock(file);
    expect(await resolve()).toEqual(UNAVAILABLE);
    fs.chmodSync(file, 0o600);
    expect(await resolve()).toEqual(found(['AGENTS.md', 'rules'], ['CLAUDE.md', 'readable']));
    lock(folder('.claude'));
    expect(await resolve({ provider: 'claude' })).toEqual(UNAVAILABLE);
  });

  it('does not take a file that vanishes while it is read for an absent one', async () => {
    const file = write('AGENTS.md', 'rules');
    const hostFs = createFs();
    const vanishing = { ...hostFs, readFile: target => { fs.rmSync(file); return hostFs.readFile(target); } };
    expect(await resolve({}, { fs: vanishing })).toEqual(UNAVAILABLE);
  });

  it.each([
    ['a parent of the worktree', () => base],
    ['.. out of the worktree', () => `${root}/src/../..`],
    ['a sibling whose name starts like the worktree', () => folder('../app-two')],
    ['a link out of the worktree', () => { folder('../other'); link('out', '../other'); return path.join(root, 'out'); }],
    ['a missing folder', () => path.join(root, 'missing')],
    ['a file', () => write('src/main.js', '')],
    ['the Git folder', () => path.join(root, '.git')],
  ])('refuses %s as the working folder', async (_, arrange) => {
    folder('src');
    write('AGENTS.md', 'rules');
    write('../AGENTS.md', 'outside');
    expect(await resolve({ cwd: arrange() })).toEqual(UNAVAILABLE);
  });

  it.each([
    ['folder', () => folder('vendor/lib/.git')],
    ['file', () => write('vendor/lib/.git', 'gitdir: ../../.git/modules/lib')],
  ])('refuses a nested repository, its .git a %s, at or above the working folder', async (_, arrange) => {
    arrange();
    write('AGENTS.md', 'rules');
    expect(await resolve({ cwd: path.join(root, 'vendor/lib') })).toEqual(UNAVAILABLE);
    expect(await resolve({ cwd: folder('vendor/lib/src') })).toEqual(UNAVAILABLE);
    expect(await resolve({ cwd: path.join(root, 'vendor') })).toEqual(found(['AGENTS.md', 'rules']));
  });

  it('reads nothing when the file system belongs to another host', async () => {
    write('AGENTS.md', 'a checkout with the same path');
    const spies = { lstat: vi.fn(), realpath: vi.fn(), readFile: vi.fn() };
    expect(await resolve({ hostId: 'build-box' }, { fs: spies })).toEqual(UNAVAILABLE);
    Object.values(spies).forEach(spy => expect(spy).not.toHaveBeenCalled());
  });
});

describe.each(modes)('%s resolver: invalid input', mode => {
  const { resolve, resolver } = resolutionFor(mode);
  it.each([
    ['hostId', { hostId: ' ' }], ['hostId', { hostId: undefined }],
    ['provider', { provider: 'other' }], ['provider', { provider: undefined }],
    ['cwd', { cwd: 'src' }], ['cwd', { cwd: undefined }], ['cwd', { cwd: '/srv/\0app' }],
    ['worktreeRoot', { worktreeRoot: './app' }], ['worktreeRoot', { worktreeRoot: null }],
  ])('names %s', async (field, input) => {
    await expect(resolve(input)).rejects.toThrow(new RegExp(`field ${field}:`));
  });

  it.each([
    ['deps.hostId', { hostId: '' }], ['deps.fs', { fs: null }],
    ['deps.fs.lstat', { fs: { ...createHostFs(), lstat: undefined } }],
    ['deps.fs.realpath', { fs: { ...createHostFs(), realpath: undefined } }],
    ['deps.fs.readFile', { fs: { ...createHostFs(), readFile: undefined } }],
  ])('names %s', async (field, deps) => {
    await expect(resolve({}, deps)).rejects.toThrow(`field ${field}:`);
  });

  it('names a missing input or missing deps', async () => {
    await expect(Promise.resolve().then(() => resolver(undefined, {}))).rejects.toThrow('field input:');
    await expect(Promise.resolve().then(() => resolver({ hostId: 'local', provider: 'codex', cwd: root, worktreeRoot: root }))).rejects.toThrow('field deps:');
  });
});

describe('synchronous port contract', () => {
  it.each(['lstat', 'realpath', 'readFile'])('throws when %s returns a rejected promise', method => {
    write('AGENTS.md', 'rules');
    const input = { hostId: 'local', provider: 'codex', cwd: root, worktreeRoot: root };
    const port = { ...syncHostFs(), [method]: async () => { throw new Error('port rejection'); } };
    const resolve = () => resolveInstructionsNow(input, { hostId: 'local', fs: port });
    expect(resolve).toThrow(TypeError);
    expect(resolve).toThrow(`${method} must be synchronous`);
  });
});
