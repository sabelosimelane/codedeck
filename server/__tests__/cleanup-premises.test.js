import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { git, repository } from './helpers/group-fixture.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { remove } from '../pipelines/run-worktree.js';

let root, db;
afterEach(() => {
  if (db?.open) db.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

function checkout(state = 'present') {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cleanup-premise-')));
  const homePath = repository(path.join(root, 'app'));
  const worktreePath = path.join(root, 'worktrees', 'app-test');
  const worktreeBranch = 'workflow/test';
  git(homePath, ['worktree', 'add', '-qb', worktreeBranch, worktreePath]);
  const workflowId = 'a2d0b1c2-3456-4789-8abc-def012345678';
  const removeWorktree = vi.fn(run => remove({ ...run, execFile }));
  const pathExists = vi.fn(async target => existsSync(target));
  const startSession = vi.fn();
  const listAttachmentsAtRisk = vi.fn(async () => []);
  function open() {
    if (db?.open) db.close();
    db = new Database(path.join(root, 'runs.db'));
    const runStore = createRunStore(db);
    const createEngine = () => createRunEngine({
      runStore, removeWorktree, pathExists, listAttachmentsAtRisk, startSession,
      resolveHostTools: () => ({ pathExists, execFile }),
      createWorktree: vi.fn(), attachBackground: vi.fn(), createWorkflow: vi.fn(),
      classifyReadiness: vi.fn(), readExecutionState: vi.fn(), readScreen: vi.fn(), readProgressCount: vi.fn(),
      decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db), noteStore: createNoteStore(db),
      reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db),
      terminalAvailable: vi.fn(), setTerminalMuted: vi.fn(), listWorktreeTerminals: () => [],
      restartAgentTerminal: vi.fn(), typeIntoTerminal: vi.fn(), inspectTerminal: vi.fn(),
      terminalInFolder: vi.fn(), readTimeouts: vi.fn(), readAgentPluginsOff: () => [],
    });
    return { runStore, engine: createEngine(), createEngine };
  }
  const first = open();
  const { id } = first.runStore.create({
    requestId: 'req-1', workflowId, project: 'Demo', input: 'Build', status: 'pending', stopReason: null,
    currentStepIndex: 0, error: null, homePath, worktreePath, worktreeBranch,
    baseCommit: git(worktreePath, ['rev-parse', 'HEAD']), worktreeState: state,
    worktreeDetail: null, inputRequest: null, taskId: null, finishedAt: null,
    definition: {
      workflowId, workflowName: 'Feature', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null,
      steps: [{
        kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
        name: 'Develop', prompt: 'Implement', repeat: { mode: 'once' },
        agent: { id: 'c410a1b2-3456-4789-8abc-def012345678', name: 'codex', launchCommand: 'codex', resetCommand: '/clear' },
      }],
    },
    steps: [{ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0,
      detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 }],
  });
  first.runStore.update(id, { status: 'stopped', stopReason: 'user', finishedAt: new Date().toISOString() });
  return { ...first, id, open, homePath, worktreePath, worktreeBranch, removeWorktree, listAttachmentsAtRisk, startSession, pathExists };
}

// Stop exactly after Git succeeds and before SQLite can record the result.
// A path, branch and commit can all be reused by a different checkout.
async function loseAcknowledgement() {
  const ctx = checkout();
  const update = ctx.runStore.update.bind(ctx.runStore);
  vi.spyOn(ctx.runStore, 'update').mockImplementation((id, patch, options) => {
    if (patch.worktreeState === 'removed') throw new Error('lost acknowledgement');
    return update(id, patch, options);
  });
  await expect(ctx.engine.cleanup(ctx.id)).rejects.toThrow('lost acknowledgement');
  expect(existsSync(ctx.worktreePath)).toBe(false);
  return ctx;
}

it('reconciles a removed worktree after restart without a second Git removal', async () => {
  const ctx = await loseAcknowledgement();
  const { engine } = ctx.open();
  await engine.reconcileOnStartup();
  await expect(engine.cleanup(ctx.id)).resolves.toMatchObject({ status: 'stopped', worktreeState: 'removed' });
  await expect(engine.cleanup(ctx.id)).rejects.toMatchObject({ code: 'ACTION_REFUSED' });
  expect(ctx.removeWorktree).toHaveBeenCalledOnce();
});

