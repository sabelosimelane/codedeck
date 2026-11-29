import { afterEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMainCommit } from '../assistant/main-commit.js';

const dirs = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const gitSync = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

async function harness() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codedeck-main-commit-'));
  dirs.push(root);
  const repo = path.join(root, 'infra');
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  gitSync(repo, ['init', '-b', 'main']);
  gitSync(repo, ['config', 'user.email', 'test@example.com']);
  gitSync(repo, ['config', 'user.name', 'Test User']);
  await fs.writeFile(path.join(repo, 'docs', 'overview.md'), '# Overview\n');
  await fs.writeFile(path.join(repo, 'other.txt'), 'one\n');
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'init']);
  const repositories = {
    list: async name => {
      if (name !== 'Infra') throw Object.assign(new Error('Project not found'), { status: 404 });
      return [{ name: 'infra', path: repo, own: true, usable: true }];
    },
  };
  return { root, repo, mainCommit: createMainCommit({ repositories, execFile }) };
}

async function withRemote(root, repo) {
  const remote = path.join(root, 'remote.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', remote]);
  gitSync(repo, ['remote', 'add', 'origin', remote]);
  return remote;
}

describe('commit in Main', () => {
  it('commits only the named paths on the expected branch and leaves other changes uncommitted', async () => {
    const { repo, mainCommit } = await harness();
    await fs.writeFile(path.join(repo, 'docs', 'overview.md'), '# Overview\nthe broker host is critical\n');
    await fs.writeFile(path.join(repo, 'other.txt'), 'two\n');
    await fs.writeFile(path.join(repo, 'docs', 'new.md'), 'new\n');

    const result = await mainCommit.commit('Infra', { repository: 'infra', branch: 'main', paths: ['docs/overview.md', 'docs/new.md'], message: 'docs: the broker host is critical' });

    expect(gitSync(repo, ['log', '-1', '--pretty=%s'])).toBe('docs: the broker host is critical');
    expect(gitSync(repo, ['show', '--name-only', '--pretty=', 'HEAD']).split('\n').sort()).toEqual(['docs/new.md', 'docs/overview.md']);
    expect(gitSync(repo, ['status', '--porcelain'])).toBe('M other.txt');
    expect(result).toEqual({
      repository: 'infra',
      branch: 'main',
      commit: gitSync(repo, ['rev-parse', 'HEAD']),
      paths: ['docs/overview.md', 'docs/new.md'],
      uncommittedCount: 1,
    });
  });

  it('refuses when Main is on another branch, and commits nothing', async () => {
    const { repo, mainCommit } = await harness();
    gitSync(repo, ['switch', '-c', 'feature/fix']);
    await fs.writeFile(path.join(repo, 'docs', 'overview.md'), 'changed\n');
    const head = gitSync(repo, ['rev-parse', 'HEAD']);

    await expect(mainCommit.commit('Infra', { repository: 'infra', branch: 'main', paths: ['docs/overview.md'], message: 'docs' }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('infra is on feature/fix, not main') });
    expect(gitSync(repo, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('refuses paths that have no uncommitted change, naming them', async () => {
    const { repo, mainCommit } = await harness();
    await fs.writeFile(path.join(repo, 'docs', 'overview.md'), 'changed\n');
    const head = gitSync(repo, ['rev-parse', 'HEAD']);

    await expect(mainCommit.commit('Infra', { repository: 'infra', branch: 'main', paths: ['docs/overview.md', 'other.txt'], message: 'docs' }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('other.txt') });
    expect(gitSync(repo, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('refuses a repository the project does not have', async () => {
    const { mainCommit } = await harness();
    await expect(mainCommit.commit('Infra', { repository: 'frontend', branch: 'main', paths: ['a.md'], message: 'docs' }))
      .rejects.toMatchObject({ status: 404, message: expect.stringContaining('frontend') });
  });

  it('treats paths literally, so pathspec magic cannot widen the commit', async () => {
    const { repo, mainCommit } = await harness();
    await fs.writeFile(path.join(repo, 'other.txt'), 'two\n');
    await expect(mainCommit.commit('Infra', { repository: 'infra', branch: 'main', paths: [':(glob)*'], message: 'all' }))
      .rejects.toMatchObject({ status: 409 });
    expect(gitSync(repo, ['status', '--porcelain'])).toBe('M other.txt');
  });

  it('fails loudly on an invalid request before touching Git', async () => {
    const { mainCommit } = await harness();
    await expect(mainCommit.commit('Infra', { repository: 'infra', branch: 'main', paths: ['../x'], message: 'docs' })).rejects.toMatchObject({ status: 400 });
    await expect(mainCommit.commit('Infra', { repository: 'infra', branch: 'main', paths: [], message: 'docs' })).rejects.toMatchObject({ status: 400 });
    await expect(mainCommit.commit('Infra', { repository: 'infra', branch: 'main', paths: ['a.md'], message: 'two\nlines' })).rejects.toMatchObject({ status: 400 });
    expect(() => createMainCommit({ execFile })).toThrow(TypeError);
  });
});

describe('push from Main', () => {
  it('pushes the branch Main is on and sets its upstream when asked', async () => {
    const { root, repo, mainCommit } = await harness();
    const remote = await withRemote(root, repo);
    const head = gitSync(repo, ['rev-parse', 'HEAD']);

    const result = await mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: 'origin', setUpstream: true });

    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim()).toBe(head);
    expect(gitSync(repo, ['rev-parse', '--abbrev-ref', 'main@{u}'])).toBe('origin/main');
    expect(result).toEqual({ repository: 'infra', branch: 'main', remote: 'origin', commit: head, upstream: 'origin/main' });
  });

  it('pushes without touching the upstream when setUpstream is false', async () => {
    const { root, repo, mainCommit } = await harness();
    await withRemote(root, repo);
    const result = await mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: 'origin', setUpstream: false });
    expect(() => gitSync(repo, ['rev-parse', '--abbrev-ref', 'main@{u}'])).toThrow();
    expect(result.upstream).toBeNull();
  });

  it('never forces: a remote that has moved on refuses the push and says why', async () => {
    const { root, repo, mainCommit } = await harness();
    const remote = await withRemote(root, repo);
    gitSync(repo, ['push', 'origin', 'main']);
    const other = path.join(root, 'other');
    execFileSync('git', ['clone', '-q', remote, other]);
    gitSync(other, ['-c', 'user.email=o@example.com', '-c', 'user.name=O', 'commit', '--allow-empty', '-m', 'theirs']);
    gitSync(other, ['push', '-q', 'origin', 'main']);
    const theirs = gitSync(other, ['rev-parse', 'HEAD']);
    gitSync(repo, ['commit', '--allow-empty', '-m', 'ours']);

    await expect(mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: 'origin', setUpstream: false }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('Git could not push') });
    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim()).toBe(theirs);
  });

  it('refuses when Main is on another branch, or the remote does not exist, and pushes nothing', async () => {
    const { root, repo, mainCommit } = await harness();
    await withRemote(root, repo);
    await expect(mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: 'gitlab', setUpstream: true }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('no remote called gitlab') });
    gitSync(repo, ['switch', '-q', '-c', 'feature/fix']);
    await expect(mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: 'origin', setUpstream: true }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('infra is on feature/fix, not main') });
  });

  it('fails loudly on an invalid request before touching Git', async () => {
    const { mainCommit } = await harness();
    await expect(mainCommit.push('Infra', { repository: 'infra', branch: '-f', remote: 'origin', setUpstream: true })).rejects.toMatchObject({ status: 400 });
    await expect(mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: '--force', setUpstream: true })).rejects.toMatchObject({ status: 400 });
    await expect(mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: 'origin' })).rejects.toMatchObject({ status: 400 });
    await expect(mainCommit.push('Infra', { repository: 'infra', branch: 'main', remote: 'origin', setUpstream: true, force: true })).rejects.toMatchObject({ status: 400 });
  });
});
