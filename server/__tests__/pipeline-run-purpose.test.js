import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';

const WORKFLOW_ID = 'a2d0b1c2-3456-4789-8abc-def012345678';
const AGENT_ID = 'c410a1b2-3456-4789-8abc-def012345678';
const databases = [];

afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
});

function definition() {
  return {
    workflowId: WORKFLOW_ID,
    workflowName: 'Feature',
    workflowRevision: 1,
    agentsDecide: false,
    progressFile: null,
    notesDir: null,
    steps: [
      {
        kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
        name: 'Develop',
        prompt: 'Implement the feature',
        repeat: { mode: 'once' },
        agent: { id: AGENT_ID, name: 'codex', launchCommand: 'codex', resetCommand: '/clear' },
      },
    ],
  };
}

function validRun(overrides = {}) {
  const def = definition();
  return {
    requestId: 'req-purpose-1',
    workflowId: WORKFLOW_ID,
    project: 'Demo',
    input: 'ship it',
    status: 'pending',
    stopReason: null,
    currentStepIndex: 0,
    error: null,
    definition: def,
    steps: [{ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 }],
    homePath: '/tmp/home',
    worktreePath: '/tmp/home/.codedeck/runs/x',
    worktreeBranch: 'codedeck/run-abcd',
    baseCommit: null,
    worktreeState: 'not_created',
    worktreeDetail: null,
    inputRequest: null,
    taskId: null,
    finishedAt: null,
    ...overrides,
  };
}

describe('pipeline_runs.purpose (Spec §4.7)', () => {
  it('defaults to work', () => {
    const db = new Database(':memory:');
    databases.push(db);
    const store = createRunStore(db);
    const created = store.create(validRun());
    expect(created.purpose).toBe('work');
    expect(store.get(created.id).purpose).toBe('work');
  });

  it('stores eval', () => {
    const db = new Database(':memory:');
    databases.push(db);
    const store = createRunStore(db);
    const created = store.create(validRun({ requestId: 'req-purpose-2', purpose: 'eval' }));
    expect(created.purpose).toBe('eval');
  });

  it('refuses an unknown purpose on write', () => {
    const db = new Database(':memory:');
    databases.push(db);
    const store = createRunStore(db);
    expect(() => store.create(validRun({ requestId: 'req-purpose-3', purpose: 'trial' })))
      .toThrow(/pipeline_runs row .* field purpose/);
  });

  it('refuses a row with an unknown purpose on read, naming the field and the id', () => {
    const db = new Database(':memory:');
    databases.push(db);
    const store = createRunStore(db);
    const created = store.create(validRun({ requestId: 'req-purpose-4' }));
    db.prepare('UPDATE pipeline_runs SET purpose = ? WHERE id = ?').run('trial', created.id);
    expect(() => store.get(created.id)).toThrow(`pipeline_runs row ${created.id} field purpose`);
  });

  it('migrates a database created before purpose existed', () => {
    const db = new Database(':memory:');
    databases.push(db);
    db.exec(`CREATE TABLE pipeline_runs (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, workflow_id TEXT NOT NULL,
      project TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, stop_reason TEXT,
      current_step_index INTEGER NOT NULL, error TEXT, definition TEXT NOT NULL, steps TEXT NOT NULL,
      home_path TEXT NOT NULL, worktree_path TEXT NOT NULL, worktree_branch TEXT NOT NULL,
      base_commit TEXT, worktree_state TEXT NOT NULL, worktree_detail TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
      input_request TEXT, task_id TEXT, attachments TEXT NOT NULL DEFAULT '[]',
      workflow_state TEXT, host TEXT NOT NULL DEFAULT 'local')`);
    const store = createRunStore(db);
    const created = store.create(validRun({ requestId: 'req-purpose-5' }));
    expect(created.purpose).toBe('work');
  });
});