it.each(['new branch', 'same branch'])('never removes or resumes a replacement checkout on the %s', async branch => {
  const ctx = await loseAcknowledgement();
  const name = branch === 'same branch' ? ctx.worktreeBranch : 'replacement';
  git(ctx.homePath, ['worktree', 'add', ...(branch === 'same branch' ? [ctx.worktreePath, name] : ['-b', name, ctx.worktreePath])]);
  for (let n = 0; n < 2; n++) {
    const { engine } = ctx.open();
    await engine.reconcileOnStartup();
    const result = await engine.cleanup(ctx.id);
    expect(existsSync(ctx.worktreePath)).toBe(true);
    expect(result.worktreeState).toBe('removal_blocked');
    expect(result.worktreeDetail).toMatch(/unconfirmed/i);
    await expect(engine.resume(ctx.id)).rejects.toMatchObject({ code: 'ACTION_REFUSED' });
  }
  git(ctx.homePath, ['worktree', 'move', ctx.worktreePath, path.join(root, 'moved')]);
  await expect(ctx.open().engine.cleanup(ctx.id)).resolves.toMatchObject({ worktreeState: 'removed' });
  expect(existsSync(path.join(root, 'moved'))).toBe(true);
  expect(ctx.startSession).not.toHaveBeenCalled();
  expect(ctx.removeWorktree).toHaveBeenCalledOnce();
  expect(ctx.listAttachmentsAtRisk).toHaveBeenCalledOnce();
});

it('keeps an uncertain removal blocked if the host cannot confirm absence', async () => {
  const ctx = await loseAcknowledgement();
  ctx.pathExists.mockRejectedValue(new Error('unreachable host'));
  const { engine, runStore } = ctx.open();
  await expect(engine.cleanup(ctx.id)).rejects.toThrow('unreachable host');
  expect(runStore.get(ctx.id).worktreeState).toBe('removal_blocked');
  expect(ctx.removeWorktree).toHaveBeenCalledOnce();
});

it('rejects an invalid presence result before reconciling removal', async () => {
  const ctx = await loseAcknowledgement();
  ctx.pathExists.mockResolvedValue(null);
  const { engine, runStore } = ctx.open();
  await expect(engine.cleanup(ctx.id)).rejects.toThrow(/pathExists/);
  expect(runStore.get(ctx.id).worktreeState).toBe('removal_blocked');
  expect(ctx.removeWorktree).toHaveBeenCalledOnce();
});

it('a second coordinator that checked the same revision cannot repeat removal', async () => {
  const ctx = checkout();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  ctx.listAttachmentsAtRisk.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return [];
  });
  const delayed = ctx.engine.cleanup(ctx.id);
  await entered.promise;
  try {
    await expect(ctx.createEngine().cleanup(ctx.id)).resolves.toMatchObject({ worktreeState: 'removed' });
  } finally {
    release.resolve();
  }
  await expect(delayed).rejects.toMatchObject({ code: 'ACTION_REFUSED' });
  expect(ctx.removeWorktree).toHaveBeenCalledOnce();
  expect(ctx.runStore.get(ctx.id).worktreeState).toBe('removed');
});

it('permits another cleanup after a definite Git refusal', async () => {
  const ctx = checkout();
  ctx.removeWorktree.mockResolvedValueOnce({ ok: false, detail: 'dirty checkout' });
  await expect(ctx.engine.cleanup(ctx.id)).resolves.toMatchObject({ worktreeState: 'removal_blocked', worktreeDetail: 'dirty checkout' });
  await expect(ctx.open().engine.cleanup(ctx.id)).resolves.toMatchObject({ worktreeState: 'removed' });
  expect(ctx.removeWorktree).toHaveBeenCalledTimes(2);
});

it('releases an external checkout without attempting removal', async () => {
  const ctx = checkout('external');
  await expect(ctx.engine.cleanup(ctx.id)).resolves.toMatchObject({ worktreeState: 'released' });
  expect(ctx.removeWorktree).not.toHaveBeenCalled();
  expect(existsSync(ctx.worktreePath)).toBe(true);
});

it.each([null, { ok: 'yes' }, { ok: false }, { ok: false, detail: ' ' }])(
  'keeps the reservation on malformed removal acknowledgements %#', async result => {
    const ctx = checkout();
    ctx.removeWorktree.mockResolvedValueOnce(result);
    await expect(ctx.engine.cleanup(ctx.id)).rejects.toThrow(/cleanup.*(ok|detail)/);
    expect((await ctx.open().engine.cleanup(ctx.id)).worktreeDetail).toMatch(/unconfirmed/i);
    expect(ctx.removeWorktree).toHaveBeenCalledOnce();
  });

it.each([{ code: 'ETIMEDOUT' }, { code: 'HOST_UNREACHABLE' }, { code: 255 }, {}, { code: 1, killed: true }, { signal: 'SIGTERM' }])(
  'preserves uncertainty on lost Git transport %j', async attributes => {
  const ctx = checkout();
  const failure = Object.assign(new Error('lost transport'), attributes);
  const lost = vi.fn((cmd, args, options, callback) => callback(failure));
  ctx.removeWorktree.mockImplementationOnce(run => remove({ ...run, execFile: lost }));
  await expect(ctx.engine.cleanup(ctx.id)).rejects.toThrow(/cleanup.*unconfirmed/);
  expect((await ctx.open().engine.cleanup(ctx.id)).worktreeDetail).toMatch(/unconfirmed/i);
  expect(lost).toHaveBeenCalledOnce();
  expect(ctx.removeWorktree).toHaveBeenCalledOnce();
});
