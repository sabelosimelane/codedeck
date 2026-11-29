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
  return { repo, mainCommit: createMainCommit({ repositories, execFile }) };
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
