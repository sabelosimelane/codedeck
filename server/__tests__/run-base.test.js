import { execFile } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRunBase } from '../pipelines/run-base.js';
import { git, groupFixture } from './helpers/group-fixture.js';

const BRANCH = 'task/replies';

/** A task's worktree of `backend`, started from its `main`, and ways to change either side. */
function setup() {
  const { backend: main, group } = groupFixture();
  const task = path.join(group, 'worktrees', 'backend-replies');
  git(main, ['worktree', 'add', '-q', '-b', BRANCH, task, 'main']);
  const head = cwd => git(cwd, ['rev-parse', 'HEAD']);
  const baseCommit = head(main);
  const commit = (cwd, file) => {
    writeFileSync(path.join(cwd, file), `${file}\n`);
    git(cwd, ['add', file]);
    git(cwd, ['commit', '-q', '-m', `add ${file}`]);
    return head(cwd);
  };
  const find = (over = {}) => findRunBase({ worktreePath: task, branch: BRANCH, baseBranch: 'main', baseCommit, execFile, ...over });
  return { main, task, baseCommit, commit, find };
}

describe('the commit a run counts its changes from', { timeout: 30_000 }, () => {
  it('is the recorded one while the task has not taken in its base branch', async () => {
    const { main, task, baseCommit, commit, find } = setup();
    expect(await find()).toBe(baseCommit);
    commit(main, 'upstream.js');
    commit(task, 'own.js');
    expect(await find()).toBe(baseCommit);
  });

  it('is the newest base branch commit the task took in by a fast-forward, a merge or a rebase', async () => {
    const forwarded = setup();
    const first = forwarded.commit(forwarded.main, 'upstream.js');
    writeFileSync(path.join(forwarded.task, 'uncommitted.js'), 'work\n');
    git(forwarded.task, ['merge', '-q', '--ff-only', 'main']);
    forwarded.commit(forwarded.main, 'later.js');
    expect(await forwarded.find()).toBe(first);

    for (const take of [['merge', '-q', '--no-edit', 'main'], ['rebase', '-q', 'main']]) {
      const { main, task, commit, find } = setup();
      commit(task, 'own.js');
      const taken = commit(main, 'upstream.js');
      git(task, take);
      expect(await find()).toBe(taken);
    }
  });

  // Counting from a commit made in the task would leave its work out of the review and of the closing checks.
  it('never passes a commit made in the task, also when the owner landed it by hand', async () => {
    const forwarded = setup();
    forwarded.commit(forwarded.task, 'own.js');
    git(forwarded.main, ['merge', '-q', '--ff-only', BRANCH]);
    expect(await forwarded.find()).toBe(forwarded.baseCommit);

    const merged = setup();
    merged.commit(merged.task, 'own.js');
    git(merged.main, ['merge', '-q', '--no-ff', '--no-edit', BRANCH]);
    git(merged.task, ['merge', '-q', '--ff-only', 'main']);
    expect(await merged.find()).toBe(merged.baseCommit);

    for (const take of [['rebase', '-q', 'main'], ['pull', '-q', '--rebase', '.', 'main']]) {
      const rebased = setup();
      rebased.commit(rebased.task, 'own.js');
      rebased.commit(rebased.main, 'upstream.js');
      git(rebased.task, take);
      git(rebased.main, ['merge', '-q', '--ff-only', BRANCH]);
      expect(await rebased.find()).toBe(rebased.baseCommit);
    }
  });

  it('is the recorded one when nothing says which commits were made in the task', async () => {
    const { main, task, baseCommit, commit, find } = setup();
    commit(main, 'upstream.js');
    git(task, ['merge', '-q', '--ff-only', 'main']);
    rmSync(git(task, ['rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD']));
    expect(await find()).toBe(baseCommit);
  });

  it('is the recorded one without a base branch, and when Git no longer has the branch or the folder', async () => {
    const { main, task, baseCommit, commit, find } = setup();
    commit(main, 'upstream.js');
    git(task, ['merge', '-q', '--ff-only', 'main']);
    expect(await find({ baseBranch: null })).toBe(baseCommit);
    expect(await find({ baseBranch: BRANCH })).toBe(baseCommit);
    expect(await find({ baseBranch: 'gone' })).toBe(baseCommit);
    expect(await find({ worktreePath: `${task}-gone` })).toBe(baseCommit);
  });

  it('passes on a failure that is not an answer of Git', async () => {
    const { find } = setup();
    const lost = Object.assign(new Error('Connection closed'), { code: 255 });
    await expect(find({ execFile: (_file, _args, _options, done) => done(lost) })).rejects.toThrow('Connection closed');
    await expect(find({ execFile: (_file, _args, _options, done) => done(null, 'nonsense\n', '') })).rejects.toThrow('commit id');
  });

  it.each([
    ['worktreePath', 'relative'], ['branch', ''], ['baseBranch', undefined], ['baseBranch', ''], ['baseCommit', 'main'], ['execFile', null],
  ])('refuses %s %s', async (field, value) => {
    const fields = { worktreePath: '/srv/app', branch: BRANCH, baseBranch: 'main', baseCommit: 'a'.repeat(40), execFile, [field]: value };
    await expect(findRunBase(fields)).rejects.toThrow(field);
  });
});
