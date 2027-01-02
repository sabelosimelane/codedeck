/** Holds, their answers and what the board recorded about a repair, in the quality journal of a measured run. */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ANSWER_KIND, OBJECTIVE_KINDS, RECOVERY_KIND, validateObjectiveRecord } from '../../shared/objective-records.mjs';
import { NOT_OBJECTIVE } from '../pipelines/objective-journal.js';
import { createRunStore } from '../pipelines/run-store.js';

const START = '2026-03-01T10:00:00.000Z';
const BOARD = '00000000-0000-4000-8000-000000000061';
const cleanup = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(fn => fn()); });

function open(file = ':memory:') {
  const db = new Database(file);
  cleanup.push(() => { if (db.open) db.close(); });
  const runs = createRunStore(db, { now: () => START, interruptOnStart: false });
  return { db, runs, journal: runs.quality.objectives };
}
function seed(runs, objective = { version: 'objective-v1', continuesRunId: null }) {
  const workflowId = randomUUID();
  return runs.create({
    requestId: 'req-' + randomUUID().slice(0, 8), workflowId, project: 'Demo', host: 'local', input: 'Show the total',
    status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: {
      workflowId, workflowName: 'Build', workflowRevision: 4, agentsDecide: false, progressFile: null, notesDir: null, inputMode: 'descriptive', team: null,
      steps: [{ kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' }, readOnly: false, approval: false,
        askOwner: false, agent: { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' } }],
    },
    steps: [{ status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 }],
    homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/x', baseCommit: '1'.repeat(40), worktreeState: 'present',
    worktreeDetail: null, inputRequest: null, taskId: null, attachments: [], finishedAt: null,
    qualitySnapshot: { digest: 'a'.repeat(64), body: { version: 1, requirements: [{ id: 'R1', excerpt: 'Shows the total', applicability: 'required', critical: false }], dependencies: [], decisions: [] } },
    ...(objective && { objective }),
  });
}

const bodies = {
  repair_chain: { key: 'session.fresh', risk: 'recovery', episode: 1, reopens: null, source: 'verify', originalOwner: 'm1', used: 0, priorFailed: [] },
  repair_hold: { generation: 1, reason: 'specialist_failed', questionId: 'Q3', question: 'Repair blocked: which way?', options: ['Go on'], remaining: ['late write'], attempts: 0 },
  repair_attempt: { n: 1, stage: 'repair', assignee: 'm1', replaces: null, pieces: ['P1'] },
  repair_diagnosis: { digest: 'b'.repeat(64), missed: 'The last wait', approach: 'Read once', why: 'No second read', callers: 'The form', regressions: [] },
  repair_answer: { questionId: 'Q3', generation: 1, operationId: null, answer: 'Use the fixture', via: 'terminal' },
  repair_outcome: { n: 4, result: 'verified', evidence: 'verify:2', reason: null },
  recovery_scope: { ready: 1, held: 2, holds: [{ ruleId: 'R1', pieces: ['P1'], dependants: ['P2'], free: ['P3'] }] },
};
function world() {
  const w = open();
  const run = seed(w.runs);
  let next = 0;
  const row = (kind, body = {}, extra = {}) => ({
    seq: extra.seq ?? (next += 1), at: START, kind, subject: kind === 'recovery_scope' ? 'board' : 'R1', actor: kind === 'repair_answer' ? 'owner' : 'service',
    boardId: BOARD, workflowRunId: run.id, stepIndex: 0, attempt: 1, round: 1, body: { ...bodies[kind], ...body }, ...extra,
  });
  const put = (...args) => w.journal.appendRecovery(run.id, row(...args));
  const answer = (hold, extra = {}) => ({ operationId: randomUUID(), questionId: hold.questionId, generation: hold.generation, revision: hold.revision, answer: 'Go on', ...extra });
  const held = () => { put('repair_chain'); put('repair_hold'); return w.journal.holds(run.id)[0]; };
  return { ...w, run, row, put, answer, held };
}
const refusal = fn => {
  try { fn(); } catch (error) { return { status: error.status, field: error.field }; }
  throw new Error('expected a refusal');
};

describe('adaptive-recovery journal: what the board recorded', () => {
  it('stores each row once and refuses the same number with other content', () => {
    const { journal, run, row } = world();
    const first = row('repair_chain');
    expect(journal.appendRecovery(run.id, first)).toMatchObject({ replayed: false, event: { kind: RECOVERY_KIND, actor: 'server', body: {
      version: 1, objectiveId: run.id, boardId: BOARD, sourceSeq: 1, kind: 'repair_chain', subject: 'R1', actor: 'service', round: 1, stepIndex: 0, attempt: 1, at: START, body: bodies.repair_chain } } });
    expect(journal.appendRecovery(run.id, first).replayed).toBe(true);
    expect(refusal(() => journal.appendRecovery(run.id, { ...first, body: { ...first.body, risk: null } }))).toEqual({ status: 409, field: 'sourceSeq' });
    expect(journal.recovery(run.id)).toHaveLength(1);
    expect(journal.recoveryHighWater(run.id)).toBe(1);
  });

  it('refuses a row that is older than what was read, of another run, step or shape', () => {
    const { journal, run, row, runs, put } = world();
    expect(journal.recoveryHighWater(run.id)).toBe(0);
    put('repair_chain', {}, { seq: 5 });
    expect(refusal(() => put('recovery_scope', {}, { seq: 4 }))).toEqual({ status: 409, field: 'sourceSeq' });
    expect(refusal(() => put('recovery_scope', {}, { seq: 6, workflowRunId: BOARD }))).toEqual({ status: 409, field: 'workflowRunId' });
    expect(refusal(() => put('recovery_scope', {}, { seq: 6, stepIndex: 1 }))).toEqual({ status: 409, field: 'stepIndex' });
    expect(refusal(() => put('recovery_scope', { ready: -1 }, { seq: 6 }))).toEqual({ status: 400, field: 'body' });
    expect(refusal(() => put('repair_hold', {}, { seq: 6, subject: 'R2' }))).toEqual({ status: 409, field: 'subject' });
    expect(refusal(() => journal.appendRecovery(seed(runs, null).id, row('repair_chain')))).toEqual({ status: 404, field: 'runId' });
    expect(journal.recoveryHighWater(run.id)).toBe(5);
  });

  it('describes a hold with its rule, attempts, scope and question', () => {
    const { journal, run, put, held } = world();
    const [hold, record] = [held(), journal.recovery(run.id).at(-1)];
    expect(hold).toEqual({
      questionId: `${BOARD}:Q3`, boardId: BOARD, boardQuestionId: 'Q3', ruleId: 'R1', key: 'session.fresh', risk: 'recovery', generation: 1, revision: record.seq,
      reason: 'specialist_failed', question: 'Repair blocked: which way?', options: ['Go on'], remaining: ['late write'], attempts: [], scope: null, state: 'open', answer: null, seq: record.seq, createdAt: START,
    });
    expect(journal.board(run.id)).toBeNull();
    put('recovery_scope');
    expect(journal.holds(run.id)[0].scope).toEqual({ pieces: ['P1'], dependants: ['P2'], free: ['P3'] });
    expect(journal.board(run.id)).toEqual({ ready: 1, held: 2 });
    put('recovery_scope', { ready: 0, held: 0, holds: [] });
    expect(journal.board(run.id)).toEqual({ ready: 0, held: 0 });
  });

  it('lists the attempts of a hold with the approach and the last result of each', () => {
    const { journal, runs, run, put, row } = world();
    put('repair_chain');
    put('repair_attempt');
    put('repair_outcome', { n: 1, result: 'merged', evidence: 'merge:1:P1' });
    put('repair_outcome', { n: 1, result: 'failed', evidence: 'verify:1' });
    put('repair_diagnosis');
    put('repair_attempt', { n: 2, stage: 'redesign' });
    // The rest is recorded for the next run on the same board, among the records of another rule.
    const later = seed(runs, { version: 'objective-v1', continuesRunId: run.id });
    const go = (kind, body, extra) => journal.appendRecovery(later.id, row(kind, body, { workflowRunId: later.id, ...extra }));
    go('repair_outcome', { n: 2, result: 'unable', evidence: 'unable:P1:2', reason: 'No safe way' });
    go('repair_attempt', { n: 3, stage: 'specialist', assignee: 'm3' });
    go('repair_diagnosis', { approach: 'Ask the store' });
    go('repair_chain', { key: 'form.focus' }, { subject: 'R2' });
    go('repair_attempt', {}, { subject: 'R2' });
    go('repair_outcome', { n: 3, result: 'failed', evidence: 'verify:3' });
    go('repair_hold', { attempts: 3 });
    expect(journal.holds(later.id)[0].attempts).toEqual([
      { n: 1, stage: 'repair', assignee: 'm1', approach: null, result: 'failed', evidence: 'verify:1' },
      { n: 2, stage: 'redesign', assignee: 'm1', approach: 'Read once', result: 'unable', evidence: 'unable:P1:2' },
      { n: 3, stage: 'specialist', assignee: 'm3', approach: 'Ask the store', result: 'failed', evidence: 'verify:3' },
    ]);
    go('repair_attempt', { n: 4, stage: 'owner' });
    expect(journal.holds(later.id)[0].attempts).toHaveLength(3);
  });

  it('knows the rule of a hold that was first recorded for an earlier run on the same board', () => {
    const { journal, runs, run, row, put } = world();
    put('repair_chain');
    const later = seed(runs, { version: 'objective-v1', continuesRunId: run.id });
    journal.appendRecovery(later.id, row('repair_hold', {}, { workflowRunId: later.id }));
    expect(journal.holds(later.id)[0]).toMatchObject({ key: 'session.fresh', risk: 'recovery', state: 'open' });
    expect(journal.holds(run.id)).toEqual([]);
  });
});

describe('adaptive-recovery journal: the owner answers a hold', () => {
  it('records an answer once and gives the same revision to a lost reply, whatever changed since', () => {
    const { journal, run, answer, held, put } = world();
    const given = answer(held());
    const first = journal.appendAnswer(run.id, given);
    expect(first).toMatchObject({ replayed: false, event: { kind: ANSWER_KIND, actor: 'owner', body: { version: 1, objectiveId: run.id, ...given } } });
    expect(first.revision).toBe(first.event.seq);
    expect(journal.holds(run.id)[0]).toMatchObject({ state: 'answered', answer: 'Go on', revision: first.revision });
    expect(journal.pendingAnswers(run.id)).toEqual([expect.objectContaining({ ...given, boardId: BOARD, boardQuestionId: 'Q3', question: 'Repair blocked: which way?' })]);
    put('repair_answer', { via: 'host', operationId: given.operationId, answer: given.answer });
    put('repair_hold', { generation: 2, questionId: 'Q4' });
    expect(journal.appendAnswer(run.id, given)).toEqual({ ...first, replayed: true });
    expect(journal.holds(run.id).map(hold => hold.state)).toEqual(['applied', 'open']);
    expect(journal.pendingAnswers(run.id)).toEqual([]);
    // What the owner said stays on record, whatever became of it.
    expect(journal.answers(run.id)).toEqual([first.event]);
  });

  it('takes one of two answers that race for the question', () => {
    const { journal, run, answer, held } = world();
    const hold = held();
    journal.appendAnswer(run.id, answer(hold));
    expect(refusal(() => journal.appendAnswer(run.id, answer(hold, { answer: 'Stop here' })))).toEqual({ status: 409, field: 'questionId' });
    expect(journal.holds(run.id)[0].answer).toBe('Go on');
  });

  it('refuses a reused operation, an old revision or generation, an unknown question and a bad answer', () => {
    const { journal, run, answer, held, put } = world();
    const hold = held();
    const given = answer(hold);
    const refused = extra => refusal(() => journal.appendAnswer(run.id, answer(hold, extra)));
    expect(refused({ revision: hold.revision + 1 })).toEqual({ status: 409, field: 'revision' });
    expect(refused({ generation: 2 })).toEqual({ status: 409, field: 'generation' });
    expect(refused({ questionId: `${BOARD}:Q9` })).toEqual({ status: 404, field: 'questionId' });
    for (const bad of [{ answer: ' ' }, { answer: 'a'.repeat(1001) }, { answer: 'a\x1b[201~' }, { operationId: 'x' }, { questionId: 'Q3' }, { extra: 1 }]) expect(refused(bad)).toEqual({ status: 400, field: 'body' });
    // Something else that is recorded for the run does not make the question another one.
    put('recovery_scope');
    journal.appendAnswer(run.id, given);
    expect(refusal(() => journal.appendAnswer(run.id, { ...given, answer: 'Another' }))).toEqual({ status: 409, field: 'operationId' });
  });

  it.each([
    ['held again', w => w.put('repair_hold', { generation: 2, questionId: 'Q4' })],
    ['verified', w => w.put('repair_outcome')],
  ])('closes a question whose rule was %s, and never hands over its answer', (_why, change) => {
    const w = world();
    const hold = w.held();
    w.journal.appendAnswer(w.run.id, w.answer(hold));
    change(w);
    expect(w.journal.holds(w.run.id)[0]).toMatchObject({ state: 'superseded', answer: 'Go on' });
    expect(w.journal.pendingAnswers(w.run.id)).toEqual([]);
    expect(refusal(() => w.journal.appendAnswer(w.run.id, w.answer(hold)))).toEqual({ status: 409, field: 'questionId' });
  });

  it('shows an answer typed into the terminal, and the one given here as superseded by it', () => {
    const typed = world();
    typed.held();
    typed.put('repair_answer');
    expect(typed.journal.holds(typed.run.id)[0]).toMatchObject({ state: 'applied', answer: 'Use the fixture' });
    const both = world();
    both.journal.appendAnswer(both.run.id, both.answer(both.held()));
    both.put('repair_answer');
    expect(both.journal.holds(both.run.id)[0]).toMatchObject({ state: 'superseded', answer: 'Go on' });
    expect(both.journal.pendingAnswers(both.run.id)).toEqual([]);
  });

  it('keeps the hold and its answer after a restart', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'adaptive-recovery-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'deck.db');
    const before = open(file);
    const run = seed(before.runs);
    const row = (seq, kind) => ({ seq, at: START, kind, subject: 'R1', actor: 'service', boardId: BOARD, workflowRunId: run.id, stepIndex: 0, attempt: 1, round: 1, body: bodies[kind] });
    before.journal.appendRecovery(run.id, row(1, 'repair_chain'));
    before.journal.appendRecovery(run.id, row(2, 'repair_hold'));
    const [hold] = before.journal.holds(run.id);
    before.journal.appendAnswer(run.id, { operationId: randomUUID(), questionId: hold.questionId, generation: 1, revision: hold.revision, answer: 'Go on' });
    const [holds, pending] = [before.journal.holds(run.id), before.journal.pendingAnswers(run.id)];
    before.db.close();
    const after = open(file).journal;
    expect(after.holds(run.id)).toEqual(holds);
    expect(after.pendingAnswers(run.id)).toEqual(pending);
  });
});

describe('adaptive-recovery journal: everything else stays as it was', () => {
  it('leaves the records out of the figures and of the older readers', () => {
    const { db, runs, journal, run, answer, held } = world();
    const before = [journal.read(run.id), runs.quality.listEvents(run.id)];
    journal.appendAnswer(run.id, answer(held()));
    expect([journal.read(run.id), runs.quality.listEvents(run.id)]).toEqual(before);
    expect(OBJECTIVE_KINDS).toEqual(['objective', 'measurement', 'acceptance']);
    const kinds = db.prepare(`SELECT DISTINCT kind FROM quality_events e WHERE ${NOT_OBJECTIVE}`).pluck().all();
    expect(kinds).not.toContain(RECOVERY_KIND);
    expect(kinds).not.toContain(ANSWER_KIND);
  });

  it('refuses a stored record that was changed, naming the row', () => {
    const { db, journal, run, held } = world();
    held();
    db.exec('DROP TRIGGER quality_events_no_update');
    db.prepare("UPDATE quality_events SET body = json_set(body, '$.body.generation', 0) WHERE kind = 'recovery' AND json_extract(body, '$.kind') = 'repair_hold'").run();
    expect(() => journal.holds(run.id)).toThrow(/quality_events row .* body/);
  });

  it.each(['version', 'objectiveId', 'boardId', 'sourceSeq', 'kind', 'subject', 'actor', 'round', 'stepIndex', 'attempt', 'at', 'body'])('needs %s in a repair record', field => {
    const { journal, run, put } = world();
    put('repair_chain');
    const { [field]: _gone, ...rest } = journal.recovery(run.id)[0].body;
    expect(() => validateObjectiveRecord(RECOVERY_KIND, rest)).toThrow(field);
  });

  it('uses indexes rather than full-table scans for objective openings, recovery rules, and per-run kind queries', () => {
    const { db, run } = world();
    const plan = (sql, ...params) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join(' | ');

    const openedPlan = plan("SELECT * FROM quality_events WHERE kind = 'objective' AND dedupe_key = ? ORDER BY rowid", 'objective:intake');
    expect(openedPlan).toMatch(/SEARCH quality_events USING INDEX/);
    expect(openedPlan).not.toMatch(/SCAN quality_events/);

    const rulePlan = plan(
      "SELECT * FROM quality_events WHERE kind = 'recovery' AND json_extract(body, '$.boardId') = ? AND json_extract(body, '$.subject') = ? ORDER BY json_extract(body, '$.sourceSeq')",
      'b1', 'R1',
    );
    expect(rulePlan).toMatch(/SEARCH quality_events USING INDEX/);
    expect(rulePlan).not.toMatch(/SCAN quality_events/);

    const perRunKindPlan = plan("SELECT * FROM quality_events WHERE run_id = ? AND kind = 'recovery' ORDER BY seq", run.id);
    expect(perRunKindPlan).toMatch(/idx_quality_events_run_kind_seq/);
  });
});
