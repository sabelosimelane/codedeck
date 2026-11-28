import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeManifest } from '../../shared/eval-cases.mjs';
import { buildCaseFiles } from '../evals/case-files.js';
import { createEvalCaseStore } from '../evals/case-store.js';
import { createEvalRunStore } from '../evals/run-store.js';
import { createEvalBatchService } from '../evals/batch-service.js';
import { createEvalQueue } from '../evals/eval-queue.js';

const cleanups = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

async function setup({ script = () => 'printf 2 > value.txt', replayWorking = () => false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'eval-queue-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'project');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', home);
  const commit = (message, value) => {
    writeFileSync(path.join(home, 'value.txt'), value);
    git('-C', home, 'add', 'value.txt');
    git('-C', home, '-c', 'user.name=Eval', '-c', 'user.email=eval@example.com', 'commit', '-qm', message);
    return git('-C', home, 'rev-parse', 'HEAD');
  };
  const sourceCommit = commit('source', '1');
  const solution = commit('solution', '2');
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  const runStore = createEvalRunStore(db, { now: () => '2026-11-28T12:00:00.000Z' });
  const caseStore = createEvalCaseStore(db, { now: () => '2026-11-28T12:00:00.000Z' });
  const casesRoot = path.join(root, 'cases');
  const workRoot = path.join(root, 'work');
  const agent = { id: randomUUID(), revision: 1, name: 'Eval agent', launchCommand: 'command codex --model fixture', resetCommand: '/new' };
  const agentStore = { get: () => agent, list: () => [agent] };
  for (const role of ['Developer', 'Tester']) {
    for (const n of [1, 2, 3]) {
      const value = {
        sourceCommit, seed: null, seedCommitted: false, solution: { from: sourceCommit, to: solution },
        prompt: role + n, readOnly: false, progressFile: null, notes: [], setup: false,
        checks: [{ id: 'value', label: 'Value is 2', command: 'test "$(cat value.txt)" = 2', patch: false,
          expect: 'pass', before: 'fail', required: true, timeoutSec: 5 }],
        checkPatches: {}, ticks: [], signal: 'COMPLETE', hidden: { commit: solution, paths: [] }, referenceSec: 1, timeLimitSec: 60,
      };
      const row = caseStore.create({ name: role + n, role, kind: 'developer', project: 'shop', repository: 'project', manifest: normalizeManifest(value) });
      await buildCaseFiles({ checkoutPath: home, value, casesRoot, caseId: row.id });
      caseStore.setValidation(row.id, { revision: 1, validation: {
        revision: 1, at: '2026-11-28T12:00:00.000Z', passed: true, before: [], after: [], problems: [],
      } });
    }
  }
  const calls = { starts: [], closes: [], stops: [], errors: [], working: 0, maximumWorking: 0 };
  const pipeline = {
    async startRun(input) {
      const pipelineRunId = randomUUID();
      calls.starts.push(input);
      calls.maximumWorking = Math.max(calls.maximumWorking, ++calls.working);
      let resolve;
      let reject;
      const ending = new Promise((settle, fail) => { resolve = settle; reject = fail; });
      const stop = async () => {
        calls.stops.push(pipelineRunId);
        resolve({ status: 'stopped', activeMs: 17 });
      };
      const command = script(input, calls.starts.length);
      if (command === 'dialog') resolve({ status: 'error', dialog: true, activeMs: 12 });
      else if (command === 'broken') reject(new Error('Lost the terminal controller'));
      else if (command !== 'hold') {
        execFileSync('sh', ['-c', command], { cwd: input.worktreePath });
        resolve({ status: 'complete', signal: 'COMPLETE', activeMs: 100 + calls.starts.length });
      }
      return { pipelineRunId, stop, waitSettled: () => ending };
    },
    async closeTerminals(id) {
      calls.closes.push(id);
      if (calls.working) calls.working--;
    },
    async interruptRun(id) {
      calls.stops.push(id);
      calls.closes.push(id);
    },
  };
  const batches = createEvalBatchService({ runStore, caseStore, agentStore, casesRoot, workRoot, stopActive: (id) => queue.stopActive(id) });
  const queue = createEvalQueue({
    runStore, batches, pipeline, resolveCheckout: () => home, replayWorking,
    onError: (error) => calls.errors.push(error),
  });
  return { db, runStore, caseStore, casesRoot, workRoot, batches, queue, pipeline, calls, agent,
    start: (roles = ['Developer']) => batches.start({ roles, effort: null, agentId: agent.id }) };
}

