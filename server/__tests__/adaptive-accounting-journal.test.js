import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OBJECTIVE_KINDS, validateObjectiveRecord, validateObjectiveStart, validateReceipt } from '../../shared/objective-records.mjs';
import { createRunStore } from '../pipelines/run-store.js';

const DIGEST = 'a'.repeat(64);
const CANDIDATE = 'c'.repeat(64);
const START = '2026-03-01T10:00:00.000Z';
const END = '2026-03-01T10:06:00.000Z';
const cleanup = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(fn => fn()); });

function open(file = ':memory:') {
  const db = new Database(file);
  cleanup.push(() => { if (db.open) db.close(); });
  return { db, runs: createRunStore(db, { now: () => START, interruptOnStart: false }) };
}

const requirement = (id, extra = {}) => ({ id, excerpt: 'Shows the total', applicability: 'required', critical: false, ...extra });

function seed(runs, { objective, requirements = [requirement('R1', { critical: true }), requirement('R2')], ...overrides } = {}) {
  const workflowId = randomUUID();
  return runs.create({
    requestId: 'req-' + randomUUID().slice(0, 8), workflowId, project: 'Demo', host: 'local', input: 'Private words of the request',
    status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: {
      workflowId, workflowName: 'Build', workflowRevision: 4, agentsDecide: false, progressFile: null, notesDir: null,
      inputMode: 'descriptive', team: null,
      steps: [{ kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' }, readOnly: false, approval: false,
        askOwner: false, agent: { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' } }],
    },
    steps: [{ status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 }],
    homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/x', baseCommit: '1'.repeat(40), worktreeState: 'present',
    worktreeDetail: null, inputRequest: null, taskId: null, attachments: [], finishedAt: null,
    qualitySnapshot: { digest: DIGEST, body: { version: 1, requirements, dependencies: [], decisions: [] } },
    ...(objective && { objective }),
    ...overrides,
  });
}
const intake = { version: 'objective-v1', continuesRunId: null };

const receipt = (objectiveId, extra = {}) => ({
  version: 1, objectiveId, sourceId: 'turn-1', sourceSeq: 7, source: 'member', phase: 'closed', container: false, role: 'implementation',
  stepIndex: 0, attempt: 1, boardId: 'board-1', round: 1, memberId: 'm1', turn: 1, sessionKey: 'd'.repeat(64), startedAt: START, endedAt: END,
  outcome: 'completed', usage: { basis: 'delta', shared: false, input: 100, output: 20, cacheRead: 60, reasoning: 5 },
  cost: { amount: 0.5, currency: 'USD' }, missing: [], supersedes: null, ...extra,
});
const openedReceipt = (id, extra = {}) => receipt(id, {
  phase: 'opened', sourceSeq: 6, endedAt: null, outcome: null, usage: null, cost: null,
  missing: ['endedAt', 'outcome', 'usage', 'cost'].map(field => ({ field, reason: 'turn_open' })), ...extra,
});

function complete(runs, run, patch = {}) {
  const { event } = runs.quality.appendEvent({
    runId: run.id, snapshotId: runs.quality.latestSnapshot(run.id).id, kind: 'closure', actor: 'server', dedupeKey: 'closure:' + randomUUID(),
    body: { version: 1, stepIndex: 0, attempt: 1, stage: 'completion', status: 'verified', candidateDigest: CANDIDATE, route: null, reasons: [], deferrals: [], ...patch },
  });
  return event;
}
const acceptance = (objectiveId, verificationId, revision, extra = {}) => ({
  version: 1, objectiveId, operationId: randomUUID(), verificationId, candidateDigest: CANDIDATE, revision, decision: 'accepted', reason: null, ...extra,
});
const refusal = (fn) => {
  try { fn(); } catch (error) { return { status: error.status, field: error.field, message: error.message }; }
  throw new Error('expected a refusal');
};

describe('adaptive-accounting objective records', () => {
  const valid = {
    objective: { version: 1, objectiveId: randomUUID(), relation: 'intake', predecessorRunId: null, purpose: 'work', workflowId: randomUUID(), workflowRevision: 1,
      sourceDigest: DIGEST, policyDigest: DIGEST, scopeRevision: 1, intent: 'deliver', criteria: [{ id: 'R1', risk: null }], registeredAt: START },
    measurement: receipt(randomUUID()),
    acceptance: acceptance(randomUUID(), randomUUID(), 3),
  };
  const wrong = {
    objective: { version: 2, objectiveId: 'x', relation: 'copy', predecessorRunId: 'x', purpose: 'trial', workflowId: null, workflowRevision: 0, sourceDigest: 'x', policyDigest: null,
      scopeRevision: 0, intent: 'plan', criteria: [], registeredAt: '2026-03-01' },
    measurement: { version: 2, objectiveId: null, sourceId: ' ', sourceSeq: -1, source: 'other', phase: 'paused', container: 'no', role: 'boss', stepIndex: 33, attempt: 0,
      boardId: '', round: 0, memberId: '', turn: 0, sessionKey: 'plain-session', startedAt: 'today', endedAt: '2026-03-01T09:59:59.999Z', outcome: '',
      usage: { basis: 'delta', shared: false, input: 1.5, output: 1, cacheRead: 0, reasoning: 0 }, cost: { amount: -1, currency: 'USD' }, missing: [{ field: 'usage' }], supersedes: '' },
    acceptance: { version: 2, objectiveId: 'x', operationId: 'x', verificationId: 'x', candidateDigest: 'x', revision: 0, decision: 'maybe', reason: ' ' },
  };
  it('names the three kinds and accepts a valid record of each', () => {
    expect(OBJECTIVE_KINDS).toEqual(['objective', 'measurement', 'acceptance']);
    for (const kind of OBJECTIVE_KINDS) expect(validateObjectiveRecord(kind, valid[kind])).toEqual(valid[kind]);
    expect(() => validateObjectiveRecord('closure', {})).toThrow('kind');
  });
  for (const kind of ['objective', 'measurement', 'acceptance']) {
    it.each(Object.keys(valid[kind]))(kind + ' requires a valid %s', field => {
      const { [field]: _, ...without } = valid[kind];
      expect(() => validateObjectiveRecord(kind, without)).toThrow(field);
      expect(() => validateObjectiveRecord(kind, { ...valid[kind], [field]: wrong[kind][field] })).toThrow(field);
    });
    it(kind + ' refuses an unknown field and something that is not an object', () => {
      expect(() => validateObjectiveRecord(kind, { ...valid[kind], prompt: 'text' })).toThrow('prompt');
      for (const value of [null, [], 'x']) expect(() => validateObjectiveRecord(kind, value)).toThrow(kind);
    });
  }
  it('needs a reason for a measurement that is not there, and keeps an observed zero', () => {
    const base = valid.measurement;
    for (const field of ['startedAt', 'endedAt', 'usage', 'cost'])
      expect(() => validateReceipt({ ...base, [field]: null })).toThrow(field);
    expect(() => validateReceipt({ ...base, usage: { ...base.usage, output: null } })).toThrow('usage.output');
    expect(validateReceipt({ ...base, usage: null, missing: [{ field: 'usage', reason: 'not_reported' }] }).usage).toBeNull();
    const zero = { ...base.usage, input: 0, output: 0, cacheRead: 0, reasoning: 0 };
    expect(validateReceipt({ ...base, usage: zero, cost: { amount: 0, currency: 'USD' } }).usage).toEqual(zero);
    expect(() => validateReceipt({ ...base, missing: [{ field: 'usage', reason: 'not_reported' }] })).toThrow('missing');
    expect(() => validateReceipt({ ...base, usage: { ...base.usage, cacheRead: 101 } })).toThrow('usage.cacheRead');
    expect(() => validateReceipt({ ...base, usage: { ...base.usage, reasoning: 21 } })).toThrow('usage.reasoning');
    expect(() => validateReceipt({ ...openedReceipt(base.objectiveId), endedAt: END })).toThrow('endedAt');
    expect(() => validateReceipt({ ...base, supersedes: base.sourceId })).toThrow('supersedes');
  });
  it('ties the relation to its predecessor and a withdrawal to its reason', () => {
    expect(() => validateObjectiveRecord('objective', { ...valid.objective, relation: 'continuation' })).toThrow('predecessorRunId');
    expect(() => validateObjectiveRecord('objective', { ...valid.objective, predecessorRunId: randomUUID() })).toThrow('predecessorRunId');
    expect(() => validateObjectiveRecord('objective', { ...valid.objective, criteria: [{ id: 'R1', risk: null }, { id: 'R1', risk: null }] })).toThrow('criteria');
    expect(() => validateObjectiveRecord('acceptance', { ...valid.acceptance, decision: 'withdrawn' })).toThrow('reason');
    expect(() => validateObjectiveRecord('acceptance', { ...valid.acceptance, reason: 'x'.repeat(1001) })).toThrow('reason');
  });
  it('accepts only the start field of the contract', () => {
    expect(validateObjectiveStart(intake)).toEqual(intake);
    for (const value of [null, [], {}, { version: 'objective-v2', continuesRunId: null }, { version: 'objective-v1' }, { version: 'objective-v1', continuesRunId: 'x' }, { ...intake, extra: 1 }])
      expect(() => validateObjectiveStart(value)).toThrow('objective');
  });
});

describe('adaptive-accounting objective journal', () => {
  it('opens one objective with the run, from the pinned scope and without the request text', () => {
    const { db, runs } = open();
    const run = seed(runs, { objective: intake });
    const read = runs.quality.objectives.read(run.id);
    expect(read).toMatchObject({ objectiveId: run.id, revision: 2 });
    expect(read.records).toHaveLength(1);
    expect(read.records[0]).toMatchObject({ seq: 1, kind: 'objective', actor: 'server', body: {
      objectiveId: run.id, relation: 'intake', predecessorRunId: null, purpose: 'work', workflowId: run.workflowId, workflowRevision: 4, sourceDigest: DIGEST,
      scopeRevision: 1, intent: 'deliver', criteria: [{ id: 'R1', risk: 'critical' }, { id: 'R2', risk: null }], registeredAt: START } });
    expect(JSON.stringify(db.prepare('SELECT body FROM quality_events').all())).not.toContain('Private words');
    expect(runs.quality.objectives.idOf(run.id)).toBe(run.id);
  });
  it('writes nothing for a run that did not ask for it', () => {
    const { db, runs } = open();
    const run = seed(runs);
    runs.quality.appendSnapshot(run.id, { digest: 'b'.repeat(64), body: { version: 1, requirements: [] } });
    expect(db.prepare('SELECT COUNT(*) AS n FROM quality_events').get().n).toBe(0);
    expect(runs.quality.objectives.read(run.id)).toBeNull();
    expect(runs.quality.objectives.idOf(run.id)).toBeNull();
    expect(runs.quality.objectives.runIds()).toEqual([]);
    expect(refusal(() => runs.quality.objectives.appendReceipt(run.id, receipt(run.id)))).toMatchObject({ status: 404 });
  });
  it('creates neither the run nor its objective when one of them fails', () => {
    const { db, runs } = open();
    expect(() => seed(runs, { objective: { version: 'objective-v1', continuesRunId: randomUUID() } })).toThrow('continuesRunId');
    expect(() => seed(runs, { objective: { version: 'objective-v9', continuesRunId: null } })).toThrow('objective');
    expect(runs.list()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM quality_events').get().n).toBe(0);
  });
  it('gives a request without listed criteria one criterion, and leaves optional ones out', () => {
    const { runs } = open();
    const none = seed(runs, { objective: intake, requirements: [] });
    const some = seed(runs, { objective: intake, requirements: [requirement('R1'), requirement('R2', { applicability: 'optional' })] });
    const criteria = run => runs.quality.objectives.read(run.id).records[0].body.criteria;
    expect(criteria(none)).toEqual([{ id: 'request', risk: null }]);
    expect(criteria(some)).toEqual([{ id: 'R1', risk: null }]);
  });
  it('keeps the objective over a chain of continuations and refuses another project, purpose or a run without one', () => {
    const { runs } = open();
    const first = seed(runs, { objective: intake });
    const next = (id, extra) => seed(runs, { objective: { version: 'objective-v1', continuesRunId: id }, ...extra });
    const second = next(first.id);
    const third = next(second.id);
    const { objectives } = runs.quality;
    expect([first, second, third].map(run => objectives.idOf(run.id))).toEqual([first.id, first.id, first.id]);
    expect(objectives.read(third.id).records[0].body).toMatchObject({ relation: 'continuation', predecessorRunId: second.id });
    expect(objectives.runsOf(first.id)).toEqual([first.id, second.id, third.id]);
    expect(objectives.runIds()).toEqual([first.id, second.id, third.id]);
    expect(refusal(() => next(first.id, { project: 'Other' }))).toMatchObject({ status: 400, field: 'objective.continuesRunId' });
    expect(refusal(() => next(first.id, { purpose: 'eval' }))).toMatchObject({ status: 400, field: 'objective.continuesRunId' });
    expect(refusal(() => next(seed(runs).id))).toMatchObject({ status: 400, field: 'objective.continuesRunId' });
  });
  it('records a later scope beside the original one', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    runs.quality.appendSnapshot(run.id, { digest: 'b'.repeat(64), body: { version: 1, requirements: [requirement('R1'), requirement('R9')] } });
    const { records, revision } = runs.quality.objectives.read(run.id);
    expect(records.map(one => one.body.relation)).toEqual(['intake', 'scope']);
    expect(records[0].body.criteria.map(one => one.id)).toEqual(['R1', 'R2']);
    expect(records[1].body).toMatchObject({ scopeRevision: 2, sourceDigest: 'b'.repeat(64), registeredAt: START, criteria: [{ id: 'R1', risk: null }, { id: 'R9', risk: null }] });
    expect(revision).toBe(3);
  });
  it('stores a receipt once, refuses the same source with other facts and never moves the revision', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    const { objectives } = runs.quality;
    expect(objectives.appendReceipt(run.id, openedReceipt(run.id)).replayed).toBe(false);
    const stored = objectives.appendReceipt(run.id, receipt(run.id));
    const again = objectives.appendReceipt(run.id, receipt(run.id));
    expect(again).toEqual({ replayed: true, event: stored.event });
    expect(refusal(() => objectives.appendReceipt(run.id, receipt(run.id, { endedAt: '2026-03-01T10:07:00.000Z' })))).toMatchObject({ status: 409 });
    expect(refusal(() => objectives.appendReceipt(run.id, receipt(run.id, { sourceId: 'turn-2', objectiveId: randomUUID() })))).toMatchObject({ status: 409, field: 'objectiveId' });
    expect(refusal(() => objectives.appendReceipt(run.id, receipt(run.id, { sourceId: 'turn-2', stepIndex: 1 })))).toMatchObject({ status: 409, field: 'stepIndex' });
    expect(refusal(() => objectives.appendReceipt(run.id, receipt(run.id, { sourceId: 'turn-2', cost: null })))).toMatchObject({ status: 400 });
    expect(objectives.read(run.id)).toMatchObject({ revision: 2, records: { length: 3 } });
  });
  it.each([['memberId', 'm2'], ['boardId', 'board-2'], ['attempt', 2], ['turn', 2], ['startedAt', '2026-03-01T10:00:01.000Z'], ['sessionKey', 'e'.repeat(64)]])(
    'refuses a closed turn whose %s differs from the opened one', (field, value) => {
      const { runs } = open();
      const run = seed(runs, { objective: intake });
      runs.quality.objectives.appendReceipt(run.id, openedReceipt(run.id));
      expect(refusal(() => runs.quality.objectives.appendReceipt(run.id, receipt(run.id, { [field]: value })))).toMatchObject({ status: 409, field });
    });
  it('learns the session of a turn when it closes', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    runs.quality.objectives.appendReceipt(run.id, openedReceipt(run.id, { sessionKey: null }));
    expect(runs.quality.objectives.appendReceipt(run.id, receipt(run.id)).replayed).toBe(false);
  });
  it.each([['opened', 'closed'], ['closed', 'opened']])('takes the role a turn turned out to have when it closed (%s first)', (...order) => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    const { objectives } = runs.quality;
    const rows = { opened: openedReceipt(run.id), closed: receipt(run.id, { role: 'coordination' }) };
    for (const phase of order) expect(objectives.appendReceipt(run.id, rows[phase]).replayed).toBe(false);
    expect(objectives.appendReceipt(run.id, rows.closed).replayed).toBe(true);
    expect(refusal(() => objectives.appendReceipt(run.id, { ...rows.closed, role: 'implementation' }))).toMatchObject({ status: 409, field: 'sourceId' });
  });
  it('corrects a receipt once, and only one that is there', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    const { objectives } = runs.quality;
    const correction = (sourceId, supersedes) => receipt(run.id, { sourceId, supersedes, role: 'verification' });
    expect(refusal(() => objectives.appendReceipt(run.id, correction('fix-1', 'turn-1')))).toMatchObject({ status: 409, field: 'supersedes' });
    objectives.appendReceipt(run.id, receipt(run.id));
    expect(objectives.appendReceipt(run.id, correction('fix-1', 'turn-1')).replayed).toBe(false);
    expect(objectives.appendReceipt(run.id, correction('fix-1', 'turn-1')).replayed).toBe(true);
    expect(refusal(() => objectives.appendReceipt(run.id, correction('fix-2', 'turn-1')))).toMatchObject({ status: 409, field: 'supersedes' });
    expect(objectives.read(run.id).records).toHaveLength(3);
  });
  it('knows how far the member receipts came, apart from the host ones', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    const { objectives } = runs.quality;
    expect(objectives.memberHighWater(run.id)).toBe(0);
    objectives.appendReceipt(run.id, receipt(run.id, { sourceSeq: 41 }));
    objectives.appendReceipt(run.id, receipt(run.id, { sourceId: 'turn-2', sourceSeq: 12 }));
    objectives.appendReceipt(run.id, receipt(run.id, { source: 'host', sourceId: 'step-0', sourceSeq: 900, boardId: null, round: null, memberId: null, turn: null }));
    expect(objectives.memberHighWater(run.id)).toBe(41);
  });
  it('records an acceptance of the verified candidate only, answers its replay first and lets it be withdrawn', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    const { objectives } = runs.quality;
    expect(refusal(() => objectives.appendAcceptance(run.id, acceptance(run.id, randomUUID(), 2)))).toMatchObject({ status: 409, field: 'verificationId' });
    const closure = complete(runs, run);
    const before = runs.get(run.id);
    expect(objectives.read(run.id).revision).toBe(3);
    const accept = acceptance(run.id, closure.id, 3);
    expect(refusal(() => objectives.appendAcceptance(run.id, { ...accept, revision: 2 }))).toMatchObject({ status: 409, field: 'revision' });
    expect(refusal(() => objectives.appendAcceptance(run.id, { ...accept, candidateDigest: DIGEST }))).toMatchObject({ status: 409, field: 'candidateDigest' });
    expect(refusal(() => objectives.appendAcceptance(run.id, { ...accept, decision: 'withdrawn', reason: 'Wrong total' }))).toMatchObject({ status: 409, field: 'decision' });
    const stored = objectives.appendAcceptance(run.id, accept);
    expect(stored).toMatchObject({ replayed: false, revision: 4, event: { kind: 'acceptance', actor: 'owner' } });
    const withdrawn = objectives.appendAcceptance(run.id, acceptance(run.id, closure.id, 4, { decision: 'withdrawn', reason: 'Wrong total' }));
    expect(withdrawn.revision).toBe(5);
    expect(objectives.appendAcceptance(run.id, accept)).toEqual({ ...stored, replayed: true });
    expect(refusal(() => objectives.appendAcceptance(run.id, { ...accept, decision: 'withdrawn', reason: 'x' }))).toMatchObject({ status: 409, field: 'operationId' });
    expect(objectives.appendAcceptance(run.id, acceptance(run.id, closure.id, 5)).revision).toBe(6);
    expect(runs.get(run.id)).toEqual(before);
    expect(runs.quality.latestClosure(run.id)).toEqual(closure);
  });
  it.each([['blocked result', { status: 'blocked', route: 'repair', reasons: ['A check failed'] }], ['later test', { stage: 'test' }]])(
    'refuses to accept a verdict replaced by a %s', (_, patch) => {
      const { runs } = open();
      const run = seed(runs, { objective: intake });
      const closure = complete(runs, run);
      complete(runs, run, patch);
      expect(refusal(() => runs.quality.objectives.appendAcceptance(run.id, acceptance(run.id, closure.id, 4)))).toMatchObject({ status: 409, field: 'verificationId' });
    });
  it('refuses to accept a verdict given on an earlier scope', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    const closure = complete(runs, run);
    runs.quality.appendSnapshot(run.id, { digest: 'b'.repeat(64), body: { version: 1, requirements: [requirement('R1')] } });
    expect(refusal(() => runs.quality.objectives.appendAcceptance(run.id, acceptance(run.id, closure.id, 4)))).toMatchObject({ status: 409, field: 'verificationId' });
  });
  it('keeps the new kinds out of every reader that was there before', () => {
    const { runs } = open();
    const run = seed(runs, { objective: intake });
    runs.quality.objectives.appendReceipt(run.id, receipt(run.id));
    const closure = complete(runs, run);
    expect(runs.quality.readRunHistory(run.id)).toMatchObject({ events: [closure], corruptRecords: [] });
    expect(runs.quality.listEvents(run.id, { strict: true })).toEqual([closure]);
    expect(runs.quality.queryRecords({ runIds: [run.id] })).toMatchObject({ data: [closure], corruptRecords: [], page: { totalElements: 1 } });
    for (const kind of OBJECTIVE_KINDS)
      expect(() => runs.quality.appendEvent({ runId: run.id, snapshotId: closure.snapshotId, kind, actor: 'server', dedupeKey: 'x', body: { a: 1 } })).toThrow('Unsupported event kind');
  });
  it('survives reopening the database', () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'objective-journal-'));
    cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
    const file = path.join(folder, 'test.db');
    const first = open(file);
    const run = seed(first.runs, { objective: intake });
    first.runs.quality.objectives.appendReceipt(run.id, receipt(run.id));
    const before = first.runs.quality.objectives.read(run.id);
    first.db.close();
    const { runs } = open(file);
    expect(runs.quality.objectives.read(run.id)).toEqual(before);
    expect(runs.quality.objectives.appendReceipt(run.id, receipt(run.id)).replayed).toBe(true);
  });
  it.each([
    ['body', '{'], ['body', '{"version":1}'], ['actor', 'owner'], ['created_at', 'yesterday'], ['dedupe_key', ' '], ['seq', 0], ['snapshot_id', 'x'], ['id', 'x'],
  ])('reports a stored record whose %s is damaged (%s), with its id', (column, value) => {
    const { db, runs } = open();
    const run = seed(runs, { objective: intake });
    const { event } = runs.quality.objectives.appendReceipt(run.id, receipt(run.id));
    db.pragma('foreign_keys = OFF');
    db.pragma('ignore_check_constraints = ON');
    db.exec('DROP TRIGGER quality_events_no_update');
    db.prepare(`UPDATE quality_events SET ${column} = ? WHERE id = ?`).run(value, event.id);
    expect(() => runs.quality.objectives.read(run.id)).toThrow(column === 'id' ? 'field id' : new RegExp(event.id + ' field ' + column));
  });
});
