import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createRunStore } from '../pipelines/run-store.js';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { createObjectivesRouter } from '../routes/objectives.js';

const NOW = '2026-06-01T08:00:00.000Z';
const digest = 'a'.repeat(64);
const databases = [];
afterEach(() => databases.splice(0).forEach(db => db.close()));

function setup(onAnswer) {
  const db = new Database(':memory:');
  databases.push(db);
  const runStore = createRunStore(db, { now: () => NOW, interruptOnStart: false });
  const journal = runStore.quality.objectives;
  const projection = createObjectiveProjection({
    runStore, requestStore: { listObjectiveIntake: () => [] }, links: { active: () => [] },
    readRunClock: () => [], now: () => NOW,
  });
  const app = express().use(createObjectivesRouter({ runStore, projection, onAnswer }));
  function run(status = 'running', measured = true) {
    const workflowId = randomUUID();
    return runStore.create({
      requestId: `req-${randomUUID()}`, workflowId, project: 'Example', host: 'local', input: 'Example request',
      status, stopReason: status === 'stopped' ? 'user' : null, currentStepIndex: 0, error: null,
      definition: {
        workflowId, workflowName: 'Build', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null,
        inputMode: 'descriptive', team: null,
        steps: [{ kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' },
          readOnly: false, approval: false, askOwner: false,
          agent: { id: randomUUID(), name: 'Agent', launchCommand: 'example', resetCommand: 'example' } }],
      },
      steps: [{ status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [],
        startedAt: null, finishedAt: null, elapsedMs: 0 }],
      homePath: '/example', worktreePath: '/example/trees/one', worktreeBranch: 'example', baseCommit: 'a'.repeat(40),
      worktreeState: 'present', worktreeDetail: null, inputRequest: null, taskId: null, attachments: [], finishedAt: ['complete', 'stopped'].includes(status) ? NOW : null,
      qualitySnapshot: { digest, body: { version: 1, requirements: [], dependencies: [], decisions: [] } },
      ...(measured && { objective: { version: 'objective-v1', continuesRunId: null } }),
    });
  }
  return { app, journal, run, runStore };
}

const pathOf = (id, suffix = '') => `/api/pipelines/runs/${id}/adaptive${suffix}`;
const owner = test => test.set('Origin', 'http://127.0.0.1').set('Sec-Fetch-Site', 'same-origin');
const post = (w, id, body) => owner(request(w.app).post(pathOf(id, '/answers'))).send(body);
const input = (extra = {}) => ({ operationId: randomUUID(), questionId: `${randomUUID()}:Q1`, generation: 1, revision: 3,
  answer: 'Use the final-write guard.', ...extra });
function problem(res, status) {
  expect(res.status).toBe(status);
  expect(res.type).toBe('application/problem+json');
  expect(res.body).toMatchObject({ status, traceId: res.headers['x-trace-id'] });
  expect(res.body.traceId).toBeTruthy();
}

function seed(w, run) {
  const boardId = randomUUID();
  let sourceSeq = 0;
  const append = (kind, subject, body, actor = 'service') => w.journal.appendRecovery(run.id, {
    workflowRunId: run.id, boardId, seq: ++sourceSeq,
    kind, subject, body, actor, round: 1, stepIndex: 0, attempt: 1, at: NOW,
  });
  const hold = (ruleId, boardQuestionId) => {
    append('repair_chain', ruleId, { key: `late write ${ruleId}`, episode: 1, reopens: null, risk: 'Stale write',
      source: 'verify', originalOwner: 'm1', used: 3, priorFailed: [] });
    append('repair_attempt', ruleId, { n: 3, stage: 'specialist', assignee: 'm2', replaces: null, pieces: ['P1'] });
    append('repair_outcome', ruleId, { n: 3, result: 'failed', evidence: 'verify:third', reason: null });
    append('repair_hold', ruleId, { generation: 1, reason: 'specialist_failed', questionId: boardQuestionId,
      question: 'How should the rule be repaired?', options: [], remaining: ['late write'],
      attempts: 1 });
    return w.journal.holds(run.id).find(item => item.questionId === `${boardId}:${boardQuestionId}`);
  };
  return { append, hold };
}

