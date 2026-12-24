import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createRunStore } from '../pipelines/run-store.js';
import { EVAL_WORKFLOW_ID, EVAL_WORKFLOW_NAME } from '../evals/eval-run.js';
import { createEvalPipeline } from '../evals/eval-pipeline.js';

const cleanups = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

function setup({ signal = 'CONTINUE', dialog = false, error = null, tookPrompt = true, withSetup = true } = {}) {
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  const repo = mkdtempSync(path.join(os.tmpdir(), 'eval-engine-'));
  cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  git('-c', 'user.email=eval@example.com', '-c', 'user.name=Eval', 'commit', '-qm', 'fixture', '--allow-empty');
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.codedeck/\n');
  const now = () => new Date(Date.UTC(2026, 10, 28, 12, 0, time++)).toISOString();
  let time = 0;
  const runStore = createRunStore(db, { now });
  const stopWork = vi.fn();
  const closeSession = vi.fn(async () => {});
  const startSession = vi.fn(async () => 'shop-' + startSession.mock.calls.length);
  const createWorktree = vi.fn(async () => { throw new Error('unexpected worktree creation'); });
  const listRunPlaces = vi.fn(async () => { throw new Error('unexpected project repository discovery'); });
  const listDirtyPaths = vi.fn(async () => ['seed.txt']);
  const answers = { list: () => [], add: vi.fn() };
  const createWorkflow = vi.fn(({ notify }) => {
    const setup = withSetup && createWorkflow.mock.calls.length === 1;
    let audit;
    return {
      readTimeoutsFrom() {},
      setAudit(fn) { audit = fn; },
      exportState: () => null,
      snapshot: () => ({ status: 'running', iteration: 1 }),
      signalIdentifier: () => 'eval-test-signal',
      start(args) {
        queueMicrotask(() => {
          audit('prompt_submitted', null);
          if (tookPrompt) audit('work_observed', null);
          if (!setup && error) {
            notify({ status: 'error', error });
          } else {
            const acceptedSignal = setup ? 'COMPLETE' : signal;
            audit('signal_accepted', acceptedSignal);
            const status = { COMPLETE: 'complete', CONTINUE: 'stopped', NEEDS_INPUT: 'needs_input' }[acceptedSignal];
            notify({ status, iteration: 1, limitReached: status === 'stopped', requestId: args.requestId });
          }
        });
      },
      stop: stopWork,
    };
  });
  const agent = { id: randomUUID(), name: 'Test agent', launchCommand: 'command codex', resetCommand: '/new' };
  const node = {
    kind: 'node', role: 'Tester', name: 'Tester', prompt: 'Make the check pass.', readOnly: false,
    approval: false, askOwner: true, repeat: { mode: 'once' }, agent,
  };
  const runId = randomUUID();
  const definition = {
    workflowId: EVAL_WORKFLOW_ID, workflowName: EVAL_WORKFLOW_NAME, workflowRevision: 1, agentsDecide: true,
    progressFile: null, notesDir: '.codedeck/runs/' + runId.slice(0, 8),
    steps: withSetup ? [{ ...node, role: '', name: 'Setup', kind: 'setup', askOwner: false, agent: { ...agent, id: randomUUID() } }, node] : [node],
  };
  const engine = createRunEngine({
    readAgentPluginsOff: () => [],
    runStore, now, createWorktree, startSession, listRunPlaces, listDirtyPaths,
    attachBackground: async () => ({ write() {}, release() {} }),
    classifyReadiness: () => dialog ? 'needs_input' : 'ready',
    readExecutionState: async () => ({ profile: { skillPrefix: '$' } }),
    readScreen: async () => ['[[CDW:eval-test-signal:NEEDS_INPUT]]'],
    readProgressCount: async () => null,
    decisionStore: { add: vi.fn(), list: () => [] },
    answerStore: answers,
    noteStore: { add: vi.fn(), lastContent: () => '', hasPass: () => false, latestByStep: () => new Map() },
    reviewStore: { add: vi.fn(), listSentBack: () => [] },
    phaseRoundStore: { append: vi.fn(), listByRun: () => [] },
    createWorkflow, terminalAvailable: async () => true, setTerminalMuted() {}, listWorktreeTerminals: () => [],
    restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {}, inspectTerminal: async () => ({}),
    terminalInFolder: async () => false, readinessPollMs: 1, launchEnterDelayMs: 1, dialogPollMs: 1,
    readTimeouts: () => ({ agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 }),
  });
  const pipeline = createEvalPipeline({ runStore, engine, closeSession });
  const input = { runId, purpose: 'eval', taskId: null, project: 'shop', homePath: path.dirname(repo),
    worktreePath: repo, definition, agent, effort: null };
  return { pipeline, input, runStore, repo, startSession, createWorktree, listRunPlaces, listDirtyPaths, closeSession, stopWork, answers };
}

