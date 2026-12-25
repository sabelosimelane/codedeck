import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createRunStore } from '../pipelines/run-store.js';
import { createQualityStore } from '../pipelines/quality-store.js';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function setupDb() {
  const db = new Database(':memory:');
  const runStore = createRunStore(db, { now: () => '2026-12-16T09:00:00.000Z' });
  const qualityStore = createQualityStore(db, { now: () => '2026-12-16T09:01:00.000Z' });
  return { db, runStore, qualityStore };
}

function makeRun(runStore, overrides = {}) {
  const id = randomUUID();
  return runStore.create({
    id,
    requestId: `req-${id.slice(0, 8)}`,
    workflowId: randomUUID(),
    project: 'demo',
    host: 'local',
    input: 'Build feature',
    status: 'pending',
    stopReason: null,
    currentStepIndex: 0,
    error: null,
    definition: {
      workflowId: randomUUID(),
      workflowName: 'Feature build',
      workflowRevision: 1,
      agentsDecide: false,
      progressFile: null,
      notesDir: null,
      inputMode: 'descriptive',
      team: null,
      steps: [{
        kind: 'node',
        name: 'Develop',
        role: 'Developer',
        prompt: 'Build it',
        repeat: { mode: 'once' },
        readOnly: false,
        approval: false,
        askOwner: false,
        agent: { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' },
      }],
    },
    steps: [{
      status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null,
      sessionId: null, priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0,
    }],
    homePath: '/tmp/repo',
    worktreePath: '/tmp/wt',
    worktreeBranch: 'feature/x',
    baseCommit: '1'.repeat(40),
    worktreeState: 'present',
    worktreeDetail: null,
    inputRequest: null,
    taskId: null,
    attachments: [],
    finishedAt: null,
    qualitySnapshot: { digest: DIGEST_A, body: { version: 1, requirements: [], dependencies: [], decisions: [] } },
    ...overrides,
  });
}

describe('quality-store', () => {
  it('appends versioned snapshots and ordered events, enforces immutability and run ownership', () => {
    const { db, runStore, qualityStore } = setupDb();
    const run1 = makeRun(runStore);
    const run2 = makeRun(runStore);

    const snap1 = qualityStore.latestSnapshot(run1.id);
    expect(snap1.ordinal).toBe(1);
    expect(snap1.digest).toBe(DIGEST_A);

    const snap2 = qualityStore.appendSnapshot(run1.id, {
      digest: DIGEST_B,
      body: { version: 1, requirements: [{ id: 'AC-1', excerpt: 'Must pass', applicability: 'required', critical: true }], dependencies: [], decisions: [] },
    });
    expect(snap2.ordinal).toBe(2);

    const ev1 = qualityStore.appendEvent({
      runId: run1.id,
      snapshotId: snap2.id,
      kind: 'check',
      actor: 'agent:Tester',
      dedupeKey: 'check:AC-1:pass-1',
      body: { version: 1, checkId: 'AC-1', outcome: 'pass', source: 'observed_receipt', candidateDigest: DIGEST_B },
    });
    expect(ev1.replayed).toBe(false);
    expect(ev1.event.seq).toBe(1);

    // Immutability triggers block UPDATE and DELETE on quality_events
    expect(() => db.prepare('UPDATE quality_events SET seq = 99').run()).toThrow(/immutable/i);
    expect(() => db.prepare('DELETE FROM quality_events').run()).toThrow(/immutable/i);

    // Snapshot ownership: event for run2 cannot reference run1's snapshot
    expect(() => qualityStore.appendEvent({
      runId: run2.id,
      snapshotId: snap2.id,
      kind: 'check',
      actor: 'agent:Tester',
      dedupeKey: 'cross-run',
      body: { version: 1, checkId: 'AC-1', outcome: 'pass' },
    })).toThrow(/snapshot.*run/i);
  });

  it('deduplicates identical writes by dedupeKey and rejects conflicting replays with 409', () => {
    const { runStore, qualityStore } = setupDb();
    const run = makeRun(runStore);
    const snap = qualityStore.latestSnapshot(run.id);

    const first = qualityStore.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'check',
      actor: 'server',
      dedupeKey: 'op-1',
      body: { version: 1, checkId: 'AC-1', outcome: 'pass' },
    });
    const replay = qualityStore.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'check',
      actor: 'server',
      dedupeKey: 'op-1',
      body: { version: 1, checkId: 'AC-1', outcome: 'pass' },
    });
    expect(replay.replayed).toBe(true);
    expect(replay.event.id).toBe(first.event.id);
    expect(replay.event.seq).toBe(1);

    // Same dedupeKey with different payload -> 409 conflict
    expect(() => qualityStore.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'check',
      actor: 'server',
      dedupeKey: 'op-1',
      body: { version: 1, checkId: 'AC-1', outcome: 'fail' },
    })).toThrow(/conflict|already exists/i);
  });

  it('enforces actor validation and blocks forged owner dispositions from untrusted/agent channels', () => {
    const { runStore, qualityStore } = setupDb();
    const run = makeRun(runStore);
    const snap = qualityStore.latestSnapshot(run.id);

    // Invalid actor format
    expect(() => qualityStore.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'check',
      actor: 'spoofed-actor',
      dedupeKey: 'bad-actor',
      body: { version: 1 },
    })).toThrow(/actor/i);

    // Agent cannot write owner-only disposition
    expect(() => qualityStore.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'disposition',
      actor: 'agent:Developer',
      dedupeKey: 'forged-disp',
      body: { version: 1, action: 'defer', dependencyId: 'dep-1', reason: 'skip' },
    })).toThrow(/owner/i);

    // Untrusted ingestion channel cannot claim actor='owner'
    expect(() => qualityStore.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'disposition',
      actor: 'owner',
      trustedOwner: false,
      dedupeKey: 'untrusted-owner',
      body: { version: 1, action: 'defer', dependencyId: 'dep-1', reason: 'skip' },
    })).toThrow(/owner/i);

    // Trusted owner succeeds
    const ok = qualityStore.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'disposition',
      actor: 'owner',
      trustedOwner: true,
      dedupeKey: 'real-owner',
      body: { version: 1, action: 'defer', dependencyId: 'dep-1', reason: 'deferred' },
    });
    expect(ok.event.actor).toBe('owner');
  });

  it('surfaces malformed stored events and snapshots visibly without silently discarding them', () => {
    const { db, runStore, qualityStore } = setupDb();
    const run = makeRun(runStore);
    const snap = qualityStore.latestSnapshot(run.id);

    // Inject corrupt event directly into SQLite (simulating DB corruption or bad migration)
    db.prepare(`INSERT INTO quality_events (id, run_id, snapshot_id, seq, kind, actor, dedupe_key, body, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      randomUUID(), run.id, snap.id, 1, 'check', 'server', 'corrupt-1', '{not-json', '2026-12-16T09:02:00.000Z',
    );

    const inspected = qualityStore.readRunHistory(run.id);
    expect(inspected.corruptRecords.length).toBe(1);
    expect(inspected.corruptRecords[0]).toMatchObject({
      table: 'quality_events',
      field: 'body',
    });
    // Strict hydration throws
    expect(() => qualityStore.listEvents(run.id, { strict: true })).toThrow(/body|JSON/i);
  });

  it('paginates, filters, and sorts records across linked task runs without inferring lineage from filenames', () => {
    const { runStore, qualityStore } = setupDb();
    const taskId = randomUUID();
    const run1 = makeRun(runStore, { taskId });
    const run2 = makeRun(runStore, { taskId });
    const unrelated = makeRun(runStore, { taskId: null, input: run1.input });

    const snap1 = qualityStore.latestSnapshot(run1.id);
    const snap2 = qualityStore.latestSnapshot(run2.id);
    const snapU = qualityStore.latestSnapshot(unrelated.id);

    qualityStore.appendEvent({
      runId: run1.id, snapshotId: snap1.id, kind: 'check', actor: 'server', dedupeKey: 'k1',
      body: { version: 1, checkId: 'AC-1', outcome: 'pass' },
    });
    qualityStore.appendEvent({
      runId: run2.id, snapshotId: snap2.id, kind: 'finding', actor: 'agent:Reviewer', dedupeKey: 'k2',
      body: { version: 1, checkId: 'AC-2', severity: 'high', status: 'open' },
    });
    qualityStore.appendEvent({
      runId: unrelated.id, snapshotId: snapU.id, kind: 'check', actor: 'server', dedupeKey: 'k3',
      body: { version: 1, checkId: 'AC-1', outcome: 'fail' },
    });

    const page = qualityStore.queryRecords({
      runIds: [run1.id, run2.id],
      filters: { kind: 'finding' },
      page: 0,
      size: 10,
      sort: 'createdAt,asc',
    });
    expect(page.page.totalElements).toBe(1);
    expect(page.data[0].runId).toBe(run2.id);
    expect(page.data[0].kind).toBe('finding');
  });
});

describe('quality store — review event bodies (Spec §5.2, §8.1)', () => {
  const scopeBody = { version: 1, stepIndex: 1, stepName: 'Review', attempt: 1, capability: 'independent', scope: 'whole_change', reason: 'last_phase', completionBlocked: false, phase: null, openPhases: 1, candidateDigest: DIGEST_A, context: 'fresh', independent: true };

  it('rejects a malformed review event at write, naming the fields', () => {
    const { runStore, qualityStore } = setupDb();
    const run = makeRun(runStore);
    const snap = qualityStore.latestSnapshot(run.id);
    expect(() => qualityStore.appendEvent({ runId: run.id, snapshotId: snap.id, kind: 'scope', actor: 'server', dedupeKey: 'scope:1', body: { ...scopeBody, context: 'reused' } }))
      .toThrow(/independent/);
    expect(() => qualityStore.appendEvent({ runId: run.id, snapshotId: snap.id, kind: 'initial_review', actor: 'agent:Review', dedupeKey: 'init:1', body: { version: 1, stepIndex: 1, attempt: 1, pass: 1, candidateDigest: DIGEST_A, findings: [{ severity: 'grave' }] } }))
      .toThrow(/findings\[0\]/);
    expect(qualityStore.appendEvent({ runId: run.id, snapshotId: snap.id, kind: 'scope', actor: 'server', dedupeKey: 'scope:2', body: scopeBody }).replayed).toBe(false);
  });

  it('reports a stored review event whose body breaks its guard as corrupt, not as evidence', () => {
    const { db, runStore, qualityStore } = setupDb();
    const run = makeRun(runStore);
    const snap = qualityStore.latestSnapshot(run.id);
    db.prepare(`INSERT INTO quality_events (id, run_id, snapshot_id, seq, kind, actor, dedupe_key, body, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), run.id, snap.id, 1, 'reconciliation', 'agent:Review', 'rec-1',
      JSON.stringify({ version: 1, stepIndex: 1, attempt: 1, pass: 0, candidateDigest: DIGEST_A }), '2026-12-16T09:02:00.000Z');
    const inspected = qualityStore.readRunHistory(run.id);
    expect(inspected.events).toEqual([]);
    expect(inspected.corruptRecords[0]).toMatchObject({ table: 'quality_events', field: 'body', message: expect.stringMatching(/pass/) });
  });
});

