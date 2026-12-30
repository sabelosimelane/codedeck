/** Decisions of the owner over SQLite and local HTTP: one command, one question, one effect. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { extractQuestions } from '../pipelines/input-request.js';
import { createRecoveryRelay } from '../pipelines/recovery-relay.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createObjectivesRouter } from '../routes/objectives.js';
import { AT, createProtectedRun, fakeBoard, listLines, owned, technical } from './helpers/owner-questions.js';

const cleanup = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));

function world({ agentsDecide = true, verify = false, file } = {}) {
  const folder = file ? null : mkdtempSync(path.join(tmpdir(), 'owner-question-'));
  if (folder) cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const name = file ?? path.join(folder, 'runs.db');
  const db = new Database(name);
  cleanup.push(() => db.close());
  const runStore = createRunStore(db, { now: () => AT, interruptOnStart: false });
  const run = file ? runStore.list()[0] : createProtectedRun(runStore, { agentsDecide, verify });
  const journal = runStore.quality.objectives;
  const board = fakeBoard();
  const typed = new Set();
  const resume = vi.fn(async (_id, text) => { for (const [op] of text.matchAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g)) typed.add(op); });
  const warn = vi.fn();
  const relayOf = (over = {}) => createRecoveryRelay({ runStore, board, resume, typed: (_id, op) => typed.has(op), now: () => AT, warn, ...over });
  const relay = relayOf();
  const projection = createObjectiveProjection({ runStore, requestStore: { listObjectiveIntake: () => [] }, links: { active: () => [] }, readRunClock: () => [], now: () => AT });
  const app = express().use(createObjectivesRouter({ runStore, projection, onAnswer: () => {} }));
  const at = suffix => `/api/pipelines/runs/${run.id}/adaptive${suffix}`;
  const post = body => request(app).post(at('/answers')).set('Origin', 'http://127.0.0.1').set('Sec-Fetch-Site', 'same-origin').send(body);
  const view = async () => (await request(app).get(at('')).expect(200)).body;
  const records = async query => (await request(app).get(at('/records')).query(query).expect(200)).body;
  const question = id => journal.clarifications(run.id).find(one => one.id === id);
  const command = (id, over = {}) => {
    const { questionId, generation, revision } = question(id);
    return { operationId: randomUUID(), questionId, generation, revision, answer: 'Keep it for a week', ...over };
  };
  const waits = (...ids) => runStore.update(run.id, { status: 'needs_input', inputRequest: { questions: listLines(ids.map(question)).join('\n'), truncated: false } });
  return { name, run, runStore, journal, board, relay, relayOf, resume, warn, typed, app, at, post, view, records, question, command, waits };
}

describe.each([true, false])('adaptive-owner-question over HTTP (agents decide: %s)', agentsDecide => {
  it('answers one of two questions with the same words and leaves the other open', async () => {
    const w = world({ agentsDecide });
    w.board.ask(w.run.id, 'Q1', owned({ targets: ['R1'], dependants: ['R3'] }));
    w.board.ask(w.run.id, 'Q2', owned({ targets: ['R2'], dependants: ['R3'] }));
    w.board.ask(w.run.id, 'Q3', technical());
    await w.relay.sync(w.run.id);
    expect(await w.view()).toMatchObject({ openQuestions: 2, nextQuestionId: w.question('Q1').questionId, requested: expect.any(Number), deferred: 0, extraVerified: 0, held: 3, delivery: 'working',
      clarifications: [{ boardQuestionId: 'Q1', state: 'open', acceptable: true, targets: ['R1'] }, { boardQuestionId: 'Q2', state: 'open' }] });
    const command = w.command('Q1');
    const stored = await w.post(command).expect(201);
    expect(stored.body).toEqual({ questionId: command.questionId, revision: command.revision + 2 + 1, state: 'answered' });
    expect(w.question('Q1')).toMatchObject({ state: 'answered', answer: 'Keep it for a week' });
    await w.relay.sync(w.run.id);
    expect(w.question('Q1').state).toBe('applied');
    expect(w.question('Q2')).toMatchObject({ state: 'open', answer: null });
    expect(w.board.effects).toEqual([['Q1', 'Keep it for a week']]);
    expect(await w.view()).toMatchObject({ openQuestions: 1, nextQuestionId: w.question('Q2').questionId });
  });

  it('settles a race of identical retries, a changed one and the same operation on another question', async () => {
    const w = world({ agentsDecide });
    w.board.ask(w.run.id, 'Q1', owned({ targets: ['R1'] }));
    w.board.ask(w.run.id, 'Q2', owned({ targets: ['R2'] }));
    await w.relay.sync(w.run.id);
    const command = w.command('Q1');
    const other = w.question('Q2');
    const replies = await Promise.all([command, command, { ...command, answer: 'Remove it' }, command,
      { ...command, questionId: other.questionId, revision: other.revision }].map(body => w.post(body)));
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 200, 201, 409, 409]);
    const accepted = replies.filter(reply => reply.status < 300);
    expect(new Set(accepted.map(reply => JSON.stringify(reply.body))).size).toBe(1);
    expect(w.journal.answers(w.run.id)).toHaveLength(1);
    expect(w.question('Q2').state).toBe('open');
    // A second decision about the same version, under an operation of its own.
    await w.post({ ...command, operationId: randomUUID() }).expect(409);
  });
});

describe('adaptive-owner-question: versions and recommendations', () => {
  it('stores the exact recommendation that was shown, and refuses one that changed', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    await w.relay.sync(w.run.id);
    const { answer: _answer, ...accept } = w.command('Q1', { action: 'accept_recommendation' });
    w.board.ask(w.run.id, 'Q1', owned({ recommendation: 'Remove it after a day' }));
    await w.relay.sync(w.run.id);
    await w.post(accept).expect(409);
    expect(w.journal.answers(w.run.id)).toEqual([]);
    await w.post({ ...accept, revision: w.question('Q1').revision }).expect(201);
    expect(w.journal.answers(w.run.id)[0].body).toMatchObject({ action: 'accept_recommendation', answer: 'Remove it after a day', affectedIds: ['R2', 'R3'] });
    await w.post({ ...accept, revision: w.journal.answers(w.run.id)[0].body.revision }).expect(200);
  });

  it.each([199, 200])('takes both forms of a decision about a question ID of %i characters, and stores no longer one', async size => {
    const w = world({ verify: true });
    const sync = id => w.journal.syncClarifications(w.run.id, { stepIndex: 1, attempt: 1, questions: [{ id, ...owned() }] });
    for (const [digit, form] of [['1', {}], ['2', { answer: undefined, action: 'accept_recommendation' }]]) {
      const id = `Q${'8'.repeat(size - 39)}${digit}`;
      sync(id);
      expect(w.question(id).questionId).toHaveLength(size);
      await w.post(w.command(id, form)).expect(201);
    }
    expect(() => sync(`Q${'8'.repeat(163)}`)).toThrow(/subject/);
  });

  it('does not apply a decision about an earlier version of the question', async () => {
    const w = world();
    w.board.online = false;
    w.board.ask(w.run.id, 'Q1', owned());
    await w.relay.sync(w.run.id);
    await w.post(w.command('Q1')).expect(201);
    w.board.ask(w.run.id, 'Q1', owned({ dependants: ['R3', 'R4'] }));
    w.board.online = true;
    await w.relay.sync(w.run.id);
    expect(w.question('Q1')).toMatchObject({ state: 'open', answer: null });
    expect(w.board.effects).toEqual([]);
  });

  it.each([['permission', 'Yes'], ['expansion', 'Yes'], ['behaviour', null]])('cannot accept a recommendation of a %s question (%s)', async (kind, recommendation) => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned({ kind, recommendation }));
    await w.relay.sync(w.run.id);
    expect((await w.view()).clarifications[0].acceptable).toBe(false);
    const { answer: _answer, ...accept } = w.command('Q1', { action: 'accept_recommendation' });
    await w.post(accept).expect(409);
    await w.post(w.command('Q1', { answer: 'No, it stays restricted' })).expect(201);
  });

  it.each([
    [{ action: 'defer' }, ['action']], [{ action: 'accept_recommendation' }, ['answer']], [{ answer: '  ' }, ['answer']], [{ answer: undefined }, ['answer']],
    [{ revision: 0, generation: '1' }, ['generation', 'revision']], [{ affectedIds: ['R1'] }, ['affectedIds']], [{ action: null }, ['action']],
  ])('refuses %j with every field error', async (over, fields) => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    await w.relay.sync(w.run.id);
    const reply = await w.post(w.command('Q1', over)).expect(400);
    expect(reply.body.errors.map(error => error.field).sort()).toEqual(fields);
    expect(reply.body.traceId).toBeTruthy();
    expect(w.question('Q1').state).toBe('open');
  });

  it('refuses a technical question, an unknown one, a closed run and an agent', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    w.board.ask(w.run.id, 'Q2', technical());
    await w.relay.sync(w.run.id);
    await w.post(w.command('Q1', { questionId: `${w.board.boardId}:Q2` })).expect(404);
    await w.post(w.command('Q1', { questionId: `${randomUUID()}:Q1`, action: 'answer' })).expect(404);
    await request(w.app).post(w.at('/answers')).send(w.command('Q1')).expect(403);
    const command = w.command('Q1');
    w.runStore.update(w.run.id, { status: 'complete', finishedAt: AT });
    await w.post(command).expect(409);
    expect(w.journal.answers(w.run.id)).toEqual([]);
  });

  it('pages the versions of a question as holds and finds them by any affected item', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    w.board.ask(w.run.id, 'Q1', owned({ prompt: 'Keep, remove or archive the folder?' }), 2);
    await w.relay.sync(w.run.id);
    await w.post(w.command('Q1')).expect(201);
    await w.relay.sync(w.run.id);
    const { data } = await w.records({ kind: 'hold', criterionId: 'R3' });
    expect(data.map(({ type, state, generation }) => [type, state, generation])).toEqual([
      ['clarification', 'blocked', 1], ['clarification', 'blocked', 2], ['clarification', 'superseded', 1], ['clarification', 'answered', 2], ['clarification', 'applied', 2]]);
    const first = await w.records({ kind: 'hold', size: 2, sort: 'seq,desc' });
    expect(first.page).toMatchObject({ totalElements: 5, hasNextPage: true });
  });
});

describe('adaptive-owner-question: lost acknowledgements and restarts', () => {
  it('names the exact version the owner saw to the board, so an effect that changed meanwhile is refused', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    await w.relay.sync(w.run.id);
    await w.post(w.command('Q1')).expect(201);
    // The board asks anew after the host read it and before the answer arrives.
    const take = w.board.recoveryAnswer;
    w.board.recoveryAnswer = given => {
      w.board.recoveryAnswer = take;
      w.board.ask(w.run.id, 'Q1', owned({ dependants: ['R3', 'R4'] }));
      return take(given);
    };
    await w.relay.sync(w.run.id);
    await w.relay.sync(w.run.id);
    expect(w.board.effects).toEqual([]);
    expect(w.question('Q1')).toMatchObject({ state: 'open', dependants: ['R3', 'R4'] });
    expect(w.warn).toHaveBeenCalledWith(expect.stringMatching(/revision changed/));
  });

  it('applies a decision once when the reply of the board is lost and the backend restarts', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    w.board.ask(w.run.id, 'Q2', owned({ targets: ['R4'], dependants: [] }));
    await w.relay.sync(w.run.id);
    await w.post(w.command('Q1')).expect(201);
    w.board.loseReply = true;
    await w.relay.sync(w.run.id);
    expect(w.question('Q1').state).toBe('answered');
    const again = world({ file: w.name });
    const relay = createRecoveryRelay({ runStore: again.runStore, board: w.board, resume: again.resume, now: () => AT, warn: again.warn });
    await relay.sync(w.run.id);
    await relay.sync(w.run.id);
    expect(again.question('Q1').state).toBe('applied');
    expect(again.question('Q2').state).toBe('open');
    expect(w.board.effects).toHaveLength(1);
    expect(again.resume).not.toHaveBeenCalled();
  });

  it('keeps a decision pending while no program runs, and hands a stopped run nothing', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    await w.relay.sync(w.run.id);
    w.board.online = false;
    await w.post(w.command('Q1')).expect(201);
    await w.relay.sync(w.run.id);
    expect(w.question('Q1').state).toBe('answered');
    w.board.online = true;
    w.runStore.update(w.run.id, { status: 'stopped', stopReason: 'user', finishedAt: AT });
    await w.relayOf().sync(w.run.id);
    expect(w.board.effects).toEqual([]);
    w.runStore.update(w.run.id, { status: 'running', stopReason: null, finishedAt: null });
    await w.relayOf().sync(w.run.id);
    expect(w.question('Q1').state).toBe('applied');
  });

  it('lets the terminal of the members go on once per decision', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    w.board.ask(w.run.id, 'Q2', owned({ targets: ['R4'], dependants: [] }));
    await w.relay.sync(w.run.id);
    w.waits('Q1', 'Q2');
    await w.relay.sync(w.run.id);
    expect(w.resume).not.toHaveBeenCalled();
    expect((await w.view()).delivery).toBe('waiting');
    await w.post(w.command('Q2')).expect(201);
    await w.relay.sync(w.run.id);
    await w.relay.sync(w.run.id);
    expect(w.resume).toHaveBeenCalledTimes(1);
    expect(w.resume.mock.calls[0][1]).toMatch(/answered Q2.*grants no access/);
    expect(w.question('Q1').state).toBe('open');
  });

  const other = { kind: 'permission', prompt: 'Read a new folder?', recommendation: null, options: [], targets: ['R4'], dependants: [] };
  it.each([
    ['3999 characters', 3999, 1], ['4000 characters', 4000, 1], ['4001 characters, which are cut', 4001, 0],
  ])('a decision the board has wakes a request of %s as often as it is whole', async (_name, size, times) => {
    for (const agentsDecide of [true, false]) {
      const w = world({ agentsDecide });
      w.board.ask(w.run.id, 'Q8', owned());
      await w.relay.sync(w.run.id);
      await w.post(w.command('Q8')).expect(201);
      await w.relay.sync(w.run.id);
      const lines = listLines([w.question('Q8')]).map(line => line.trim());
      const whole = lines.join('\n');
      const text = whole.replace('Keep or', `Keep${' '.repeat(1 + Math.min(size, 4000) - whole.length)}or`) + (size > 4000 ? '?' : '');
      const inputRequest = extractQuestions(['[[CDW:x:QUESTIONS]]', ...text.split('\n'), '[[CDW:x:NEEDS_INPUT]]'], 'x');
      expect([inputRequest.questions.length, inputRequest.truncated]).toEqual([Math.min(size, 4000), size > 4000]);
      w.runStore.update(w.run.id, { status: 'needs_input', inputRequest });
      await w.relay.sync(w.run.id);
      await w.relay.sync(w.run.id);
      expect(w.resume).toHaveBeenCalledTimes(times);
      if (times > 0) continue;
      await w.relayOf().sync(w.run.id);
      expect(w.resume).not.toHaveBeenCalled();
      // The cut request used nothing up: put whole, it goes on.
      w.waits('Q8');
      await w.relay.sync(w.run.id);
      expect(w.resume).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['its own request', {}, 1],
    ['the same number at another step', { step: 1, shown: owned(other) }, 0],
    ['the same words at another step', { step: 1 }, 0],
    ['another number at another step', { step: 1, id: 'Q2', shown: owned(other) }, 0],
    ['the same number with other words at its own step', { shown: owned(other) }, 0],
    ['words that only begin the same', { shown: owned({ recommendation: 'Keep it for good' }) }, 0],
    ['the same words with other options', { shown: owned({ options: ['Remove it', 'Keep it'] }) }, 0],
    ['the same words in a later attempt', { attempt: 2 }, 0],
    ['the same words of a later board', { board: true }, 0],
  ])('a decision the board has wakes %s or nothing', async (_name, { step = 0, id = 'Q1', shown = owned(), attempt = 1, board = false }, times) => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    await w.relay.sync(w.run.id);
    await w.post(w.command('Q1')).expect(201);
    await w.relay.sync(w.run.id);
    if (step === 1) w.journal.syncClarifications(w.run.id, { stepIndex: 1, attempt: 1, questions: [{ id, ...shown }] });
    if (board) {
      const first = w.board.rows.length;
      w.board.ask(w.run.id, 'Q7', owned(other));
      Object.assign(w.board.rows[first], { boardId: randomUUID() });
    }
    const { steps } = w.runStore.get(w.run.id);
    w.runStore.update(w.run.id, { status: 'needs_input', currentStepIndex: step, steps: steps.map(one => ({ ...one, attempt })),
      inputRequest: { questions: listLines([{ id, ...shown }]).join('\n'), truncated: false } });
    // A relay that starts anew remembers nothing it did.
    await w.relayOf().sync(w.run.id);
    await w.relayOf().sync(w.run.id);
    expect(w.resume.mock.calls.length > 0 ? 1 : 0).toBe(times);
  });

  it('gives a verifier its answers together, each under its ID, and confirms them after a crash without typing again', async () => {
    const w = world({ verify: true });
    const ask = questions => w.journal.syncClarifications(w.run.id, { stepIndex: 1, attempt: 1, questions });
    ask([{ id: 'Q1', ...owned() }, { id: 'Q2', ...owned({ kind: 'permission', recommendation: null, targets: ['R4'], dependants: [] }) }]);
    ask([{ id: 'Q1', ...owned() }]);
    expect(w.journal.questionEvents(w.run.id)).toHaveLength(2);
    w.waits('Q1', 'Q2');
    await w.post(w.command('Q1')).expect(201);
    await w.relay.sync(w.run.id);
    expect(w.resume).not.toHaveBeenCalled();
    await w.post(w.command('Q2', { answer: 'No' })).expect(201);
    // The step was told, and the backend died before it could write that down.
    const acknowledge = vi.spyOn(w.journal, 'acknowledge').mockImplementation(() => { throw new Error('died'); });
    await w.relayOf().sync(w.run.id);
    acknowledge.mockRestore();
    expect(w.resume.mock.calls[0][1]).toMatch(/\[Q1\][^\n]*: Keep it for a week\n\[Q2\][^\n]*: No\n/);
    w.runStore.update(w.run.id, { status: 'running', inputRequest: null });
    await w.relayOf().sync(w.run.id);
    await w.relayOf().sync(w.run.id);
    expect(w.resume).toHaveBeenCalledTimes(1);
    expect(['Q1', 'Q2'].map(id => w.question(id).state)).toEqual(['applied', 'applied']);
  });

  it('fails loudly on a stored question with a damaged field', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned());
    await w.relay.sync(w.run.id);
    const db = new Database(w.name);
    // Stored rows cannot be changed, so a damaged one is written beside it.
    db.prepare(`INSERT INTO quality_events (id, run_id, snapshot_id, seq, kind, actor, dedupe_key, body, created_at)
      SELECT ?, run_id, snapshot_id, seq + 1, kind, actor, 'damaged', json_set(body, '$.body.targets', json('[]')), created_at FROM quality_events WHERE kind = 'recovery'`).run(randomUUID());
    db.close();
    expect(() => w.journal.clarifications(w.run.id)).toThrow(/body.targets/);
  });
});