it('runs the oldest batch case by case through a scripted terminal, one at a time, and skips third slots once two agree', async () => {
  const env = await setup({ script: (input) => input.definition.steps[0].prompt === 'Developer2' ? ':' : 'printf 2 > value.txt' });
  const [first, second] = env.start(['Developer', 'Tester']);
  await env.queue.tick();
  expect(env.calls.maximumWorking).toBe(1);
  expect(env.calls.starts.map((input) => input.definition.steps[0].prompt)).toEqual(
    [first, second].flatMap((batch) => batch.cases.flatMap(({ name }) => [name, name])),
  );
  for (const [batch, expected] of [[first, 'failed'], [second, 'qualified']]) {
    const done = env.runStore.getBatch(batch.id);
    expect(done).toMatchObject({ state: 'done', finishedAt: expect.any(String) });
    const rows = env.runStore.listRuns({ batchId: batch.id });
    expect(rows).toHaveLength(9);
    expect(rows.filter(({ ordinal }) => ordinal === 3)).toHaveLength(3);
    for (const { caseId } of batch.cases) expect(rows.find((row) => row.caseId === caseId && row.ordinal === 3))
      .toMatchObject({ state: 'cancelled', reason: 'cancelled', startedAt: null, pipelineRunId: null });
    expect(rows.filter(({ state }) => state === 'failed')).toHaveLength(expected === 'failed' ? 2 : 0);
    expect(env.batches.qualifications({ role: batch.role })[0]).toMatchObject({ qualification: expected, batchId: batch.id });
  }
  expect(env.calls.closes).toHaveLength(12);
});

it('retries a double dialog for the same ordinal once and leaves that slot without a result', async () => {
  const env = await setup({ script: (input, n) => n <= 2 ? 'dialog' : n === 3 ? ':' : 'printf 2 > value.txt' });
  const [batch] = env.start();
  await env.queue.tick();
  const runs = env.runStore.listRuns({ batchId: batch.id }).filter((row) => row.caseId === batch.cases[0].caseId);
  const original = runs.find((row) => row.ordinal === 1 && row.retryOf === null);
  const retry = runs.find((row) => row.retryOf === original.id);
  expect(runs).toHaveLength(4);
  expect(original).toMatchObject({ state: 'error', reason: 'agent_dialog', results: null });
  expect(retry).toMatchObject({ ordinal: 1, state: 'error', reason: 'agent_dialog', results: null });
  expect(runs.filter((row) => row.ordinal > 1).map((row) => row.state)).toEqual(['failed', 'passed']);
  expect(env.batches.view(env.runStore.getBatch(batch.id))).toMatchObject({ state: 'done',
    cases: [{ result: 'incomplete', errorRuns: 2, passedRuns: 1, failedRuns: 1 }, { result: 'passed' }, { result: 'passed' }],
  });
  expect(env.batches.qualifications({ role: batch.role })[0].qualification).toBe('incomplete');
});

it('stops a working terminal on cancellation and preserves previously finished results', async () => {
  const env = await setup({ script: (_input, n) => n === 1 ? 'printf 2 > value.txt' : 'hold' });
  const [batch] = env.start();
  const running = env.queue.tick();
  await vi.waitFor(() => expect(env.calls.starts).toHaveLength(2));
  const before = env.runStore.listRuns({ batchId: batch.id });
  const work = before.find(({ state }) => state === 'running');
  const passed = before.find(({ state }) => state === 'passed');
  await expect(env.batches.cancel(batch.id)).resolves.toMatchObject({ state: 'cancelled' });
  await running;
  expect(env.calls.stops).toEqual([work.pipelineRunId]);
  expect(env.calls.closes).toContain(work.pipelineRunId);
  expect(env.runStore.getRun(passed.id)).toEqual(passed);
  expect(env.runStore.listRuns({ batchId: batch.id }).filter(({ id }) => id !== passed.id).every(({ state, reason }) =>
    state === 'cancelled' && reason === 'cancelled')).toBe(true);
  expect(env.calls.starts).toHaveLength(2);
});

it.each(['running', 'scoring'])('recovers %s as interrupted, closes the old pipeline and continues through one retry', async (state) => {
  const env = await setup();
  const [batch] = env.start();
  const original = env.runStore.listRuns({ batchId: batch.id }).find((run) => run.ordinal === 1 && run.caseId === batch.cases[0].caseId);
  const pipelineRunId = randomUUID();
  env.runStore.updateBatch(batch.id, 'running');
  env.runStore.updateRun(original.id, { state, pipelineRunId });
  await env.queue.recover();
  await env.queue.tick();
  expect(env.calls.stops).toContain(pipelineRunId);
  expect(env.runStore.getRun(original.id)).toMatchObject({ state: 'error', reason: 'interrupted' });
  const retries = env.runStore.listRuns({ batchId: batch.id }).filter((run) => run.retryOf === original.id);
  expect(retries).toEqual([expect.objectContaining({ ordinal: 1, state: 'passed' })]);
  expect(env.runStore.getBatch(batch.id).state).toBe('done');
});

it('waits for a working replay and holds the replay gate while an eval is working', async () => {
  let replay = true;
  const env = await setup({ replayWorking: () => replay, script: () => 'hold' });
  const [batch] = env.start();
  await env.queue.tick();
  expect(env.calls.starts).toHaveLength(0);
  expect(env.queue.isWorking()).toBe(false);
  replay = false;
  const running = env.queue.tick();
  await vi.waitFor(() => expect(env.calls.starts).toHaveLength(1));
  expect(env.queue.isWorking()).toBe(true);
  await env.batches.cancel(batch.id);
  await running;
  expect(env.queue.isWorking()).toBe(false);
});