it.each(['check','initial_test'])('rejects malformed %s envelopes on append and hydration and rolls back partial batches', kind => {
  const {db,runStore,qualityStore:store} = setupDb();
  try {
    const runId = makeRun(runStore).id;
    const snapshotId = store.appendSnapshot(runId,{digest:DIGEST_B,body:{version:1}}).id;
    const proof = {checkId:'A1',risk:'suite',scenario:'Submit',assertion:'Accepted',expectedFailure:'Rejected',
      observed:'Accepted',outcome:'pass',procedure:'Run acceptance',evidence:'suite.js',disposition:null,
      contract:null,baseline:null,repair:null};
    const body = {protocol:'test-v1',stepIndex:2,attempt:1,pass:1,candidateDigest:DIGEST_A,
      snapshotDigest:DIGEST_B,checkId:'A1',outcome:'pass',proof};
    const entry = {runId,snapshotId,kind,actor:'agent:Test',dedupeKey:'a',body};
    for (const field of Object.keys(body)) {
      expect(() => store.appendEvent({...entry,body:{...body,[field]:null}}),field).toThrow(/PROOF/);
    }
    for (const patch of [{checkId:'wrong'},{outcome:'fail'},{attempt:0},{stepIndex:-1},{pass:0},
      {candidateDigest:'bad'},{snapshotDigest:DIGEST_A},{proof:{...proof,observed:''}}]) {
      expect(() => store.appendEvent({...entry,body:{...body,...patch}})).toThrow(/PROOF/);
    }
    const artifact={...proof,evidence:'.codedeck/runs/abcdef12/results.json'};
    for (const patch of [{proof:artifact},{proof:artifact,evidenceDigest:null},{proof:artifact,evidenceDigest:'bad'},{evidenceDigest:DIGEST_A}]) {
      expect(() => store.appendEvent({...entry,body:{...body,...patch}})).toThrow(/PROOF/);
    }
    expect(() => store.appendChecks([entry,{...entry,dedupeKey:'b',body:{...body,attempt:0}}])).toThrow();
    expect(store.listEvents(runId)).toHaveLength(0);
    store.appendChecks([entry]);
    db.prepare('INSERT INTO quality_events SELECT ?,run_id,snapshot_id,2,kind,actor,?, ?,created_at FROM quality_events')
      .run(randomUUID(),'bad',JSON.stringify({...body,proof:{...proof,contract:{}}}));
    expect(store.readEvents(runId).corruptRecords).toHaveLength(1);
    expect(() => store.listEvents(runId,{strict:true})).toThrow(/PROOF/);
  } finally { db.close(); }
});

