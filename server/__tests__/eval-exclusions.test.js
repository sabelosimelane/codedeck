import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createTaskStore } from '../tasks/task-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createTaskChanges } from '../tasks/task-changes.js';
import { createTeamObservations } from '../pipelines/team-observations.js';
import { createMobileStore } from '../mobile-store.js';
import { createMobileDiscovery, runNeedsOwner } from '../mobile-integration.js';
import { createMobileNotifications } from '../mobile-notifications.js';

const taskId = () => '7a000001-0000-4000-8000-000000000000';
const runId = (n) => `a200000${n}-0000-4000-8000-000000000000`;

function changesSetup() {
  const db = new Database(':memory:');
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 19, 10, 0, tick++)).toISOString();
  const taskStore = createTaskStore(db, { now });
  const noteStore = createNoteStore(db, { now });
  const runs = [];
  const changes = createTaskChanges({ taskStore, noteStore, listRuns: () => runs });
  return { db, taskStore, noteStore, changes, runs };
}

describe('eval runs are left out of owner surfaces (Spec §8.9)', () => {
  it('Changes never names an eval run, even when it is the newest run of the task', () => {
    const { db, taskStore, noteStore, changes, runs } = changesSetup();
    const task = taskStore.create({
      id: taskId(), project: 'Demo', title: 'Task 1', titleSource: 'owner', folder: null,
      repository: 'demo', repositoryPath: null, worktreePath: '/tmp/worktrees/t-1',
      branch: 'task/t-1', baseBranch: 'main', baseCommit: 'a'.repeat(40),
    });
    const definition = { workflowName: 'Bug fix', notesDir: '.codedeck/runs/abcdef12', steps: [{ kind: 'setup', name: 'Setup' }, { kind: 'node', name: 'Fix' }] };
    runs.push({ id: runId(1), taskId: task.id, purpose: 'work', createdAt: '2026-11-19T09:00:00.000Z', definition });
    noteStore.add({ runId: runId(1), stepIndex: 1, stepName: 'Fix', attempt: 1, pass: 1, status: 'written', summary: 'The work summary', content: '# The work summary\nBody' });
    // An eval measurement of the same task, merged later: must not become the change's run.
    runs.push({ id: runId(2), taskId: task.id, purpose: 'eval', createdAt: '2026-11-19T10:00:00.000Z', definition });
    noteStore.add({ runId: runId(2), stepIndex: 1, stepName: 'Fix', attempt: 1, pass: 1, status: 'written', summary: 'Eval run note', content: '# Eval run note\nBody' });
    taskStore.setWorktreeState(task.id, taskStore.get(task.id).worktrees[0].id, { state: 'merged', mergedCommit: 'c'.repeat(40) });
    const listed = changes.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].summary).toBe('The work summary');
    db.close();
  });

  it('Improvement Loop observations never include an attributed eval run', () => {
    const db = new Database(':memory:');
    const evalRun = { id: runId(3), purpose: 'eval', project: 'Demo', status: 'complete', input: 'x', createdAt: '2026-11-20T09:00:00.000Z', updatedAt: '2026-11-20T09:05:00.000Z', finishedAt: '2026-11-20T09:05:00.000Z', definition: { workflowRevision: 1, workflowName: 'Repair', steps: [] } };
    const origin = { teamId: 't', teamName: 'Builders', teamRevision: 1, mixed: false, trialId: null, workload: 'key', configuration: [], attempts: [] };
    const service = createTeamObservations({
      db,
      runs: { attributedIds: () => [evalRun.id], attribution: () => origin, get: () => evalRun },
      teams: { list: () => [] },
      notes: createNoteStore(db),
      answers: createAnswerStore(db),
      reviews: createReviewStore(db),
      improvements: { outcomes: () => [], reviewDelivery: vi.fn() },
    });
    expect(service.observations()).toEqual([]);
    expect(service.cards()).toEqual([]);
    expect(() => service.detail(evalRun.id)).toThrow(expect.objectContaining({ status: 404 }));
    db.close();
  });

  it('phone pushes never treat an eval run as needing the owner', () => {
    const step = (sessionId) => ({ sessionId, priorSessionIds: [] });
    const runs = [
      { status: 'awaiting_approval', stopReason: null, currentStepIndex: 0, steps: [step('s-eval')], purpose: 'eval' },
      { status: 'awaiting_approval', stopReason: null, currentStepIndex: 0, steps: [step('s-work')], purpose: 'work' },
    ];
    expect(runNeedsOwner(runs, 's-eval')).toBe(false);
    expect(runNeedsOwner(runs, 's-work')).toBe(true);
  });

  it('still checks every run field before leaving an eval run out', () => {
    const refusedField = (call) => {
      try {
        call();
      } catch (error) {
        return error.errors?.map((entry) => entry.field).join(',') ?? null;
      }
      return null;
    };
    expect(refusedField(() =>
      runNeedsOwner([{ purpose: 'eval', stopReason: null, currentStepIndex: 0, steps: [] }], 's-eval'),
    )).toBe('runs[0].status');
    expect(refusedField(() =>
      runNeedsOwner(
        [{ purpose: 'measurement', status: 'awaiting_approval', stopReason: null, currentStepIndex: 0, steps: [{ sessionId: 's-1' }] }],
        's-1',
      ),
    )).toBe('runs[0].purpose');
  });

  it('does not send phone pushes for eval terminal transitions from discovery', async () => {
    const db = new Database(':memory:');
    const store = createMobileStore(db);
    const running = { status: 'running', stopReason: null, currentStepIndex: 0 };
    const runs = [
      { ...running, purpose: 'eval', steps: [{ sessionId: 'Demo-1', priorSessionIds: ['Demo-2'] }] },
      { ...running, purpose: 'work', steps: [{ sessionId: 'Demo-3', priorSessionIds: [] }] },
    ];
    const ids = ['Demo-1', 'Demo-2', 'Demo-3'];
    let time = 123;
    let needsInput = false;
    const discovery = createMobileDiscovery({
      store,
      sessions: new Map(),
      deletedSessionIds: new Set(),
      statusCache: {
        refreshSessionList: async () => ids,
        refreshSession: async () => ({ updatedAt: time, executionState: { executionStatus: 'running', needsInput } }),
      },
      loadProjects: () => [{ name: 'Demo' }],
      resolveHostRuntime: () => null,
      getReachability: () => ({ reachability: 'reachable' }),
      namingStore: { get: () => null },
      getSessionIncarnation: async id => store.ensureIncarnation(id),
      attention: { knows: () => true, observe: vi.fn() },
      describeState: () => ({ finished: false, muted: false, waiting: false, lastActivityAt: null }),
      getSessionActivity: async () => null,
      listPipelineRuns: () => runs,
      now: () => time,
    });
    const provider = { send: vi.fn(async () => 'sent') };
    const notifications = createMobileNotifications({
      db, instanceId: store.instanceId, listObservations: discovery.listObservations,
      listDevices: () => [{ installationId: 'phone', token: 'fixture-token', notificationsEnabled: true, permission: 'granted' }],
      invalidateToken: vi.fn(), provider, now: () => time, isDesktopActive: () => false,
    });
    try {
      await notifications.tick();
      needsInput = true;
      time++;
      await notifications.tick();
      expect(provider.send).toHaveBeenCalledTimes(1);
      const events = db.prepare('SELECT value FROM mobile_attention_events').all().map(row => JSON.parse(row.value));
      expect(events).toEqual([expect.objectContaining({ kind: 'input_requested', sessionId: 'Demo-3' })]);
      expect((await discovery.listSessions()).map(({ id }) => id)).toEqual(['Demo-3']);
    } finally {
      db.close();
    }
  });
});

it('excludes completed eval runs from Improvement Loop outcomes', async () => {
  const { createEvidence } = await import('../pipelines/improvement-evidence.js');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, current_step_index INTEGER, steps TEXT, purpose TEXT)`);
  const id = runId(4);
  const at = '2026-11-20T09:05:00.000Z';
  db.prepare('INSERT INTO pipeline_runs VALUES (?, ?, ?, 0, ?, ?)').run(id, 'complete', at, '[{"attempt":1}]', 'eval');
  const run = { id, purpose: 'eval', workflowId: runId(5), definition: { workflowRevision: 1, workflowName: 'Eval', progressFile: null, steps: [{ name: 'Develop' }] }, project: 'Demo', input: 'Measure', taskId: null, homePath: '/demo', createdAt: at, updatedAt: at, finishedAt: at, status: 'complete', steps: [{ elapsedMs: 1, sessionId: null, priorSessionIds: [], roundsCompleted: 0 }] };
  const list = { list: () => [] };
  const evidence = createEvidence({ db, runs: { get: () => run }, notes: list, answers: list, decisions: list, reviews: list, tasks: { get: () => null }, now: () => at });
  evidence.refresh();
  expect(evidence.outcomes()).toEqual([]);
  db.close();
});
