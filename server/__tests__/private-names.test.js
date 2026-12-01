import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findNames, parseNameList } from '../../scripts/private-names.mjs';

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.githooks');

describe('parseNameList', () => {
  it('reads one name per line and skips blank lines and comments', () => {
    expect(parseNameList('# hosts\nvault7\n\n  fix-branch-12  \n# end\n', 'list')).toEqual(['vault7', 'fix-branch-12']);
  });
  it('accepts an empty list, which says there are no private names', () => {
    expect(parseNameList('# none yet\n\n', 'list')).toEqual([]);
  });
  it('refuses a name shorter than three characters, which would match almost every line', () => {
    expect(() => parseNameList('vault7\nab\n', '/repo/.git/private-names')).toThrow('/repo/.git/private-names line 2: "ab" is shorter than 3 characters');
  });
});

describe('findNames', () => {
  const names = ['vault7', 'release/old-2020', 'Broker host'];
  it('finds a name whatever its case', () => {
    expect(findNames(names, 'Vault7 is the critical broker HOST')).toEqual(['vault7', 'Broker host']);
  });
  it('finds a name with slashes and dashes as written', () => {
    expect(findNames(names, "tracks 'refs/heads/release/old-2020'")).toEqual(['release/old-2020']);
  });
  it('does not find a name that is only part of a longer word', () => {
    expect(findNames(names, 'vault70 and myvault7 and vault7x')).toEqual([]);
  });
});

describe('pre-push hook', () => {
  let root;
  let work;
  let remote;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const push = (...args) => spawnSync('git', ['push', ...args], { cwd: work, encoding: 'utf8' });
  const commit = (file, content, message) => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), content);
    git(work, 'add', file);
    git(work, 'commit', '-q', '-m', message);
    return git(work, 'rev-parse', '--short', 'HEAD').trim();
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'private-names-'));
    remote = path.join(root, 'remote.git');
    work = path.join(root, 'work');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(root, 'init', '-q', '-b', 'main', work);
    git(work, 'config', 'user.email', 'test@example.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'core.hooksPath', HOOKS);
    git(work, 'remote', 'add', 'origin', remote);
    writeFileSync(path.join(work, '.git', 'private-names'), '# private\nvault7\nfix-branch-12\n');
    commit('README.md', '# Project\n', 'docs: start');
    const first = push('-q', 'origin', 'main');
    expect(first.status, first.stderr).toBe(0);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('refuses a push whose added lines name a private name, and says where', () => {
    const sha = commit('test/fixture.js', "const host = 'vault7';\n", 'test: add fixture');
    const result = push('origin', 'main');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${sha} test/fixture.js: "vault7"`);
    expect(git(remote, 'log', '-1', '--format=%s', 'main').trim()).toBe('docs: start');
  });

  it('refuses a private name in a commit message or a file path', () => {
    const inMessage = commit('a.txt', 'a\n', 'fix: what fix-branch-12 needed');
    const inPath = commit('docs/vault7-notes.md', 'notes\n', 'docs: notes');
    const result = push('origin', 'main');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${inMessage} commit message: "fix-branch-12"`);
    expect(result.stderr).toContain(`${inPath} docs/vault7-notes.md: "vault7"`);
  });

  it('checks every commit of a new branch that the remote does not have yet', () => {
    git(work, 'switch', '-q', '-c', 'feature');
    const sha = commit('x.txt', 'reach vault7\n', 'feat: x');
    commit('y.txt', 'clean\n', 'feat: y');
    const result = push('origin', 'feature');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${sha} x.txt: "vault7"`);
  });

  it('lets a clean push and a branch deletion through', () => {
    commit('b.txt', 'nothing private\n', 'feat: b');
    expect(push('-q', 'origin', 'main').status).toBe(0);
    git(work, 'switch', '-q', '-c', 'old');
    expect(push('-q', 'origin', 'old').status).toBe(0);
    const deleted = push('-q', 'origin', '--delete', 'old');
    expect(deleted.status, deleted.stderr).toBe(0);
  });

  it('refuses every push while the name list is missing, and says how to create it', () => {
    rmSync(path.join(work, '.git', 'private-names'));
    commit('c.txt', 'clean\n', 'feat: c');
    const result = push('origin', 'main');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('private-names');
    expect(result.stderr).toContain('an empty file means there are none');
  });
});