describe('closure ledger', () => {
  const valid = { version: 1, stepIndex: 0, attempt: 1, stage: 'completion', status: 'verified',
    candidateDigest: DIGEST_A, route: null, reasons: [], deferrals: [] };

  it('reads the last completion decision by itself, and refuses a damaged one', () => {
    const { db, runStore, qualityStore } = setupDb();
    try {
      const runId = makeRun(runStore).id;
      const snapshotId = qualityStore.latestSnapshot(runId).id;
      expect(qualityStore.latestClosure(runId)).toBeNull();
      for (const attempt of [1, 2]) qualityStore.appendEvent({ runId, snapshotId, kind: 'closure', actor: 'server', dedupeKey: 'c' + attempt, body: { ...valid, attempt } });
      expect(qualityStore.latestClosure(runId).body.attempt).toBe(2);
      db.prepare('INSERT INTO quality_events VALUES (?, ?, ?, 3, ?, ?, ?, ?, ?)').run(
        randomUUID(), runId, snapshotId, 'closure', 'server', 'bad', JSON.stringify({ ...valid, stage: 'ok' }), new Date().toISOString());
      expect(() => qualityStore.latestClosure(runId)).toThrow(/closure/);
      expect(() => qualityStore.latestClosure('nope')).toThrow(/runId/);
    } finally { db.close(); }
  });

  it.each([
    ['version', 2], ['stepIndex', -1], ['attempt', 0], ['stage', 'ok'], ['status', 'ok'],
    ['candidateDigest', null], ['candidateDigest', 'a'], ['route', 'unknown'], ['route', 'owner'],
    ['reasons', null], ['reasons', [' ']], ['deferrals', null], ['deferrals', [1]], ['deferrals', ['open']],
    ['extra', 1], ['stage', 'limit'], ['status', 'deferred'], ['status', 'blocked'], ['actor', 'agent:Tester'],
  ])('rejects invalid closure %s=%j on append and hydrate', (key, value) => {
    const { db, runStore, qualityStore } = setupDb();
    try {
      const runId = makeRun(runStore).id;
      const snapshotId = qualityStore.latestSnapshot(runId).id;
      const actor = key === 'actor' ? value : 'server';
      const body = key === 'actor' ? valid : { ...valid, [key]: value };
      expect(() => qualityStore.appendEvent({ runId, snapshotId, kind: 'closure', actor, dedupeKey: 'bad', body })).toThrow(/closure/);
      db.prepare('INSERT INTO quality_events VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)').run(
        randomUUID(), runId, snapshotId, 'closure', actor, 'bad', JSON.stringify(body), new Date().toISOString());
      expect(() => qualityStore.listEvents(runId, { strict: true })).toThrow(/closure/);
    } finally { db.close(); }
  });
});

it.each([{findings:null}, ...['location','severity','check','consequence'].map(key=>({findings:[
  {location:'a:1',severity:'high',check:'run',consequence:'lost',[key]:' '},
]}))])('rejects malformed reconciliation findings %j', ({findings}) => {
  const {runStore, qualityStore} = setupDb();
  const run = makeRun(runStore);
  expect(()=>qualityStore.appendEvent({
    runId:run.id,snapshotId:qualityStore.latestSnapshot(run.id).id,kind:'reconciliation',actor:'agent:Review',dedupeKey:'final',
    body:{version:1,stepIndex:1,attempt:1,pass:1,candidateDigest:DIGEST_A,findings},
  })).toThrow(/findings/);
});
