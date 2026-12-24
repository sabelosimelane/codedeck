import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanRun, forgetKept, pruneRuns } from '../src/clean.js';
import { mergeRun } from '../test-support/merge.js';
import { git, writeFiles } from '../test-support/repo.js';

let run;
afterEach(() => run?.close());
const home = () => path.join(run.folder.root, 'crew');
const refs = () => git(run.main, 'for-each-ref', '--format=%(refname)', 'refs/codedeck-crew').split('\n').filter(Boolean)
  .map(name => name.replace(`refs/codedeck-crew/${run.runId.slice(0, 8)}/`, ''));
const downs = [];
const services = { has: () => true, down: async (folder, { identity }) => { downs.push({ folder, identity }); } };
const clean = () => cleanRun({ db: run.db, home: home(), runId: run.runId, services });
const FORM = { 'src/form/form.js': 'export const form = 1;\n' };

describe('clean', () => {
  it('takes services down, removes the member worktree and the refs, and finishes the run', async () => {
    run = await mergeRun();
    run.build('P1', FORM);
    await run.finish();
    downs.length = 0;

    expect(await clean()).toEqual({ removed: [run.member], kept: [], remaining: [] });

    expect(downs).toEqual([{ folder: run.member, identity: { run: run.runId.slice(0, 8), member: 'm1' } }]);
    expect(existsSync(run.member)).toBe(false);
    expect(refs()).toEqual([]);
    expect(run.run().status).toBe('finished');
    expect(existsSync(path.join(run.worktree, 'src/form/form.js'))).toBe(true);
    // Every step can be repeated.
    expect(await clean()).toEqual({ removed: [], kept: [], remaining: [] });
  });

  it('keeps uncommitted work under a ref named after the piece held', async () => {
    run = await mergeRun();
    run.board.claim(run.who, { id: 'P1' });
    writeFiles(run.member, { 'src/form/half.js': 'half\n', 'README.md': 'changed\n' });

    const done = await clean();

    expect(done.kept).toEqual([`refs/codedeck-crew/${run.runId.slice(0, 8)}/kept/P1`]);
    expect(git(run.main, 'show', `${done.kept[0]}:src/form/half.js`)).toBe('half');
    expect(git(run.main, 'show', `${done.kept[0]}:README.md`)).toBe('changed');
    expect(existsSync(run.member)).toBe(false);
    expect(refs()).toEqual(['kept/P1']);
  });

  it('keeps the uncommitted work of a piece that was released', async () => {
    run = await mergeRun();
    run.board.claim(run.who, { id: 'P1' });
    writeFiles(run.member, { 'src/form/half.js': 'half\n' });
    run.board.release(run.who, { reason: 'not decided' });
    expect(existsSync(path.join(run.member, 'src/form/half.js'))).toBe(true);

    const done = await clean();

    expect(git(run.main, 'show', `${done.kept[0]}:src/form/half.js`)).toBe('half');
  });

  it('keeps committed work that was never merged, under the member when it holds no piece', async () => {
    run = await mergeRun();
    writeFiles(run.member, { 'x.txt': 'x\n' });
    git(run.member, 'add', '-A');
    git(run.member, 'commit', '-q', '--no-verify', '-m', 'unmerged');
    const head = git(run.member, 'rev-parse', 'HEAD');

    const done = await clean();

    expect(done.kept).toEqual([`refs/codedeck-crew/${run.runId.slice(0, 8)}/kept/m1`]);
    expect(git(run.main, 'rev-parse', done.kept[0])).toBe(head);
  });

  it('leaves a worktree Git refuses to remove, with the reason, and never forces it', async () => {
    run = await mergeRun();
    git(run.worktree, 'worktree', 'lock', '--reason', 'in use', run.member);

    const done = await clean();

    expect(done.removed).toEqual([]);
    expect(done.remaining).toEqual([{ folder: run.member, reason: expect.stringMatching(/locked/) }]);
    expect(existsSync(run.member)).toBe(true);
    git(run.worktree, 'worktree', 'unlock', run.member);
    expect((await clean()).removed).toEqual([run.member]);
  });

  it('keeps merged work that never reached the run worktree', async () => {
    run = await mergeRun();
    run.build('P1', FORM);
    const commit = git(run.member, 'rev-parse', 'HEAD');
    git(run.worktree, 'update-ref', run.ref, commit, run.commit);
    run.board.setRun(run.runId, { integration_commit: commit });

    const done = await clean();

    expect(done.kept).toContain(`refs/codedeck-crew/${run.runId.slice(0, 8)}/kept/integration`);
    expect(git(run.main, 'show', `${done.kept[0]}:src/form/form.js`)).toBe('export const form = 1;');
  });

  it('ends nothing of a crew that is running', async () => {
    run = await mergeRun();
    await expect(cleanRun({ db: run.db, home: home(), runId: run.runId, services, running: async () => true })).rejects.toThrow(/is running/);
    expect(existsSync(run.member)).toBe(true);
  });

  it('forgets kept work only after it was listed and agreed to', async () => {
    run = await mergeRun();
    writeFiles(run.member, { 'x.txt': 'x\n' });
    await clean();
    const asked = [];

    expect(await forgetKept({ db: run.db, runIds: [run.runId], confirm: async found => { asked.push(found); return false; } })).toEqual([]);
    expect(refs()).toEqual(['kept/m1']);
    const gone = await forgetKept({ db: run.db, runIds: [run.runId], confirm: async () => true });

    expect(asked).toEqual([[`refs/codedeck-crew/${run.runId.slice(0, 8)}/kept/m1`]]);
    expect(gone).toEqual(asked[0]);
    expect(refs()).toEqual([]);
  });
});

describe('prune', () => {
  it('cleans a run whose run worktree is gone, keeping its work, and leaves the others', async () => {
    run = await mergeRun();
    writeFiles(run.member, { 'x.txt': 'x\n' });
    expect(await pruneRuns({ db: run.db, home: home(), services })).toEqual([]);
    expect(existsSync(run.member)).toBe(true);
    rmSync(run.worktree, { recursive: true, force: true });

    const done = await pruneRuns({ db: run.db, home: home(), services });

    expect(done).toEqual([{ runId: run.runId, removed: [run.member], kept: [expect.stringMatching(/kept\/m1$/)], remaining: [] }]);
    expect(existsSync(run.member)).toBe(false);
    expect(await pruneRuns({ db: run.db, home: home(), services })).toEqual([]);
  });
});