it('uses the frozen files, revision and agent even when an input changes after queuing', async () => {
  const env = await setup();
  const [batch] = env.start();
  const row = env.caseStore.get(batch.cases[0].caseId);
  env.caseStore.update(row.id, { name: 'Changed', revision: row.revision, manifest: { ...row.manifest, prompt: 'Changed' } });
  rmSync(path.join(env.casesRoot, row.id), { recursive: true });
  env.agent.revision++;
  env.agent.launchCommand = 'command codex --model changed';
  await env.queue.tick();
  expect(env.calls.starts[0]).toMatchObject({
    agent: { launchCommand: 'command codex --model fixture' }, definition: { steps: [{ prompt: row.manifest.prompt }] },
  });
  expect(env.runStore.listRuns({ batchId: batch.id }).filter(({ caseId }) => caseId === row.id).map(({ state, caseRevision }) => [state, caseRevision]))
    .toEqual([['passed', 1], ['passed', 1], ['cancelled', 1]]);
});

it('finishes cancellation after a restart between the database update and stopping the pipeline', async () => {
  const env = await setup();
  const [cancelled, remaining] = env.start(['Developer', 'Tester']);
  const oldRun = env.runStore.listRuns({ batchId: cancelled.id }).find((run) => run.ordinal === 1);
  env.runStore.updateBatch(cancelled.id, 'running');
  env.runStore.updateRun(oldRun.id, { state: 'running' });
  await env.batches.cancel(cancelled.id);
  expect(env.calls.stops).toEqual([]);
  await env.queue.recover();
  expect(env.calls.stops).toEqual([oldRun.id]);
  expect(env.calls.closes).toEqual([oldRun.id]);
  expect(env.runStore.getRun(oldRun.id)).toMatchObject({ state: 'cancelled', reason: 'cancelled' });
  expect(env.runStore.listRuns({ batchId: cancelled.id }).some((run) => run.retryOf !== null)).toBe(false);
  await env.queue.tick();
  expect(env.runStore.getBatch(remaining.id).state).toBe('done');
});

it('makes unreadable ready cases fail as case_unreadable without withholding the remaining cases', async () => {
  const env = await setup();
  const missing = env.caseStore.list().find((row) => row.role === 'Developer');
  rmSync(path.join(env.casesRoot, missing.id), { recursive: true });
  const [batch] = env.start();
  await env.queue.tick();
  expect(env.runStore.getBatch(batch.id).state).toBe('done');
  const runs = env.runStore.listRuns({ batchId: batch.id });
  const unreadable = runs.filter((run) => run.caseId === missing.id);
  expect(unreadable).toHaveLength(6);
  expect(unreadable.filter(({ retryOf }) => retryOf !== null)).toHaveLength(3);
  expect(unreadable.every(({ state, reason, results, pipelineRunId }) =>
    state === 'error' && reason === 'case_unreadable' && results === null && pipelineRunId === null)).toBe(true);
  expect(env.calls.starts).toHaveLength(4);
  expect(env.batches.qualifications({ role: batch.role })[0].qualification).toBe('incomplete');
});

it('marks a run interrupted and carries the queue on when its old terminal cannot be closed', async () => {
  const env = await setup();
  const [first, second] = env.start(['Developer', 'Tester']);
  const original = env.runStore.listRuns({ batchId: first.id }).find((run) => run.ordinal === 1);
  const pipelineRunId = randomUUID();
  env.runStore.updateBatch(first.id, 'running');
  env.runStore.updateRun(original.id, { state: 'running', pipelineRunId });
  env.pipeline.interruptRun = async () => { throw new Error('Lost the terminal host'); };
  await env.queue.recover();
  expect(env.calls.errors.map(({ message }) => message)).toEqual(['Lost the terminal host']);
  expect(env.runStore.getRun(original.id)).toMatchObject({ state: 'error', reason: 'interrupted' });
  expect(env.runStore.listRuns({ batchId: first.id }).filter((run) => run.retryOf === original.id))
    .toEqual([expect.objectContaining({ ordinal: 1, state: 'queued' })]);
  await env.queue.tick();
  expect(env.runStore.getBatch(first.id).state).toBe('done');
  expect(env.runStore.getBatch(second.id).state).toBe('done');
});

it('closes a pipeline whose settlement rejects before retrying the interrupted run', async () => {
  const env = await setup({ script: (_input, n) => n === 1 ? 'broken' : 'printf 2 > value.txt' });
  const [batch] = env.start();
  await env.queue.tick();
  const runs = env.runStore.listRuns({ batchId: batch.id });
  const interrupted = runs.find((run) => run.reason === 'interrupted');
  expect(interrupted).toMatchObject({ state: 'error', results: null, pipelineRunId: expect.any(String) });
  expect(env.calls.stops).toContain(interrupted.pipelineRunId);
  expect(env.calls.closes).toContain(interrupted.pipelineRunId);
  expect(env.calls.maximumWorking).toBe(1);
  expect(runs.filter((run) => run.retryOf === interrupted.id)).toEqual([expect.objectContaining({ state: 'passed' })]);
});
