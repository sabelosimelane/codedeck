import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';

const WORKFLOW_ID = 'a2d0b1c2-3456-4789-8abc-def012345678';
const AGENT_ID = 'c410a1b2-3456-4789-8abc-def012345678';
const databases = [];

function setup(opts) {
  const db = new Database(':memory:');
  databases.push(db);
  return { db, store: createRunStore(db, opts) };
}

afterEach(() => {
  databases.splice(0).forEach(db => db.close());
});

function definition(overrides = {}) {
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
        agent: {
          id: AGENT_ID,
          name: 'codex',
          launchCommand: 'codex',
          resetCommand: '/clear',
        },
      },
    ],
    ...overrides,
  };
}

function step(overrides = {}) {
  return {
    status: 'pending',
    sessionId: null,
    priorSessionIds: [],
    attempt: 0,
    iteration: 0,
    roundsCompleted: 0,
    detail: null,
    startedAt: null,
    finishedAt: null,
    elapsedMs: 0,
    ...overrides,
  };
}

function validRun(overrides = {}) {
  const def = overrides.definition ?? definition();
  return {
    requestId: 'req-1',
    workflowId: WORKFLOW_ID,
    project: 'Demo',
    input: 'ship it',
    status: 'pending',
    stopReason: null,
    currentStepIndex: 0,
    error: null,
    definition: def,
    steps: def.steps.map(() => step()),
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

describe('the development profile in a run snapshot', () => {
  it('keeps the chosen one and invents none', () => {
    const { store } = setup();
    expect(store.get(store.create(validRun()).id).definition).not.toHaveProperty('developmentProfile');
    const run = store.create(validRun({ requestId: 'new', definition: definition({ developmentProfile: 'fast' }) }));
    expect(store.get(run.id).definition.developmentProfile).toBe('fast');
  });

  it.each([null, '', 'A b', 1])('rejects %j, given or stored', developmentProfile => {
    const { store, db } = setup();
    const invalid = definition({ developmentProfile });
    expect(() => store.create(validRun({ definition: invalid }))).toThrow(/definition\.developmentProfile/);
    const run = store.create(validRun());
    db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify(invalid), run.id);
    expect(() => store.get(run.id)).toThrow(/definition\.developmentProfile/);
  });
});

describe('development opt-out in a run snapshot', () => {
  it.each([true, false])('preserves an explicit %s without inventing a value for older runs', developmentOptOut => {
    const { store } = setup();
    const legacy = store.create(validRun());
    expect(store.get(legacy.id).definition).not.toHaveProperty('developmentOptOut');
    const run = store.create(validRun({ requestId: 'new', definition: definition({ developmentOptOut }) }));
    expect(store.get(run.id).definition.developmentOptOut).toBe(developmentOptOut);
  });

  it.each([null, 'false', 1, [], {}].map(value => [value]))('rejects nonboolean input or stored data %#', developmentOptOut => {
    const { store, db } = setup();
    const invalid = definition({ developmentOptOut });
    const message = /definition\.developmentOptOut.*must be true or false/;
    expect(() => store.create(validRun({ definition: invalid }))).toThrow(message);
    const run = store.create(validRun());
    db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify(invalid), run.id);
    expect(() => store.get(run.id)).toThrow(message);
  });
});

