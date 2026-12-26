import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMerge } from '../src/merge.js';
import { planned } from '../test-support/board.js';
import { mergeRun } from '../test-support/merge.js';
import { git } from '../test-support/repo.js';

const KILLED = fileURLToPath(new URL('../test-support/killed-merge.mjs', import.meta.url));
let run;
afterEach(() => run?.close());

const FORM = { 'src/form/form.js': 'export const form = 1;\n' };
const killedAt = step => {
  const done = spawnSync(process.execPath, [KILLED, path.join(run.folder.root, 'crew'), run.runId, 'm1', step], { encoding: 'utf8', timeout: 30_000 });
  expect({ signal: done.signal, stderr: done.stderr }).toEqual({ signal: 'SIGKILL', stderr: '' });
};
/** The next program's merge queue over the same database. */
const next = () => createMerge({ inWorkflow: () => false, board: run.board, runId: run.runId, home: run.home, services: { env: async () => ({}) } });
const read = name => readFileSync(path.join(run.worktree, name), 'utf8');

async function recovered({ before }) {
  const merge = next();
  await merge.recover();
  expect(run.piece('P1').status).toBe(before);
  if (before === 'claimed') await merge.finish(run.who, { summary: 'built' });
  const tip = run.integration();
  expect(run.run()).toMatchObject({ integration_commit: tip, last_applied_tree: git(run.worktree, 'rev-parse', `${tip}^{tree}`) });
  expect(git(run.worktree, 'log', '--format=%s', `${run.commit}..${tip}`).split('\n').filter(line => line.startsWith('P1:'))).toHaveLength(1);
  expect(run.db.prepare("SELECT count(*) FROM events WHERE kind = 'merged' AND subject = 'P1'").pluck().get()).toBe(1);
  expect(run.piece('P1')).toMatchObject({ status: 'merged', claimed_by: null });
  expect(run.board.read(run.runId).units.map(unit => unit.done)).toEqual([1, 0]);
  expect(read('src/form/form.js')).toBe(FORM['src/form/form.js']);
  expect(read(run.planFile).match(/- \[x\] Add the form/g)).toHaveLength(1);
  expect(read(run.planFile)).toContain('- [ ] Check the password');
}

describe('a crew killed during a merge', () => {
  const started = async options => {
    run = await mergeRun(options);
    run.build('P1', FORM);
  };

  it('while the checks run: the piece goes back to its member', async () => {
    await started({ checks: ['test -f ../killed || { touch ../killed; kill -9 $PPID; }'] });
    killedAt('check');
    expect(run.piece('P1').status).toBe('merging');
    await recovered({ before: 'claimed' });
  });

  it('after the ref moved and before that was recorded: the ref goes back, and the piece is merged once', async () => {
    await started();
    killedAt('ref-moved');
    expect(run.integration()).not.toBe(run.commit);
    expect(run.run().integration_commit).toBe(run.commit);
    await recovered({ before: 'claimed' });
  });

  it.each(['recorded', 'applied', 'applied-recorded'])('at the step "%s": the work reaches the run worktree, once', async step => {
    await started();
    killedAt(step);
    await recovered({ before: 'merged' });
  });

  it.each(['recorded', 'applied-recorded'])('at the step "%s" with a plan Git ignores: the task is ticked once', async step => {
    await started({ planIgnored: true });
    killedAt(step);
    await recovered({ before: 'merged' });
  });

  it('while taking in the owner’s change: the change is taken in again and kept', async () => {
    await started();
    writeFileSync(path.join(run.worktree, 'owner.txt'), 'mine\n');
    killedAt('outside-ref-moved');
    const merge = next();
    await merge.recover();
    expect(run.integration()).toBe(run.commit);
    await expect(merge.finish(run.who, { summary: 'built' })).rejects.toThrow(/changed by someone else/);
    await merge.update(run.who);
    await merge.finish(run.who, { summary: 'built' });
    expect(read('owner.txt')).toBe('mine\n');
    expect(existsSync(path.join(run.worktree, 'src/form/form.js'))).toBe(true);
  });

  it('leaves a ref alone that something else moved, and says so', async () => {
    await started();
    const stray = git(run.worktree, 'commit-tree', `${run.commit}^{tree}`, '-m', 'stray');
    git(run.worktree, 'update-ref', run.ref, stray);
    await expect(next().recover()).rejects.toThrow(/was moved/);
    expect(run.integration()).toBe(stray);
  });
});