it('uses the real engine and existing eval repository, measures only the node, and retains the actual CONTINUE signal', async () => {
  const env = setup();
  const handle = env.pipeline.startRun(env.input);
  await Promise.race([handle.stepStart, handle.waitSettled().then(() => {
    throw new Error('Measured step did not start: ' + env.runStore.get(handle.pipelineRunId).error);
  })]);
  const started = env.runStore.get(handle.pipelineRunId);
  expect(started.steps[0].status).toBe('complete');
  expect(started.steps[1].startedAt).not.toBeNull();
  const ending = await handle.waitSettled();
  const finished = env.runStore.get(handle.pipelineRunId);
  expect(finished, finished.error).toMatchObject({ purpose: 'eval', taskId: null, worktreeState: 'external', status: 'complete' });
  expect(finished.steps[0].elapsedMs).toBeGreaterThan(0);
  expect(ending).toMatchObject({ status: 'complete', signal: 'CONTINUE', activeMs: finished.steps[1].elapsedMs });
  expect(ending.activeMs).toBeGreaterThan(0);
  expect(env.createWorktree).not.toHaveBeenCalled();
  expect(env.listRunPlaces).not.toHaveBeenCalled();
  expect(env.startSession.mock.calls.every(([request]) => request.cwd === env.repo)).toBe(true);
  await env.pipeline.closeTerminals(handle.pipelineRunId);
  expect(env.closeSession.mock.calls).toEqual([['shop-1'], ['shop-2']]);
});

it('stops an owner-input pause without answering and keeps measured time', async () => {
  const env = setup({ signal: 'NEEDS_INPUT', withSetup: false });
  const handle = env.pipeline.startRun(env.input);
  expect(await handle.waitSettled()).toMatchObject({ askedOwner: true, dialog: false, signal: null, activeMs: expect.any(Number) });
  expect(env.runStore.get(handle.pipelineRunId).status).toBe('stopped');
  expect(env.answers.add).not.toHaveBeenCalled();
  expect(env.stopWork).toHaveBeenCalledOnce();
});

it.each([
  [{ dialog: true, withSetup: false }, { dialog: true }],
  [{ dialog: true, withSetup: true }, { setupFailed: true }],
  [{ error: 'The agent reached its usage limit during step Tester', withSetup: false }, { quotaRefused: true }],
  [{ error: 'The terminal closed.', tookPrompt: false, withSetup: false }, { promptTaken: false }],
  [{ error: 'The terminal closed.', tookPrompt: true, withSetup: false }, { promptTaken: true, stepFailed: true }],
])('classifies pipeline endings from engine state and audit events %#', async (options, verdict) => {
  const env = setup(options);
  const handle = env.pipeline.startRun(env.input);
  expect(await handle.waitSettled(), env.runStore.get(handle.pipelineRunId).error).toMatchObject(verdict);
  await env.pipeline.closeTerminals(handle.pipelineRunId);
});
