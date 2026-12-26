import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { readRows } from '../src/board/rows.js';
import { effortPage } from '../src/effort.js';
import { createMerge } from '../src/merge.js';
import { mergeRun } from '../test-support/merge.js';
import { git } from '../test-support/repo.js';

const killedMerge = fileURLToPath(new URL('../test-support/killed-merge.mjs', import.meta.url));
const workflowRunId = '00000000-0000-4000-8000-000000000028';
const link = attempt => ({ workflowRunId, stepIndex: 2, attempt });
const report = { summary: 'built', tested: 'node --test form.test.js | 1 passed' };
const result = { outcome: 'ok', exitCode: 0, conversationId: 'session', tokens: { input: 13, output: 4 }, costUsd: 0.25,
  totals: { tokens: false, cost: false } };
let run;
afterEach(() => { run?.close(); run = undefined; });

const effort = () => effortPage(run.home, { page: 0, size: 10, direction: 'asc', crewRunId: null, workflowRunId }).data;
const read = name => readFileSync(path.join(run.worktree, name), 'utf8');

it.each(['ref-moved', 'recorded', 'applied', 'applied-recorded'])(
  'linked recovery at %s keeps one integration and charges each turn to its own attempt', async cut => {
    run = await mergeRun({ inWorkflow: () => true, checks: ['echo broad >> ../checks'] });
    const { board, runId, home, who, db } = run;
    const checks = path.join(run.folder.root, 'checks');
    run.build('P1', { 'src/form/form.js': 'export const form = true;\n' });
    const first = board.startTurn(runId, who.memberId, link(1));
    const child = spawnSync(process.execPath, [killedMerge, home, runId, who.memberId, cut, report.tested], { encoding: 'utf8', timeout: 30000 });
    expect({ signal: child.signal, stderr: child.stderr }).toEqual({ signal: 'SIGKILL', stderr: '' });
    expect(existsSync(checks)).toBe(false);
    const unrecorded = cut === 'ref-moved';
    expect(run.integration()).not.toBe(run.commit);
    expect(run.run().integration_commit).toBe(unrecorded ? run.commit : run.integration());
    expect(effort()).toMatchObject([{ ...link(1), unresolved: 1, closed: 0 }]);

    // Repeat adoption before resuming. Only submissions lost before SQLite committed
    // need another finish. Accepted work must keep its original evidence.
    for (let adoption = 0; adoption < 2; adoption++) {
      board.endUnfinishedTurns(runId);
      const queue = createMerge({ board, runId, home, inWorkflow: () => true, services: { env: async () => ({}) } });
      await queue.recover();
      expect(run.piece('P1').status).toBe(unrecorded ? 'claimed' : 'merged');
      expect(run.integration()).toBe(run.run().integration_commit);
    }
    const second = board.startTurn(runId, who.memberId, link(2));
    expect(() => board.endTurn(runId, who.memberId, first, result)).toThrow(/not open/);
    if (unrecorded) await run.merge.finish(who, report);
    board.endTurn(runId, who.memberId, second, result);
    await run.merge.recover();
    await expect(run.merge.finalCheck(who)).resolves.toEqual({ deferred: true });
    expect(existsSync(checks)).toBe(false);
    expect(run.piece('P1')).toMatchObject({ status: 'merged', claimed_by: null, summary: expect.stringContaining(report.tested) });
    expect(readRows(db, 'events', { kind: 'merged', subject: 'P1' })).toHaveLength(1);
    expect(git(run.worktree, 'rev-list', '--count', '--first-parent', run.commit + '..' + run.integration())).toBe('1');
    expect(read('src/form/form.js')).toBe('export const form = true;\n');
    expect(read('started.txt')).toBe('by the owner\n');
    expect(read(run.planFile).match(/- \[x\] Add the form/g)).toHaveLength(1);
    expect(effort()).toMatchObject([
      { ...link(1), memberId: 'm1', stopped: 1, unresolved: 0, closed: 1, tokens: null, costUsd: null },
      { ...link(2), memberId: 'm1', stopped: 0, unresolved: 0, closed: 1, tokens: 17, costUsd: 0.25 },
    ]);
    // Prove the broad check marker is observable when standalone checks run.
    const standalone = createMerge({ board, runId, home, inWorkflow: () => false, services: { env: async () => ({}) } });
    await standalone.check(who);
    expect(readFileSync(checks, 'utf8')).toBe('broad\n');
  },
);
