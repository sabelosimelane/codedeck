import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunProgressReader } from '../pipelines/run-progress.js';
import { createRunViewBuilder } from '../pipelines/run-view.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { parseRun } from '../../client/src/utils/pipelineRunRecords.js';

const workflowId = '22222222-2222-4222-8222-222222222222';
const runId = '11111111-1111-4111-8111-111111111111';
const evaluationId = '44444444-4444-4444-8444-444444444444';
const createdAt = '2026-11-13T12:00:00.000Z';
const restartedAt = '2026-11-13T12:01:00.000Z';
const completedAt = '2026-11-13T12:02:00.000Z';
const node = {
  name: 'Develop', role: 'Developer', prompt: 'Update the sample',
  readOnly: false, approval: false, askOwner: false, repeat: { mode: 'once' },
};
const definition = {
  workflowId, workflowName: 'Sample workflow', workflowRevision: 3,
  agentsDecide: false, progressFile: null, notesDir: null,
  steps: [{ ...node, kind: 'node', agent: {
    id: '33333333-3333-4333-8333-333333333333', name: 'Sample agent',
    launchCommand: 'codex', resetCommand: '/clear',
  } }],
};
const launchingStep = {
  status: 'launching', sessionId: null, priorSessionIds: [], attempt: 1,
  iteration: 1, roundsCompleted: 0, detail: null, startedAt: createdAt,
  finishedAt: null, elapsedMs: 0,
};

function seedLegacyRows(db) {
  // Record shape from e40b943a, before Adaptive journals existed.
  db.exec(`
    CREATE TABLE pipeline_runs (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, workflow_id TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'work', project TEXT NOT NULL, input TEXT NOT NULL,
      status TEXT NOT NULL, stop_reason TEXT, current_step_index INTEGER NOT NULL, error TEXT,
      definition TEXT NOT NULL, steps TEXT NOT NULL, home_path TEXT NOT NULL,
      worktree_path TEXT NOT NULL, worktree_branch TEXT NOT NULL, base_commit TEXT,
      worktree_state TEXT NOT NULL, worktree_detail TEXT, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, finished_at TEXT, input_request TEXT, task_id TEXT,
      attachments TEXT NOT NULL DEFAULT '[]', workflow_state TEXT, host TEXT NOT NULL DEFAULT 'local'
    );
    CREATE TABLE pipeline_workflows (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, nodes TEXT NOT NULL, revision INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, agents_decide INTEGER NOT NULL DEFAULT 0,
      progress_file TEXT, kind TEXT NOT NULL DEFAULT 'other', description TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL DEFAULT 'local', source_id TEXT, source_version INTEGER,
      source_base TEXT, source_updated_at TEXT
    );
  `);
  db.prepare(`INSERT INTO pipeline_workflows (id, name, nodes, revision, created_at, updated_at)
    VALUES (?, ?, ?, 3, ?, ?)`).run(workflowId, definition.workflowName, JSON.stringify([node]), createdAt, createdAt);
  db.prepare(`INSERT INTO pipeline_runs (
    id, request_id, workflow_id, project, input, status, current_step_index, definition, steps,
    home_path, worktree_path, worktree_branch, base_commit, worktree_state, created_at, updated_at
  ) VALUES (?, 'sample-request', ?, 'Sample', '', 'running', 0, ?, ?,
    '/sample/home', '/sample/worktree', 'codedeck/sample', ?, 'present', ?, ?)`).run(
    runId, workflowId, JSON.stringify(definition), JSON.stringify([launchingStep]), 'a'.repeat(40), createdAt, createdAt,
  );
}

it('upgrades a saved workflow and an interrupted legacy launch in place and reads the resumed completion', async () => {
  const db = new Database(':memory:');
  try {
    seedLegacyRows(db);
    let now = restartedAt;
    const runStore = createRunStore(db, { now: () => now });
    const workflowStore = createWorkflowStore(db);
    const view = createRunViewBuilder({
      runStore, workflowStore, taskStore: {},
      decisionStore: { count: () => 0 }, noteStore: { latestByStep: () => new Map() },
      phaseRoundStore: { listByRun: () => [] },
      progressReader: createRunProgressReader(),
    });

    const saved = workflowStore.get(workflowId);
    expect(saved).toMatchObject({ name: definition.workflowName, revision: 3, agentsDecide: false, nodes: [node] });
    const interrupted = runStore.get(runId);
    expect(interrupted).toMatchObject({
      purpose: 'work', status: 'interrupted', definition,
      steps: [{ status: 'interrupted', sessionId: null, attempt: 1 }],
    });
    expect(parseRun(await view(interrupted))).toMatchObject({
      id: runId, actions: { resume: true, stop: true },
    });

    now = completedAt;
    const resumed = runStore.update(runId, {
      status: 'running',
      steps: [{ ...interrupted.steps[0], status: 'running', sessionId: 'Sample-2', attempt: 2, startedAt: restartedAt }],
    });
    expect(parseRun(await view(resumed))).toMatchObject({ id: runId, status: 'running', actions: { stop: true } });
    runStore.update(runId, {
      status: 'complete', finishedAt: completedAt,
      steps: [{ ...resumed.steps[0], status: 'complete', finishedAt: completedAt, elapsedMs: 60_000 }],
    });

    runStore.create({
      ...runStore.get(runId), id: evaluationId, requestId: 'sample-evaluation', purpose: 'eval',
      status: 'pending', finishedAt: null,
      steps: [{ ...launchingStep, status: 'pending', attempt: 0, iteration: 0, startedAt: null }],
    });
    const restartedStore = createRunStore(db, { now: () => now });
    const reopened = restartedStore.get(runId);
    expect(restartedStore.list().map(({ id, purpose }) => [id, purpose])).toEqual(
      expect.arrayContaining([[runId, 'work'], [evaluationId, 'eval']]),
    );
    expect(reopened.definition).not.toHaveProperty('adaptive');
    expect(reopened).toMatchObject({
      definition, status: 'complete', purpose: 'work',
      steps: [{ status: 'complete', sessionId: 'Sample-2', attempt: 2 }],
    });
    const response = parseRun(await view(reopened));
    expect(response).toMatchObject({ id: runId, status: 'complete', actions: { stop: false, resume: false } });
    expect(response).not.toHaveProperty('objectiveId');
    expect(workflowStore.get(workflowId)).toEqual(saved);
  } finally {
    db.close();
  }
});