describe('quality-snapshot capture on run creation', () => {
  const digest = 'a'.repeat(64);
  const body = { version: 1, decisions: [{ id: 'report', action: 'defer' }] };

  it('preserves legacy runs without inventing proof and makes the first snapshot immutable', () => {
    const { db, store } = setup();
    store.create(validRun());
    createRunStore(db, { interruptOnStart: false });
    const run = store.create(validRun({ requestId: 'req-2', qualitySnapshot: { digest, body } }));
    expect(db.prepare('SELECT * FROM quality_snapshots').all()).toEqual([{
      id: expect.stringMatching(/^[a-f0-9-]{36}$/),
      run_id: run.id, ordinal: 1, digest, body: JSON.stringify(body), created_at: run.createdAt,
    }]);
    expect(() => db.prepare('UPDATE quality_snapshots SET ordinal = 2').run()).toThrow(/immutable/);
    expect(() => db.prepare('DELETE FROM quality_snapshots').run()).toThrow(/immutable/);
    db.prepare('DELETE FROM pipeline_runs WHERE id=?').run(run.id);
    expect(db.prepare('SELECT * FROM quality_snapshots').all()).toEqual([]);
  });

  it('rolls back run and audit when the snapshot cannot be saved', () => {
    const { db, store } = setup();
    db.exec("CREATE TRIGGER reject_snapshot BEFORE INSERT ON quality_snapshots BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => store.create(validRun({ qualitySnapshot: { digest, body } }))).toThrow(/blocked/);
    expect(store.list()).toEqual([]);
    expect(db.prepare('SELECT * FROM pipeline_run_audit').all()).toEqual([]);
  });

  it.each([
    null, [], { body }, { digest }, { digest: 1, body }, { digest: 'A'.repeat(64), body },
    { digest: 'a'.repeat(63), body }, { digest, body, extra: false }, { digest, body: null },
    { digest, body: [] }, { digest, body: {} }, { digest, body: { dropped: undefined } },
    { digest, body: { converted: Infinity } }, { digest, body: { unencodable: 1n } },
  ])('refuses invalid envelope %# without creating a run', qualitySnapshot => {
    const { store } = setup();
    expect(() => store.create(validRun({ qualitySnapshot }))).toThrow(/qualitySnapshot/);
    expect(store.list()).toEqual([]);
  });
});

describe('pipeline run store', () => {
  it('includes workspace trust for Cursor presets captured in earlier run snapshots', () => {
    const { store, db } = setup();
    const run = store.create(validRun());
    db.prepare("UPDATE pipeline_runs SET definition = json_set(definition, '$.steps[0].agent.launchCommand', ?) WHERE id = ?")
      .run('command agent --model auto --force', run.id);
    expect(store.get(run.id).definition.steps[0].agent.launchCommand).toBe('command agent --model auto --force --trust');
  });

  it.each([false, null, 'yes', true])('rejects misplaced or malformed clean Commit marker %j on hydration', marker => {
    const { store, db } = setup();
    const run = store.create(validRun());
    const invalid = { ...run.definition, steps: [{ ...run.definition.steps[0], name: 'Commit', inspectCleanCommit: marker }, run.definition.steps[0]] };
    db.prepare('UPDATE pipeline_runs SET definition = ?, steps = ? WHERE id = ?').run(JSON.stringify(invalid), JSON.stringify([step(), step()]), run.id);
    expect(() => store.get(run.id)).toThrow(/inspectCleanCommit/);
  });

  it('keeps a review capability pinned at launch and rejects an unknown or misplaced one on hydration (Spec §5.2)', () => {
    const { store, db } = setup();
    const run = store.create(validRun());
    const pinned = { ...run.definition, steps: [{ ...run.definition.steps[0], role: 'Reviewer', reviewCapability: 'independent' }] };
    db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify(pinned), run.id);
    expect(store.get(run.id).definition.steps[0].reviewCapability).toBe('independent');
    for (const bad of ['always', true, null]) {
      const invalid = { ...run.definition, steps: [{ ...run.definition.steps[0], reviewCapability: bad }] };
      db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify(invalid), run.id);
      expect(() => store.get(run.id)).toThrow(/reviewCapability/);
    }
  });

  it('rejects invalid closure mappings and commit versions', () => {
    const {store,db} = setup();
    const run = store.create(validRun());
    for (const invalid of ['unknown',null,true,'delivery-v1']) {
      for (const change of [{closureCapability:invalid},{steps:[{...run.definition.steps[0],suiteCapability:invalid}]},{steps:[{...run.definition.steps[0],commitCapability:invalid}]}]) {
        db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify({...run.definition,...change}),run.id);
        expect(()=>store.get(run.id)).toThrow(/Capability/);
      }
    }
  });

  it('hydrates a pinned test capability and refuses unsupported versions', () => {
    const {store, db} = setup();
    const run = store.create(validRun());
    // 'test-v2' is the nearest miss: the right shape, a version that is not supported.
    for (const testCapability of ['test-v1', 'test-v2', 'always', false, null]) {
      const definition = {...run.definition,steps:[{...run.definition.steps[0],role:'Tester',testCapability}]};
      db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify(definition),run.id);
      if (testCapability === 'test-v1') expect(store.get(run.id).definition.steps[0].testCapability).toBe(testCapability);
      else expect(() => store.get(run.id)).toThrow(/testCapability/);
    }
  });

  it('stores the checks a stopped step waits on the owner for, and refuses a malformed list', () => {
    const { store } = setup();
    const paused = (requestId, ownerChecks, extra = {}) => validRun({ requestId, status: 'stopped', stopReason: 'no_progress',
      finishedAt: '2026-11-18T10:00:00.000Z', steps: [step({ status: 'stopped', attempt: 1, ownerChecks })], ...extra });
    const created = store.create(paused('owner-pause', ['req-1', 'suite.slow']));
    expect(created.steps[0].ownerChecks).toEqual(['req-1', 'suite.slow']);
    expect(store.get(created.id).steps[0].ownerChecks).toEqual(['req-1', 'suite.slow']);
    expect(Object.hasOwn(store.create(validRun({ requestId: 'plain' })).steps[0], 'ownerChecks')).toBe(false);
    for (const [name, bad] of [['empty', []], ['text', 'req-1'], ['blank', ['']], ['number', [7]], ['repeat', ['a', 'a']], ['long', Array.from({ length: 201 }, (_, i) => 'c' + i)], ['null', null]]) {
      expect(() => store.create(paused('bad-' + name, bad))).toThrow(/ownerChecks/);
    }
    expect(() => store.create(paused('user-stop', ['req-1'], { stopReason: 'user' }))).toThrow(/ownerChecks/);
    expect(() => store.create(validRun({ requestId: 'running', status: 'running', steps: [step({ status: 'running', attempt: 1, sessionId: 'Demo-1', ownerChecks: ['req-1'] })] }))).toThrow(/ownerChecks/);
  });

  it('stores a step whose limit the owner accepted', () => {
    const { store } = setup();
    const created = store.create(validRun({ status: 'complete', finishedAt: '2026-11-18T10:00:00.000Z', steps: [step({ status: 'limit_accepted', attempt: 1 })] }));
    expect(created.steps[0].status).toBe('limit_accepted');
  });

  it('rewrites limits accepted before that was recorded, and leaves a limit still waiting alone', () => {
    const { db, store } = setup();
    const two = definition();
    two.steps = [two.steps[0], { ...two.steps[0], name: 'Second' }];
    const done = store.create(validRun({ requestId: 'done', status: 'complete', finishedAt: '2026-11-18T10:00:00.000Z', steps: [step({ status: 'limit_reached', attempt: 1 })] }));
    const moved = store.create(validRun({ requestId: 'moved', definition: two, status: 'running', currentStepIndex: 1,
      steps: [step({ status: 'limit_reached', attempt: 1 }), step({ status: 'running', attempt: 1, sessionId: 'Demo-1' })] }));
    const paused = store.create(validRun({ requestId: 'paused', status: 'limit_paused', steps: [step({ status: 'limit_reached', attempt: 1 })] }));
    const stoppedAtLimit = store.create(validRun({ requestId: 'stopped', status: 'stopped', stopReason: 'user', finishedAt: '2026-11-18T10:00:00.000Z', steps: [step({ status: 'limit_reached', attempt: 1 })] }));

    const reopened = createRunStore(db);
    expect(reopened.get(done.id).steps[0].status).toBe('limit_accepted');
    expect(reopened.get(moved.id).steps[0].status).toBe('limit_accepted');
    expect(reopened.get(paused.id).steps[0].status).toBe('limit_reached');
    expect(reopened.get(stoppedAtLimit.id).steps[0].status).toBe('limit_reached');
  });

  it('stores descriptive multiline input exactly, including blank lines and trailing spaces', () => {
    const { store } = setup();
    const input = 'First paragraph.\n\nSecond paragraph with trailing spaces.  \n';
    const created = store.create(validRun({ requestId: 'multiline', input, definition: { ...definition(), inputMode: 'descriptive' } }));
    expect(created.input).toBe(input);
    expect(store.get(created.id).input).toBe(input);
  });

  it('refuses a line break in the input of a path-mode run, and of an older row without inputMode', () => {
    const { store } = setup();
    expect(() => store.create(validRun({ input: 'a\nb', definition: { ...definition(), inputMode: 'path' } }))).toThrow(/field input/);
    expect(() => store.create(validRun({ input: 'a\nb' }))).toThrow(/field input/);
  });

  it('refuses run input with unsafe controls or more than 4096 characters', () => {
    const { store } = setup();
    expect(() => store.create(validRun({ input: 'a\0b' }))).toThrow(/field input/);
    expect(() => store.create(validRun({ input: 'a\tb' }))).toThrow(/field input/);
    expect(() => store.create(validRun({ input: 'x'.repeat(4097) }))).toThrow(/field input/);
  });

  it('keeps the task a run belongs to, and null for a run outside any task', () => {
    const { store } = setup();
    const taskId = '7a000000-0000-4000-8000-000000000001';
    expect(store.create(validRun({ requestId: 'in-task', taskId })).taskId).toBe(taskId);
    expect(store.create(validRun({ requestId: 'no-task' })).taskId).toBeNull();
    expect(store.list().map(run => run.taskId)).toEqual(expect.arrayContaining([taskId, null]));
  });

  it.each([[undefined], ['not-a-uuid'], [12], ['']])('refuses a run whose task is %j', taskId => {
    const { store } = setup();
    expect(() => store.create(validRun({ taskId }))).toThrow(/field task_id/);
  });

  it('reads runs stored before tasks existed as belonging to no task', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pipeline_runs (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, workflow_id TEXT NOT NULL, project TEXT NOT NULL,
      input TEXT NOT NULL, status TEXT NOT NULL, stop_reason TEXT, current_step_index INTEGER NOT NULL, error TEXT,
      definition TEXT NOT NULL, steps TEXT NOT NULL, home_path TEXT NOT NULL, worktree_path TEXT NOT NULL,
      worktree_branch TEXT NOT NULL, base_commit TEXT, worktree_state TEXT NOT NULL, worktree_detail TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT, input_request TEXT)`);
    const store = createRunStore(db);
    expect(store.create(validRun()).taskId).toBeNull();
    expect(() => db.prepare("UPDATE pipeline_runs SET task_id = 'bogus'").run()).not.toThrow();
    expect(() => store.list()).toThrow(/field task_id/);
    db.close();
  });

  it('defaults missing attachments to an empty manifest and persists digests internally', () => {
    const { store } = setup();
    const notesDir = '.codedeck/runs/abcdef12';
    const created = store.create(validRun({ requestId: 'no-attach' }));
    expect(created.attachments).toEqual([]);
    const digest = 'ab'.repeat(32);
    const attachments = [{
      name: 'brief.txt',
      path: `${notesDir}/attachments/01-brief.txt`,
      sizeBytes: 4,
      digest,
    }];
    const withFiles = store.create(validRun({
      requestId: 'with-attach',
      definition: { ...definition(), notesDir },
      attachments,
    }));
    expect(withFiles.attachments).toEqual(attachments);
    expect(store.get(withFiles.id).attachments).toEqual(attachments);
  });

  it('migrates rows stored before attachments existed to an empty manifest', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pipeline_runs (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, workflow_id TEXT NOT NULL, project TEXT NOT NULL,
      input TEXT NOT NULL, status TEXT NOT NULL, stop_reason TEXT, current_step_index INTEGER NOT NULL, error TEXT,
      definition TEXT NOT NULL, steps TEXT NOT NULL, home_path TEXT NOT NULL, worktree_path TEXT NOT NULL,
      worktree_branch TEXT NOT NULL, base_commit TEXT, worktree_state TEXT NOT NULL, worktree_detail TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT, input_request TEXT, task_id TEXT)`);
    const run = validRun({ requestId: 'legacy-attach' });
    const stamp = '2026-11-13T12:00:00.000Z';
    db.prepare(`INSERT INTO pipeline_runs (
      id, request_id, workflow_id, project, input, status, stop_reason, current_step_index, error,
      definition, steps, home_path, worktree_path, worktree_branch, base_commit, worktree_state,
      worktree_detail, created_at, updated_at, finished_at, input_request, task_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      '11111111-1111-4111-8111-111111111111', run.requestId, run.workflowId, run.project, run.input,
      run.status, run.stopReason, run.currentStepIndex, run.error, JSON.stringify(run.definition),
      JSON.stringify(run.steps), run.homePath, run.worktreePath, run.worktreeBranch, run.baseCommit,
      run.worktreeState, run.worktreeDetail, stamp, stamp, run.finishedAt, null, null,
    );
    const store = createRunStore(db);
    expect(store.get('11111111-1111-4111-8111-111111111111').attachments).toEqual([]);
    db.close();
  });

  it('rejects a malformed persisted attachments column on hydration', () => {
    const { store, db } = setup();
    const run = store.create(validRun({ requestId: 'bad-attach' }));
    db.prepare('UPDATE pipeline_runs SET attachments = ? WHERE id = ?').run('{"nope":true}', run.id);
    expect(() => store.get(run.id)).toThrow(/attachments/);
  });

  it('rejects a persisted JSON null attachment manifest', () => {
    const { db, store } = setup();
    const run = store.create(validRun());
    db.prepare('UPDATE pipeline_runs SET attachments = ? WHERE id = ?').run('null', run.id);
    expect(() => store.get(run.id)).toThrow(/attachments/);
  });

  it.each(['creation', 'hydration'])('rejects a malformed Unicode attachment name during %s', (edge) => {
    const { db, store } = setup();
    const notesDir = '.codedeck/runs/abcdef12';
    const manifest = [{
      name: '\uD800notes.txt',
      path: `${notesDir}/attachments/01-notes.txt`,
      sizeBytes: 4,
      digest: 'ab'.repeat(32),
    }];
    const input = validRun({ definition: { ...definition(), notesDir } });
    if (edge === 'creation') {
      expect(() => store.create({ ...input, attachments: manifest })).toThrow(/attachments\[0\]\.name/);
    } else {
      const run = store.create(input);
      db.prepare('UPDATE pipeline_runs SET attachments = ? WHERE id = ?').run(JSON.stringify(manifest), run.id);
      expect(() => store.get(run.id)).toThrow(/attachments\[0\]\.name/);
    }
  });

  it('defaults an omitted manifest but rejects an explicit null on creation and update', () => {
    const { store } = setup();
    const run = store.create(validRun());
    expect(run.attachments).toEqual([]);
    expect.soft(() => store.create(validRun({ requestId: 'null-manifest', attachments: null })))
      .toThrow(/attachments/);
    expect.soft(() => store.update(run.id, { attachments: null })).toThrow(/attachments/);
    expect(store.get(run.id).attachments).toEqual([]);
  });

  it('leaves an approval wait untouched while interrupting a running run on the same restart', () => {
    const { db, store } = setup();
    const waiting = store.create(validRun({ requestId: 'approval-restart', status: 'awaiting_approval',
      steps: [step({ status: 'awaiting_approval', attempt: 1, sessionId: 'Demo-1' })] }));
    const running = store.create(validRun({ requestId: 'running-restart', status: 'running',
      steps: [step({ status: 'running', attempt: 1, sessionId: 'Demo-2' })] }));
    const reopened = createRunStore(db);
    expect(reopened.get(waiting.id).steps[0]).toMatchObject({ status: 'awaiting_approval', sessionId: 'Demo-1' });
    expect(reopened.get(waiting.id).status).toBe('awaiting_approval');
    expect(reopened.get(running.id).status).toBe('interrupted');
    expect(reopened.get(running.id).steps[0].status).toBe('interrupted');
  });
  it('validates and backfills snapshot flags and retains an approval wait across restart', () => {
    const { db, store } = setup();
    const flagged = definition({ steps: [{ ...definition().steps[0], readOnly: true, approval: true }] });
    const waiting = store.create(validRun({ status: 'awaiting_approval', definition: flagged, steps: [step({ status: 'awaiting_approval', attempt: 1 })] }));
    expect(waiting.definition.steps[0]).toMatchObject({ readOnly: true, approval: true });
    expect(createRunStore(db).get(waiting.id).status).toBe('awaiting_approval');
    db.prepare('UPDATE pipeline_runs SET definition = json_remove(definition, ?, ?) WHERE id = ?').run('$.steps[0].readOnly', '$.steps[0].approval', waiting.id);
    expect(createRunStore(db).get(waiting.id).definition.steps[0]).toMatchObject({ readOnly: false, approval: false });
    db.prepare('UPDATE pipeline_runs SET definition = json_set(definition, ?, ?) WHERE id = ?').run('$.steps[0].approval', 'wrong', waiting.id);
    expect(() => store.get(waiting.id)).toThrow(/definition.steps\[0\].approval/);
  });
  it('validates notesDir and backfills absent stored values on reopen', () => {
    const { db, store } = setup();
    expect(() => store.create(validRun({ definition: definition({ notesDir: '../bad' }) }))).toThrow(/definition.notesDir/);
    const created = store.create(validRun({ definition: definition({ notesDir: '.codedeck/runs/abcdef12' }) }));
    expect(created.definition.notesDir).toBe('.codedeck/runs/abcdef12');
    db.prepare('UPDATE pipeline_runs SET definition = json_remove(definition, ?) WHERE id = ?').run('$.notesDir', created.id);
    expect(createRunStore(db).get(created.id).definition.notesDir).toBeNull();
  });
  it('creates a run with a UUID and timestamps', () => {
    const { store } = setup();
    const created = store.create(validRun());
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(created).toMatchObject({
      requestId: 'req-1',
      workflowId: WORKFLOW_ID,
      project: 'Demo',
      input: 'ship it',
      status: 'pending',
      stopReason: null,
      currentStepIndex: 0,
      error: null,
      worktreeState: 'not_created',
      baseCommit: null,
      finishedAt: null,
    });
    expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(created.updatedAt).toBe(created.createdAt);
    expect(store.get(created.id)).toEqual(created);
  });

  it('looks up a run by requestId', () => {
    const { store } = setup();
    const created = store.create(validRun({ requestId: 'idem-42' }));
    expect(store.getByRequestId('idem-42')).toEqual(created);
    expect(store.getByRequestId('missing')).toBeNull();
  });

  it('rejects a duplicate requestId', () => {
    const { store } = setup();
    store.create(validRun({ requestId: 'same' }));
    expect(() => store.create(validRun({ requestId: 'same' }))).toThrow(/requestId|request_id/i);
  });

  it('lists runs newest first', () => {
    const { store } = setup({ now: (() => {
      let t = 0;
      return () => new Date(Date.UTC(2026, 10, 13, 12, 0, t++)).toISOString();
    })() });
    const first = store.create(validRun({ requestId: 'a' }));
    const second = store.create(validRun({ requestId: 'b' }));
    expect(store.list().map(r => r.id)).toEqual([second.id, first.id]);
  });

  it('updates mutable run fields and bumps updatedAt', () => {
    const times = ['2026-11-13T12:00:00.000Z', '2026-11-13T12:00:01.000Z'];
    let i = 0;
    const { store } = setup({ now: () => times[Math.min(i++, times.length - 1)] });
    const created = store.create(validRun());
    const updated = store.update(created.id, {
      status: 'running',
      currentStepIndex: 0,
      steps: [step({ status: 'running', sessionId: 'Demo-1', attempt: 1, startedAt: times[1] })],
      worktreeState: 'present',
      baseCommit: 'a'.repeat(40),
    });
    expect(updated).toMatchObject({
      id: created.id,
      status: 'running',
      worktreeState: 'present',
      baseCommit: 'a'.repeat(40),
      createdAt: created.createdAt,
      updatedAt: '2026-11-13T12:00:01.001Z',
    });
    expect(updated.steps[0].sessionId).toBe('Demo-1');
  });

  it('advances the edit revision on interruption even when the clock is frozen', () => {
    const { store } = setup({ now: () => '2026-11-13T12:00:00.000Z' });
    const created = store.create(validRun());
    const updated = store.update(created.id, { status: 'running' });
    const interrupted = store.markInterrupted(created.id);
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.updatedAt > updated.updatedAt).toBe(true);
    expect(store.update(created.id, {}, { expectedUpdatedAt: updated.updatedAt })).toBeNull();
  });

  it('requires error exactly when status is error', () => {
    const { store } = setup();
    const created = store.create(validRun());
    expect(() => store.update(created.id, { status: 'error', error: null })).toThrow(/error/i);
    expect(() => store.update(created.id, {
      status: 'running',
      error: 'should not be set',
    })).toThrow(/error/i);
    const errored = store.update(created.id, {
      status: 'error',
      error: 'worktree failed',
      finishedAt: '2026-11-13T12:00:00.000Z',
      steps: [step({ status: 'failed', detail: 'worktree failed', finishedAt: '2026-11-13T12:00:00.000Z' })],
    });
    expect(errored.error).toBe('worktree failed');
  });

  it('requires stopReason exactly when status is stopped', () => {
    const { store } = setup();
    const created = store.create(validRun());
    expect(() => store.update(created.id, {
      status: 'stopped',
      stopReason: null,
      finishedAt: '2026-11-13T12:00:00.000Z',
    })).toThrow(/stopReason|stop_reason/i);
    expect(() => store.update(created.id, {
      status: 'running',
      stopReason: 'user',
    })).toThrow(/stopReason|stop_reason/i);
    const stopped = store.update(created.id, {
      status: 'stopped',
      stopReason: 'user',
      finishedAt: '2026-11-13T12:00:00.000Z',
      steps: [step({ status: 'stopped', finishedAt: '2026-11-13T12:00:00.000Z' })],
    });
    expect(stopped.stopReason).toBe('user');
  });
  it('persists no_progress and rejects an unknown stop reason', () => {
    const { store } = setup();
    const created = store.create(validRun());
    expect(() => store.update(created.id, { status: 'stopped', stopReason: 'mystery', finishedAt: '2026-11-13T12:00:00.000Z' })).toThrow(/stopReason|stop_reason/i);
    const stopped = store.update(created.id, { status: 'stopped', stopReason: 'no_progress', finishedAt: '2026-11-13T12:00:00.000Z' });
    expect(store.get(stopped.id).stopReason).toBe('no_progress');
  });

  it('accepts a multi-step run whose steps match the definition length', () => {
    const { store } = setup();
    const def = definition({
      steps: [
        {
          kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
          name: 'One',
          prompt: 'one',
          repeat: { mode: 'once' },
          agent: {
            id: AGENT_ID,
            name: 'codex',
            launchCommand: 'codex',
            resetCommand: '/clear',
          },
        },
        {
          kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
          name: 'Two',
          prompt: 'two',
          repeat: { mode: 'until_complete', max: 3 },
          agent: {
            id: AGENT_ID,
            name: 'codex',
            launchCommand: 'codex',
            resetCommand: '/clear',
          },
        },
      ],
    });
    const created = store.create(validRun({
      requestId: 'multi',
      definition: def,
      steps: [step(), step()],
    }));
    expect(created.steps).toHaveLength(2);
    expect(created.definition.steps).toHaveLength(2);
  });

  it('rejects steps whose length differs from the definition', () => {
    const { store } = setup();
    expect(() => store.create(validRun({ steps: [step(), step()] }))).toThrow(/steps/i);
  });

  it('marks pending, running and needs_input runs interrupted on construction', () => {
    const { db } = setup();
    const seed = createRunStore(db);
    const pending = seed.create(validRun({ requestId: 'p', status: 'pending' }));
    const running = seed.create(validRun({
      requestId: 'r',
      status: 'running',
      steps: [step({ status: 'running', sessionId: 'Demo-1', attempt: 1 })],
    }));
    const needsInput = seed.create(validRun({
      requestId: 'n',
      status: 'needs_input',
      steps: [step({ status: 'needs_input', sessionId: 'Demo-2', attempt: 1 })],
    }));
    const paused = seed.create(validRun({
      requestId: 'l',
      status: 'limit_paused',
      steps: [step({ status: 'limit_reached', attempt: 1, iteration: 3 })],
    }));
    const complete = seed.create(validRun({
      requestId: 'c',
      status: 'complete',
      finishedAt: '2026-11-13T12:00:00.000Z',
      steps: [step({ status: 'complete', finishedAt: '2026-11-13T12:00:00.000Z' })],
      worktreeState: 'present',
      baseCommit: 'b'.repeat(40),
    }));

    const reopened = createRunStore(db);
    expect(reopened.get(pending.id).status).toBe('interrupted');
    expect(reopened.get(pending.id).steps[0].status).toBe('interrupted');
    expect(reopened.get(running.id).status).toBe('interrupted');
    expect(reopened.get(running.id).steps[0].status).toBe('interrupted');
    expect(reopened.get(needsInput.id).status).toBe('interrupted');
    expect(reopened.get(needsInput.id).steps[0].status).toBe('interrupted');
    expect(reopened.get(paused.id).status).toBe('limit_paused');
    expect(reopened.get(paused.id).steps[0].status).toBe('limit_reached');
    expect(reopened.get(complete.id).status).toBe('complete');
  });

  it('leaves limit_paused untouched and only interrupts the current step', () => {
    const { db } = setup();
    const def = definition({
      steps: [
        {
          kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
          name: 'One',
          prompt: 'one',
          repeat: { mode: 'once' },
          agent: {
            id: AGENT_ID,
            name: 'codex',
            launchCommand: 'codex',
            resetCommand: '/clear',
          },
        },
        {
          kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
          name: 'Two',
          prompt: 'two',
          repeat: { mode: 'once' },
          agent: {
            id: AGENT_ID,
            name: 'codex',
            launchCommand: 'codex',
            resetCommand: '/clear',
          },
        },
      ],
    });
    const seed = createRunStore(db);
    const run = seed.create(validRun({
      requestId: 'cur',
      status: 'running',
      currentStepIndex: 1,
      definition: def,
      steps: [
        step({ status: 'complete', finishedAt: '2026-11-13T12:00:00.000Z' }),
        step({ status: 'running', sessionId: 'Demo-9', attempt: 1 }),
      ],
    }));

    const reopened = createRunStore(db);
    const interrupted = reopened.get(run.id);
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.steps[0].status).toBe('complete');
    expect(interrupted.steps[1].status).toBe('interrupted');
  });

  it('throws naming table/row/field when a persisted field is corrupt', () => {
    const { db, store } = setup();
    const created = store.create(validRun());
    db.prepare('UPDATE pipeline_runs SET status = ? WHERE id = ?').run('bogus', created.id);
    expect(() => store.get(created.id)).toThrow(
      new RegExp(`pipeline_runs.*${created.id}.*status`, 'i'),
    );
  });

  it('throws when error is set while status is not error on read', () => {
    const { db, store } = setup();
    const created = store.create(validRun());
    db.prepare('UPDATE pipeline_runs SET error = ? WHERE id = ?').run('leak', created.id);
    expect(() => store.get(created.id)).toThrow(
      new RegExp(`pipeline_runs.*${created.id}.*error`, 'i'),
    );
  });

  it('throws when stop_reason is set while status is not stopped on read', () => {
    const { db, store } = setup();
    const created = store.create(validRun());
    db.prepare('UPDATE pipeline_runs SET stop_reason = ? WHERE id = ?').run('user', created.id);
    expect(() => store.get(created.id)).toThrow(
      new RegExp(`pipeline_runs.*${created.id}.*stop_reason`, 'i'),
    );
  });

  it.each(['external', 'released'])('stores the %s worktree state of a run in an existing worktree', (worktreeState) => {
    const { store } = setup();
    const created = store.create(validRun({ worktreeState, baseCommit: 'a'.repeat(40) }));
    expect(store.get(created.id).worktreeState).toBe(worktreeState);
  });

  it('rejects an unknown worktree state', () => {
    const { store } = setup();
    expect(() => store.create(validRun({ worktreeState: 'borrowed' }))).toThrow(/worktree_state/);
  });

  it('rejects invalid create payloads', () => {
    const { store } = setup();
    expect(() => store.create(validRun({ requestId: '' }))).toThrow();
    expect(() => store.create(validRun({ homePath: 'relative' }))).toThrow();
    expect(() => store.create(validRun({ baseCommit: 'short' }))).toThrow();
  });
});

describe('pipeline run store — input request', () => {
  const asked = { questions: '1. Which schema?\nRecommended: the existing one.', truncated: false };
  const waiting = (overrides = {}) => validRun({
    status: 'needs_input',
    steps: [step({ status: 'needs_input', sessionId: 'Demo-1', attempt: 1 })],
    inputRequest: asked,
    ...overrides,
  });

  it('persists what the agent asked and reads it back', () => {
    const { store } = setup();
    const created = store.create(waiting());
    expect(created.inputRequest).toEqual(asked);
    expect(store.get(created.id).inputRequest).toEqual(asked);
    expect(store.list()[0].inputRequest).toEqual(asked);
    expect(store.create(waiting({ requestId: 'none', inputRequest: { questions: null, truncated: false } })).inputRequest)
      .toEqual({ questions: null, truncated: false });
    expect(store.create(waiting({ requestId: 'dialog', inputRequest: null })).inputRequest).toBeNull();
  });

  it('clears it through update when the run leaves needs_input', () => {
    const { store } = setup();
    const created = store.create(waiting());
    const answered = store.update(created.id, {
      status: 'running', inputRequest: null, steps: [step({ status: 'running', sessionId: 'Demo-1', attempt: 1 })],
    });
    expect(answered.inputRequest).toBeNull();
  });

  it.each([
    ['a missing field', { inputRequest: undefined }, 'input_request'],
    ['a request on a run that is not waiting', { status: 'running', steps: [step({ status: 'running', sessionId: 'Demo-1', attempt: 1 })] }, 'input_request'],
    ['an unknown key', { inputRequest: { ...asked, extra: 1 } }, 'inputRequest.extra'],
    ['blank questions', { inputRequest: { questions: ' ', truncated: false } }, 'inputRequest.questions'],
    ['a non-boolean truncated', { inputRequest: { questions: 'One?', truncated: 0 } }, 'inputRequest.truncated'],
  ])('refuses %s', (_label, overrides, field) => {
    const { store } = setup();
    expect(() => store.create(waiting(overrides))).toThrow(field);
  });

  it('refuses a stored value that is not valid JSON', () => {
    const { db, store } = setup();
    const created = store.create(waiting());
    db.prepare('UPDATE pipeline_runs SET input_request = ? WHERE id = ?').run('{not json', created.id);
    expect(() => store.get(created.id)).toThrow('input_request');
  });

  it('adds the column to a database created before it existed and reads those runs as not asked', () => {
    const { db, store } = setup();
    const old = store.create(validRun());
    db.exec('ALTER TABLE pipeline_runs DROP COLUMN input_request');
    expect(db.prepare('PRAGMA table_info(pipeline_runs)').all().map(column => column.name)).not.toContain('input_request');

    const reopened = createRunStore(db);
    expect(db.prepare('PRAGMA table_info(pipeline_runs)').all().map(column => column.name)).toContain('input_request');
    // A run that was pending is interrupted on reopen; its request stays null.
    expect(reopened.get(old.id).inputRequest).toBeNull();
    // Reopening again does not try to add the column twice.
    expect(() => createRunStore(db)).not.toThrow();
  });

  it('drops the request when a waiting run is interrupted by a restart', () => {
    const { db, store } = setup();
    const created = store.create(waiting());
    const reopened = createRunStore(db);
    expect(reopened.get(created.id)).toMatchObject({ status: 'interrupted', inputRequest: null });
  });
});

describe('pipeline run store — loops and who decides', () => {
  const agent = { id: AGENT_ID, name: 'codex', launchCommand: 'codex', resetCommand: '/clear' };
  const defStep = (name, repeat = { mode: 'once' }, kind = 'node') => ({ kind, role: '', askOwner: false, readOnly: false, approval: false, name, prompt: `do ${name}`, repeat, agent });
  const loop = (toStepIndex, max = 20) => ({ mode: 'loop_back', toStepIndex, max });
  const looping = (overrides = {}) => {
    const def = definition({
      agentsDecide: true,
      steps: [defStep('Setup', { mode: 'until_complete', max: 3 }, 'setup'), defStep('Develop'), defStep('Test', loop(1))],
      ...overrides,
    });
    return validRun({ definition: def, steps: def.steps.map(() => step()) });
  };

  it('persists who decides, a loop back to an earlier step and the rounds it has completed', () => {
    const { store } = setup();
    const created = store.create(looping());
    expect(created.definition.agentsDecide).toBe(true);
    expect(created.definition.steps[2].repeat).toEqual({ mode: 'loop_back', toStepIndex: 1, max: 20 });
    expect(created.steps.map(s => s.roundsCompleted)).toEqual([0, 0, 0]);

    const steps = created.steps.map((s, index) => (index === 2 ? { ...s, roundsCompleted: 19 } : s));
    expect(store.update(created.id, { steps }).steps[2].roundsCompleted).toBe(19);
  });

  it.each([undefined, null, 'yes', 1])('rejects a definition whose agentsDecide is %s', (agentsDecide) => {
    const { store } = setup();
    expect(() => store.create(looping({ agentsDecide }))).toThrow('field definition.agentsDecide: must be true or false');
  });

  it.each([
    ['its own index', loop(2), 'definition.steps[2].repeat.toStepIndex'],
    ['a later index', loop(3), 'definition.steps[2].repeat.toStepIndex'],
    ['a negative index', loop(-1), 'definition.steps[2].repeat.toStepIndex'],
    ['a fractional index', loop(0.5), 'definition.steps[2].repeat.toStepIndex'],
    ['no index', { mode: 'loop_back', max: 5 }, 'definition.steps[2].repeat.toStepIndex'],
    ['the Setup step', loop(0), 'definition.steps[2].repeat.toStepIndex'],
    ['no maximum', { mode: 'loop_back', toStepIndex: 1 }, 'definition.steps[2].repeat.max'],
    ['a maximum of 0', loop(1, 0), 'definition.steps[2].repeat.max'],
    ['a maximum of 101', loop(1, 101), 'definition.steps[2].repeat.max'],
    ['a node name instead of an index', { mode: 'loop_back', to: 'Develop', toStepIndex: 1, max: 5 }, 'definition.steps[2].repeat.to'],
  ])('rejects a loop back with %s', (_label, repeat, field) => {
    const { store } = setup();
    const steps = [defStep('Setup', { mode: 'until_complete', max: 3 }, 'setup'), defStep('Develop'), defStep('Test', repeat)];
    expect(() => store.create(looping({ steps }))).toThrow(`field ${field}`);
  });

  it.each([
    [{ mode: 'once', toStepIndex: 0 }],
    [{ mode: 'until_complete', max: 3, toStepIndex: 0 }],
  ])('rejects toStepIndex on %o', (repeat) => {
    const { store } = setup();
    const steps = [defStep('Develop'), defStep('Test', repeat)];
    expect(() => store.create(looping({ steps }))).toThrow('field definition.steps[1].repeat.toStepIndex');
  });

  it('rejects loops that share a step', () => {
    const { store } = setup();
    const steps = [defStep('Plan'), defStep('Develop'), defStep('Test', loop(1)), defStep('Review', loop(0))];
    expect(() => store.create(looping({ steps }))).toThrow('field definition.steps[3].repeat.toStepIndex: overlaps the loop that ends at step 2');
  });

  it.each([undefined, null, -1, 1.5, '0'])('rejects a step whose roundsCompleted is %s', (roundsCompleted) => {
    const { store } = setup();
    const run = looping();
    run.steps[2] = { ...step(), roundsCompleted };
    expect(() => store.create(run)).toThrow('field steps[2].roundsCompleted: must be an integer ≥ 0');
  });

  it.each([undefined, null, -1, 1.5, '0'])('rejects a step whose elapsedMs is %s', (elapsedMs) => {
    const { store } = setup();
    const run = validRun();
    run.steps[0] = { ...step(), elapsedMs };
    expect(() => store.create(run)).toThrow('field steps[0].elapsedMs: must be an integer ≥ 0');
  });

  it('keeps the time a step has worked', () => {
    const { store } = setup();
    const created = store.create(validRun());
    expect(created.steps[0].elapsedMs).toBe(0);
    expect(store.update(created.id, { steps: created.steps.map(s => ({ ...s, elapsedMs: 252000 })) }).steps[0].elapsedMs).toBe(252000);
  });

  it('gives steps stored before their working time was kept the time of their last start, or none', () => {
    const { db, store } = setup();
    const created = store.create(validRun());
    const strip = ({ elapsedMs: _elapsed, ...rest }) => rest;
    const set = steps => db.prepare('UPDATE pipeline_runs SET steps = ? WHERE id = ?').run(JSON.stringify(steps), created.id);
    set(created.steps.map(s => strip({ ...s, startedAt: '2026-11-14T08:00:00.000Z', finishedAt: '2026-11-14T08:04:12.000Z' })));
    expect(() => store.get(created.id)).toThrow('steps[0].elapsedMs');
    expect(createRunStore(db).get(created.id).steps[0].elapsedMs).toBe(252000);
    expect(JSON.parse(db.prepare('SELECT steps FROM pipeline_runs WHERE id = ?').get(created.id).steps)[0].elapsedMs).toBe(252000);
    // A step that never finished its last start, or never started, has no time that is known.
    set(created.steps.map(s => strip({ ...s, startedAt: '2026-11-14T08:00:00.000Z', finishedAt: null })));
    expect(createRunStore(db).get(created.id).steps[0].elapsedMs).toBe(0);
    set(created.steps.map(strip));
    expect(createRunStore(db).get(created.id).steps[0].elapsedMs).toBe(0);
    // A count that is already stored is left alone.
    set(created.steps.map(s => ({ ...s, elapsedMs: 7, startedAt: '2026-11-14T08:00:00.000Z', finishedAt: '2026-11-14T08:04:12.000Z' })));
    expect(createRunStore(db).get(created.id).steps[0].elapsedMs).toBe(7);
  });

  it('accepts completed rounds only on a step that loops back, and fewer than its maximum', () => {
    const { store } = setup();
    const onPlainStep = looping();
    onPlainStep.steps[1] = step({ roundsCompleted: 1 });
    expect(() => store.create(onPlainStep)).toThrow('field steps[1].roundsCompleted: must be 0 for a step that does not loop back');

    const atMaximum = looping();
    atMaximum.steps[2] = step({ roundsCompleted: 20 });
    expect(() => store.create(atMaximum)).toThrow('field steps[2].roundsCompleted: must be less than the maximum of 20 rounds');
  });

  it('upgrades runs stored before loops and agent decisions: the owner decided and no round was completed', () => {
    const { db, store } = setup();
    const created = store.create(validRun());
    const { agentsDecide: _dropped, progressFile: _progress, ...oldDefinition } = created.definition;
    const oldSteps = created.steps.map(({ roundsCompleted: _rounds, ...rest }) => rest);
    db.prepare('UPDATE pipeline_runs SET definition = ?, steps = ?, status = ?, finished_at = ?, stop_reason = ? WHERE id = ?')
      .run(JSON.stringify(oldDefinition), JSON.stringify(oldSteps), 'stopped', '2026-11-14T08:00:00.000Z', 'user', created.id);
    expect(() => store.get(created.id)).toThrow('definition.agentsDecide');

    const reopened = createRunStore(db);
    const upgraded = reopened.get(created.id);
    expect(upgraded.definition.agentsDecide).toBe(false);
    expect(upgraded.definition.progressFile).toBeNull();
    expect(upgraded.steps.map(s => s.roundsCompleted)).toEqual([0]);
    expect(upgraded.updatedAt).toBe(created.updatedAt);
    const stored = db.prepare('SELECT definition, steps FROM pipeline_runs WHERE id = ?').get(created.id);
    expect(JSON.parse(stored.definition).agentsDecide).toBe(false);
    expect(JSON.parse(stored.steps)[0].roundsCompleted).toBe(0);
  });

  it('leaves a run that already has both fields exactly as stored', () => {
    const { db, store } = setup();
    // A stopped run is not touched by the restart that marks unfinished runs interrupted.
    const created = store.create({ ...looping(), status: 'stopped', stopReason: 'user', finishedAt: '2026-11-14T08:00:00.000Z' });
    const before = db.prepare('SELECT definition, steps FROM pipeline_runs WHERE id = ?').get(created.id);
    createRunStore(db);
    expect(db.prepare('SELECT definition, steps FROM pipeline_runs WHERE id = ?').get(created.id)).toEqual(before);
  });
  it.each([undefined, '', '../bad.md', '/bad.md', 'a//b.md', 2])('rejects definition.progressFile %s', progressFile => {
    const { store } = setup();
    expect(() => store.create(validRun({ definition: definition({ progressFile }) }))).toThrow('definition.progressFile');
  });
  it('round trips a composed progress file', () => {
    const { store } = setup();
    const created = store.create(validRun({ definition: definition({ progressFile: 'docs/room.md' }) }));
    expect(store.get(created.id).definition.progressFile).toBe('docs/room.md');
  });
});
  it('keeps the team a run is labelled with and rejects a malformed one', () => {
    const { store } = setup();
    const labelled = store.create(validRun({ requestId: 'labelled', definition: definition({ team: { name: 'Gemini team', changed: true } }) }));
    expect(store.get(labelled.id).definition.team).toEqual({ name: 'Gemini team', changed: true });
    expect(store.create(validRun({ requestId: 'none', definition: definition({ team: null }) })).definition.team).toBeNull();
    for (const [index, team] of [{ name: '', changed: false }, { name: 'x'.repeat(65), changed: false }, { name: 'Team' },
      { name: 'Team', changed: 1 }, { name: 'Team', changed: false, extra: 1 }, 'Team', []].entries()) {
      expect(() => store.create(validRun({ requestId: 'bad-' + index, definition: definition({ team }) }))).toThrow('definition.team');
    }
  });

  describe('workflowState persistence and deferred startup interruption', () => {
    const sampleWorkflowState = {
      request: { requestId: 'run-1-0-1', command: 'do work', resetCommand: '/clear', maxIterations: 2 },
      status: 'running',
      phase: 'waiting',
      pass: 1,
      identifier: 'cc960f63-2',
      passIdentifiers: ['cc960f63-2'],
      issuedIdentifiers: ['cc960f63-1', 'cc960f63-2'],
    };

    const recovery = {count:2, repeats:1, stage:'test.initial', reason:'incomplete TRACE recovery', digest:'a'.repeat(64)};

    it.each([
      ['askedForInput', null], ['workObserved', 1], ['handoffDeadline', 20],
      ['acceptedSignal', { id: 'old', signal: 'COMPLETE' }],
      ['issuedIdentifiers', [...sampleWorkflowState.issuedIdentifiers, null]],
      ['issuedIdentifiers', [...sampleWorkflowState.issuedIdentifiers, 'invalid id']],
      ['issuedIdentifiers', []], ['passIdentifiers', ['old']], ['identifier', 'old'], ['identifier', null],
    ])('checks workflow_state.%s before both writing and restoring a terminal', (field, value) => {
      const { db, store } = setup();
      const run = store.create(validRun({ status: 'running', workflowState: sampleWorkflowState }));
      const workflowState = { ...sampleWorkflowState, [field]: value };
      expect(() => store.update(run.id, { workflowState })).toThrow(/workflow_state/);
      expect(store.get(run.id).workflowState).toEqual(sampleWorkflowState);
      db.prepare('UPDATE pipeline_runs SET workflow_state = ? WHERE id = ?').run(JSON.stringify(workflowState), run.id);
      expect(() => store.get(run.id)).toThrow(/workflow_state/);
    });

    it('round-trips the sanitized handoff state through a reopened store', () => {
      const { db, store } = setup();
      const workflowState = { ...sampleWorkflowState, handoffRecovery: recovery };
      const run = store.create(validRun({ status:'running', workflowState }));
      expect(createRunStore(db, { interruptOnStart:false }).get(run.id).workflowState).toEqual(workflowState);
    });

    it.each([null, {}, {...recovery,digest:null}, {...recovery,count:13}, {...recovery,repeats:3}, {...recovery,stage:null},
      {...recovery,reason:'api_key=dummy'}, {...recovery,other:1}])('rejects malformed handoff state on write and hydration (%j)', handoffRecovery => {
      const { db, store } = setup();
      const run = store.create(validRun({status:'running',workflowState:sampleWorkflowState}));
      const workflowState = {...sampleWorkflowState,handoffRecovery};
      expect(() => store.update(run.id,{workflowState})).toThrow(/workflow_state.handoffRecovery/);
      db.prepare('UPDATE pipeline_runs SET workflow_state = ? WHERE id = ?').run(JSON.stringify(workflowState),run.id);
      expect(() => store.get(run.id)).toThrow(/workflow_state.handoffRecovery/);
    });

    it('persists workflowState across reopen when interruptOnStart is false and clears it on markInterrupted', () => {
      const { db, store } = setup();
      const created = store.create(validRun({
        status: 'running',
        steps: [step({ status: 'running', sessionId: 'Demo-1', attempt: 1, iteration: 1, startedAt: '2026-11-21T10:00:00.000Z' })],
        workflowState: sampleWorkflowState,
      }));
      const reopened = createRunStore(db, { interruptOnStart: false });
      const loaded = reopened.get(created.id);
      expect(loaded.status).toBe('running');
      expect(loaded.workflowState).toEqual(sampleWorkflowState);

      const interrupted = reopened.markInterrupted(created.id);
      expect(interrupted.status).toBe('interrupted');
      expect(interrupted.steps[0].status).toBe('interrupted');
      expect(interrupted.workflowState).toBeNull();
    });
  });


it('commits an audit event atomically with the transition and rejects an invalid event', () => {
  const {store} = setup();
  const run = store.create(validRun());
  expect(() => store.update(run.id, {status:'running'}, {audit:{kind:'oops',detail:null}})).toThrow(/audit/);
  expect(store.get(run.id).status).toBe('pending');
  store.update(run.id, {status:'running'}, {audit:{kind:'start',detail:null}});
  const page = store.auditPage(run.id, {page:0,size:10,direction:'asc',stepIndex:null});
  expect(page.data.map(row=>row.kind)).toEqual(['created','start']);
  expect(page.data[1]).toMatchObject({host:'local',worktreePath:run.worktreePath,agentName:'codex',sessionId:null});
});

describe('repair proof recovery', () => {
  function history() {
    const { db, store } = setup();
    const [develop] = definition().steps;
    const { id } = store.create(validRun({ definition: definition({ steps: [develop, { ...develop, name: 'Test' }] }) }));
    function record(kind, detail = null, attempt = 2, iteration = 1, index = 0) {
      const steps = [step(), step()];
      steps[index] = step({ attempt, iteration });
      store.update(id, { currentStepIndex: index, steps });
      store.recordAudit(id, kind, detail);
    }
    return { db, store, id, record };
  }

  it('binds the assignment to its latest start, ignoring resumes, restarts and other steps', () => {
    const { store, id, record } = history();
    record('start', null, 1, 0);
    record('loop_back', null, 1, 1, 1);
    record('start', null, 2, 0);
    record('resume', null, 3, 0);
    record('agent_restarted', null, 4, 0);
    record('start', null, 5, 0, 1);
    expect(store.repairAssignmentAttempt(id, 0)).toBe(2);
    expect(store.repairAssignmentAttempt(id, 1)).toBe(5);
  });

  it('rejects missing and malformed assignment history', () => {
    const { store, id, record } = history();
    record('resume');
    expect(() => store.repairAssignmentAttempt(id, 0)).toThrow(/start/);
    record('start', null, 0, 0);
    expect(() => store.repairAssignmentAttempt(id, 0)).toThrow(/attempt/);
  });

  it('requires the exact final accepted CONTINUE and error for this run, step, attempt and pass', () => {
    const { store, id, record } = history();
    expect(store.acceptedRepairContinue(id, 0, 2, 1)).toBe(false);
    record('signal_accepted', 'CONTINUE');
    expect(store.acceptedRepairContinue(id, 0, 2, 1)).toBe(false);
    record('error', 'handoff failed');
    store.create(validRun({ requestId: 'another-run' }));
    expect(store.acceptedRepairContinue(id, 0, 2, 1)).toBe(true);
    expect(store.acceptedRepairContinue(id, 1, 2, 1)).toBe(false);
    expect(store.acceptedRepairContinue(id, 0, 1, 1)).toBe(false);
    expect(store.acceptedRepairContinue(id, 0, 2, 2)).toBe(false);
    record('start', null, 1, 0, 1);
    expect(store.acceptedRepairContinue(id, 0, 2, 1)).toBe(false);
  });

  it.each([
    ['signal_accepted', 'COMPLETE'], ['signal_accepted', 'NEEDS_INPUT'], ['signal_premature', 'CONTINUE'],
    ['signal_accepted', 'CONTINUE', 3], ['signal_accepted', 'CONTINUE', 2, 2], ['signal_accepted', 'CONTINUE', 2, 1, 1],
  ])('declines other signals or coordinates before an error %#', (...signal) => {
    const { store, id, record } = history();
    record(...signal);
    record('error', 'handoff failed');
    expect(store.acceptedRepairContinue(id, 0, 2, 1)).toBe(false);
  });

  it('rejects unrelated and repeated errors even after CONTINUE', () => {
    const { store, id, record } = history();
    for (const coordinates of [[3, 1, 0], [2, 2, 0], [2, 1, 1]]) {
      record('signal_accepted', 'CONTINUE');
      record('error', 'another failure', ...coordinates);
      expect(store.acceptedRepairContinue(id, 0, 2, 1)).toBe(false);
    }
    record('signal_accepted', 'CONTINUE');
    record('error', 'handoff failed');
    record('error', 'later error');
    expect(store.acceptedRepairContinue(id, 0, 2, 1)).toBe(false);
  });

  it('checks all lookup coordinates and validates both persisted handoff events', () => {
    const { db, store, id, record } = history();
    for (const lookup of [store.repairAssignmentAttempt, store.acceptedRepairContinue]) {
      expect(() => lookup('bad', 0, 2, 1)).toThrow(/runId/);
      for (const index of [-1, 0.5, 33]) expect(() => lookup(id, index, 2, 1)).toThrow(/stepIndex/);
    }
    for (const n of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => store.acceptedRepairContinue(id, 0, n, 1)).toThrow(/attempt/);
      expect(() => store.acceptedRepairContinue(id, 0, 2, n)).toThrow(/pass/);
    }
    record('signal_accepted', 'CONTINUE');
    record('error', 'handoff failed');
    db.prepare("UPDATE pipeline_run_audit SET pass = -1 WHERE kind = 'signal_accepted'").run();
    expect(() => store.acceptedRepairContinue(id, 0, 2, 1)).toThrow(/pass/);
    db.prepare("UPDATE pipeline_run_audit SET pass = 1, host = CASE WHEN kind = 'error' THEN '' ELSE host END").run();
    expect(() => store.acceptedRepairContinue(id, 0, 2, 1)).toThrow(/host/);
  });
});

describe('pipeline run store — owner-granted extra rounds', () => {
  function loopingRun() {
    const def = definition({
      steps: [
        {
          kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
          name: 'Develop', prompt: 'do it', repeat: { mode: 'once' },
          agent: { id: AGENT_ID, name: 'codex', launchCommand: 'codex', resetCommand: '/clear' },
        },
        {
          kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
          name: 'Test', prompt: 'check it', repeat: { mode: 'loop_back', toStepIndex: 0, max: 2 },
          agent: { id: AGENT_ID, name: 'codex', launchCommand: 'codex', resetCommand: '/clear' },
        },
      ],
    });
    return validRun({ definition: def });
  }

  it('stores no grant by default and keeps a granted round inside the raised cap', () => {
    const { store } = setup();
    const created = store.create(loopingRun());
    expect(created.steps.map(s => s.extraRounds)).toEqual([0, 0]);
    const granted = store.update(created.id, { steps: created.steps.map((s, index) => (index === 1 ? { ...s, extraRounds: 1 } : s)) });
    expect(granted.steps.map(s => s.extraRounds)).toEqual([0, 1]);
  });

  it('lets a granted round finish at the configured maximum but not past the grant', () => {
    const { store } = setup();
    const run = loopingRun();
    run.steps[1] = { ...step(), extraRounds: 1, roundsCompleted: 2 };
    expect(store.create(run).steps[1]).toMatchObject({ extraRounds: 1, roundsCompleted: 2 });
    const past = loopingRun();
    past.steps[1] = { ...step(), extraRounds: 1, roundsCompleted: 3 };
    expect(() => store.create(past)).toThrow('steps[1].roundsCompleted');
  });

  it.each([undefined, null, -1, 1.5, '1'])('rejects a step whose extraRounds is %s', (extraRounds) => {
    const { store } = setup();
    const run = loopingRun();
    run.steps[1] = { ...step(), extraRounds };
    expect(() => store.create(run)).toThrow('steps[1].extraRounds');
  });

  it('rejects a grant on a step that runs once, and allows one on an until_complete step', () => {
    const { store } = setup();
    const once = loopingRun();
    once.steps[0] = { ...step(), extraRounds: 1 };
    expect(() => store.create(once)).toThrow('steps[0].extraRounds');
    const until = loopingRun();
    until.definition.steps[1] = { ...until.definition.steps[1], repeat: { mode: 'until_complete', max: 2 } };
    until.steps[1] = { ...step(), extraRounds: 1 };
    expect(store.create(until).steps[1].extraRounds).toBe(1);
  });

  it('upgrades runs stored before grants existed to zero granted rounds', () => {
    const { db, store } = setup();
    const created = store.create(loopingRun());
    const strip = ({ extraRounds: _dropped, ...rest }) => rest;
    db.prepare('UPDATE pipeline_runs SET steps = ? WHERE id = ?').run(JSON.stringify(created.steps.map(strip)), created.id);
    expect(JSON.parse(db.prepare('SELECT steps FROM pipeline_runs WHERE id = ?').get(created.id).steps)[1]).not.toHaveProperty('extraRounds');
    expect(createRunStore(db).get(created.id).steps.map(s => s.extraRounds)).toEqual([0, 0]);
    expect(JSON.parse(db.prepare('SELECT steps FROM pipeline_runs WHERE id = ?').get(created.id).steps)[1].extraRounds).toBe(0);
  });

  const phasedRun = () => {
    const run = loopingRun();
    run.definition.steps[1] = { ...run.definition.steps[1], repeat: { mode: 'loop_back', toStepIndex: 0, max: 6, roundsPerPhase: 3 } };
    return run;
  };
  const budget = (over = {}) => ({ position: 2, number: 2, title: 'Build', startRound: 1, granted: 3, ...over });

  it('keeps rounds per phase in a run definition and rejects it outside 1-10', () => {
    const { store } = setup();
    expect(store.create(phasedRun()).definition.steps[1].repeat).toEqual({ mode: 'loop_back', toStepIndex: 0, max: 6, roundsPerPhase: 3 });
    const bad = phasedRun();
    bad.definition.steps[1].repeat.roundsPerPhase = 11;
    expect(() => store.create(bad)).toThrow('definition.steps[1].repeat.roundsPerPhase');
    const until = loopingRun();
    until.definition.steps[1] = { ...until.definition.steps[1], repeat: { mode: 'until_complete', max: 2, roundsPerPhase: 3 } };
    expect(() => store.create(until)).toThrow('definition.steps[1].repeat.roundsPerPhase');
  });

  it('stores no phase budget or limit by default, and keeps them once set', () => {
    const { store } = setup();
    const created = store.create(phasedRun());
    expect(created.steps.map(s => [s.phaseBudget, s.limit])).toEqual([[null, null], [null, null]]);
    const set = store.update(created.id, { steps: created.steps.map((s, index) => (index === 1 ? { ...s, phaseBudget: budget(), limit: 'phase' } : s)) });
    expect(set.steps[1]).toMatchObject({ phaseBudget: budget(), limit: 'phase' });
  });

  it.each([
    [{ phaseBudget: budget({ granted: -1 }) }, 'steps[1].phaseBudget.granted'],
    [{ phaseBudget: budget({ title: 5 }) }, 'steps[1].phaseBudget.title'],
    [{ phaseBudget: 'phase 2' }, 'steps[1].phaseBudget'],
    [{ phaseBudget: undefined }, 'steps[1].phaseBudget'],
    [{ limit: 'round' }, 'steps[1].limit'],
    [{ limit: undefined }, 'steps[1].limit'],
    [{ limit: 'phase', phaseBudget: null }, 'steps[1].limit'],
  ])('rejects a malformed phase field %o', (fields, named) => {
    const { store } = setup();
    const run = phasedRun();
    run.steps[1] = { ...step(), phaseBudget: budget(), limit: null, ...fields };
    expect(() => store.create(run)).toThrow(named);
  });

  it('rejects a phase budget on a step without rounds per phase', () => {
    const { store } = setup();
    const run = loopingRun();
    run.steps[1] = { ...step(), phaseBudget: budget(), limit: null };
    expect(() => store.create(run)).toThrow('steps[1].phaseBudget');
  });

  it('upgrades runs stored before phase budgets to none, and no limit', () => {
    const { db, store } = setup();
    const created = store.create(phasedRun());
    const strip = ({ phaseBudget: _budget, limit: _limit, ...rest }) => rest;
    db.prepare('UPDATE pipeline_runs SET steps = ? WHERE id = ?').run(JSON.stringify(created.steps.map(strip)), created.id);
    expect(createRunStore(db).get(created.id).steps.map(s => [s.phaseBudget, s.limit])).toEqual([[null, null], [null, null]]);
    expect(JSON.parse(db.prepare('SELECT steps FROM pipeline_runs WHERE id = ?').get(created.id).steps)[1]).toMatchObject({ phaseBudget: null, limit: null });
  });
});

it.each(['write', 'hydrate'])('rejects an unrepresentable pass counter on %s', mode => {
  const { db, store } = setup();
  const run = store.create(validRun());
  const steps = [step({ iteration: Number.MAX_SAFE_INTEGER + 1 })];
  if (mode === 'hydrate') db.prepare('UPDATE pipeline_runs SET steps = ? WHERE id = ?').run(JSON.stringify(steps), run.id);
  expect(() => mode === 'write' ? store.update(run.id, { steps }) : store.get(run.id)).toThrow(/iteration/);
});

describe('listActive', () => {
  it('returns only active runs and skips hydrating ended runs', () => {
    const { db, store } = setup();
    const finishedAt = '2026-04-01T00:05:00.000Z';
    const activePatches = [
      { status: 'pending' },
      { status: 'running' },
      { status: 'needs_input' },
      { status: 'awaiting_approval' },
      { status: 'limit_paused' },
    ];
    const endedPatches = [
      { status: 'complete', finishedAt },
      { status: 'stopped', stopReason: 'user', finishedAt },
      { status: 'error', error: 'boom', finishedAt },
      { status: 'interrupted' },
    ];
    const activeStatuses = activePatches.map(p => p.status);
    const activeIds = activePatches.map(patch => {
      const r = store.create(validRun({ requestId: `req-${patch.status}` }));
      return patch.status === 'pending' ? r.id : store.update(r.id, patch).id;
    });
    const endedIds = endedPatches.map(patch => {
      const r = store.create(validRun({ requestId: `req-${patch.status}` }));
      return store.update(r.id, patch).id;
    });
    // Corrupt an ended row's definition JSON to prove listActive() never hydrates ended rows.
    db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run('not-json', endedIds[0]);

    const active = store.listActive();
    expect(active.map(r => r.id).sort()).toEqual([...activeIds].sort());
    expect(active.every(r => activeStatuses.includes(r.status))).toBe(true);
  });
});

describe('hydration cache', () => {
  it('reuses frozen hydrated records when the stored row is unchanged and invalidates on any row change', () => {
    const { db, store } = setup();
    const created = store.create(validRun());
    const [first] = store.list();
    const [second] = store.list();
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.steps)).toBe(true);

    // Updating through store.update() produces a fresh record.
    store.update(created.id, { status: 'running' });
    const [afterUpdate] = store.list();
    expect(afterUpdate).not.toBe(first);
    expect(afterUpdate.status).toBe('running');

    // Direct SQLite mutation without changing updated_at still invalidates and validates.
    db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run('not-json', created.id);
    expect(() => store.get(created.id)).toThrow();
  });
});