describe('adaptive recovery HTTP', () => {
  it('refuses a cross-site malformed request before parsing and traces the refusal', async () => {
    const w = setup();
    const run = w.run();
    const raw = () => request(w.app).post(pathOf(run.id, '/answers')).set('Content-Type', 'application/json').send('{');
    problem(await raw().set('Origin', 'https://example.test').set('Sec-Fetch-Site', 'cross-site'), 403);
    const malformed = await owner(raw());
    problem(malformed, 400);
    expect(JSON.stringify(malformed.body)).not.toContain('Unexpected');
  });

  it('reports every bad answer field and rejects blank, control and oversized text', async () => {
    const w = setup();
    const run = w.run();
    const bad = await post(w, run.id, { operationId: 1, questionId: '', generation: -1, revision: 0, answer: null, injected: true });
    problem(bad, 400);
    expect(bad.body.errors.map(error => error.field).sort())
      .toEqual(['answer', 'generation', 'injected', 'operationId', 'questionId', 'revision']);
    for (const answer of [' \t ', '\u0000', 'a'.repeat(1001)]) {
      const res = await post(w, run.id, input({ answer }));
      problem(res, 400);
      expect(res.body.errors.map(error => error.field)).toEqual(['answer']);
    }
  });

  it('returns a traced 404 for a run without an objective', async () => {
    const w = setup();
    problem(await post(w, w.run('running', false).id, input()), 404);
  });

  it('accepts scoped record filters and refuses states outside the selected kind', async () => {
    const w = setup();
    const run = w.run();
    const records = pathOf(run.id, '/records');
    const empty = await request(w.app).get(records).query({ kind: 'hold', state: 'blocked', criterionId: 'R1', round: '1' });
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ data: [], page: { totalElements: 0, hasNextPage: false } });
    const bad = await request(w.app).get(records).query({ kind: 'hold', state: 'verified', round: '0' });
    problem(bad, 400);
    expect(bad.body.errors.map(error => error.field).sort()).toEqual(['round', 'state']);
  });

  it('shows the scope, suppresses stale verification, and pages stable hold events', async () => {
    const w = setup();
    const run = w.run('complete');
    const snapshot = w.runStore.quality.listSnapshots(run.id).at(-1);
    w.runStore.quality.appendEvent({
      runId: run.id, snapshotId: snapshot.id, kind: 'closure', actor: 'server', dedupeKey: 'verified-fixture',
      body: { version: 1, stage: 'completion', status: 'verified', stepIndex: 0, attempt: 1, candidateDigest: digest,
        route: null, reasons: [], deferrals: [] },
    });
    const board = seed(w, run);
    const first = board.hold('R1', 'Q1');
    board.append('recovery_scope', 'board', { ready: 1, held: 2, holds: [{ ruleId: 'R1', pieces: ['P1'], dependants: ['P2'], free: ['P3'] }] });
    const view = await request(w.app).get(pathOf(run.id));
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ ready: 1, held: 2, verified: 0, holds: [{ questionId: first.questionId, state: 'open' }],
      outcome: { verification: { status: 'blocked' } } });
    const records = pathOf(run.id, '/records');
    board.hold('R2', 'Q2');
    const page = await request(w.app).get(records).query({ kind: 'hold', size: 1 });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ page: { currentPage: 0, size: 1, totalElements: 2, hasNextPage: true },
      data: [{ kind: 'hold', state: 'blocked', criterionId: 'R1', questionId: first.questionId,
        generation: 1, revision: first.revision, evidence: ['verify:third'] }] });
    const later = board.hold('R3', 'Q3');
    const next = await request(w.app).get(records).query({ kind: 'hold', size: 1, page: 1, throughSeq: page.body.throughSeq });
    expect(next.body).toMatchObject({ throughSeq: page.body.throughSeq,
      page: { totalElements: 2, hasNextPage: false }, data: [{ criterionId: 'R2' }] });
    expect(next.body.data[0].seq).toBeLessThan(later.seq);
  });

  it('stores a concurrent duplicate once while stopped and uses the specific question revision', async () => {
    const onAnswer = vi.fn(() => new Promise(() => {}));
    const w = setup(onAnswer);
    const run = w.run('stopped');
    const board = seed(w, run);
    const first = board.hold('R1', 'Q1');
    board.hold('R2', 'Q2');
    const body = input({ questionId: first.questionId, revision: first.revision, answer: 'x'.repeat(1000) });
    problem(await post(w, run.id, { ...body, revision: first.revision + 1 }), 409);
    problem(await post(w, run.id, { ...body, generation: 2 }), 409);
    const responses = await Promise.all([post(w, run.id, body), post(w, run.id, body)]);
    expect(responses.map(res => res.status).sort()).toEqual([200, 201]);
    expect(responses[0].body).toEqual(responses[1].body);
    expect(responses[0].body).toMatchObject({ questionId: first.questionId, state: 'answered' });
    expect(responses[0].body.revision).toBeGreaterThan(first.revision);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(run.id);
    expect(w.runStore.get(run.id).status).toBe('stopped');
    problem(await post(w, run.id, { ...body, answer: 'different' }), 409);
    problem(await post(w, run.id, { ...body, operationId: randomUUID(), revision: responses[0].body.revision }), 409);
    problem(await post(w, w.run().id, body), 404);
    const records = await request(w.app).get(pathOf(run.id, '/records')).query({ kind: 'hold' });
    expect(records.body.data).toContainEqual(expect.objectContaining({
      kind: 'hold', state: 'answered', criterionId: 'R1', questionId: first.questionId, revision: responses[0].body.revision,
    }));
  });
});
