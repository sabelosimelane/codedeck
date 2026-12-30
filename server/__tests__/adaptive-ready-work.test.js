/** What a board says goes on and waits, as the host stores and shows it (Adaptive clarifications §4 and §11). */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { createRecoveryRelay } from '../pipelines/recovery-relay.js';
import { createRunStore } from '../pipelines/run-store.js';
import { AT, createProtectedRun, fakeBoard, listLines, owned } from './helpers/owner-questions.js';

const cleanup = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));

const budget = { minutesUsed: 12, minutesLimit: 60, tokensUsed: 900, tokensLimit: null, unknownTurns: 0 };
const item = (id, state, over = {}) => ({ id, text: `Build ${id}`, state, questionIds: [], ruleIds: [], after: [], ...over });
const scope = (over = {}) => ({ waiting: 'answers', asked: ['Q1'], total: 2, items: [item('T1', 'held', { questionIds: ['Q1'] }), item('T2', 'ready')], budget, ...over });

function world(given = {}) {
  const folder = mkdtempSync(path.join(tmpdir(), 'ready-work-'));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'runs.db');
  const open = () => {
    const db = new Database(file);
    cleanup.push(() => db.close());
    const runStore = createRunStore(db, { now: () => AT, interruptOnStart: false });
    return { runStore, projection: createObjectiveProjection({ runStore, requestStore: { listObjectiveIntake: () => [] }, links: { active: () => [] }, readRunClock: () => [], now: () => AT }) };
  };
  const first = open();
  const run = createProtectedRun(first.runStore, given);
  const board = fakeBoard();
  const resume = vi.fn(async () => {});
  const warn = vi.fn();
  const relayOf = ({ runStore } = first) => createRecoveryRelay({ runStore, board, resume, typed: () => false, now: () => AT, warn });
  const put = (body, attempt = 1) => { board.add(run.id, 'ready_scope', 'board', body, 'service'); board.rows.at(-1).attempt = attempt; };
  return { ...first, open, run, board, resume, warn, relayOf, put, journal: first.runStore.quality.objectives };
}

describe('adaptive-ready-work: what the board says', () => {
  it('shows the last ready and held work together, also after a restart of the server', async () => {
    const w = world();
    w.board.ask(w.run.id, 'Q1', owned({ targets: ['R1'], dependants: [] }));
    w.put(scope({ waiting: null, asked: [] }));
    w.put(scope());
    await w.relayOf().sync(w.run.id);
    expect(w.warn.mock.calls).toEqual([]);
    const shown = { boardId: w.board.boardId, recordedAt: AT, ...scope() };
    expect(w.projection.view(w.run.id).work).toEqual(shown);
    const again = w.open();
    await w.relayOf(again).sync(w.run.id);
    expect(again.projection.view(w.run.id).work).toEqual(shown);
    expect(again.runStore.quality.objectives.recovery(w.run.id)).toHaveLength(3);
    expect(w.resume).not.toHaveBeenCalled();
  });

  it('says that it is not known before the board said it, and nothing in a run without protected decisions', async () => {
    const w = world();
    expect(w.projection.view(w.run.id).work).toBeNull();
    const old = world({ decisions: null });
    old.put(scope());
    await old.relayOf().sync(old.run.id);
    expect(old.projection.view(old.run.id)).not.toHaveProperty('work');
  });

  it('stores nothing of a record with a wrong field, and says which', async () => {
    const w = world();
    w.put(scope({ waiting: null }));
    await w.relayOf().sync(w.run.id);
    expect(w.warn).toHaveBeenCalledWith(expect.stringContaining('body.waiting'));
    expect(w.projection.view(w.run.id).work).toBeNull();
  });
});

describe('adaptive-ready-work: a question put again in a later attempt', () => {
  const decided = async ({ again, attempt = 2, asked = ['Q1'] }) => {
    const w = world();
    const question = owned({ targets: ['R1'], dependants: [] });
    w.board.ask(w.run.id, 'Q1', question);
    w.put(scope());
    if (again) w.put(scope({ asked }), attempt);
    await w.relayOf().sync(w.run.id);
    const { steps } = w.runStore.get(w.run.id);
    w.runStore.update(w.run.id, { status: 'needs_input', steps: steps.map(one => ({ ...one, attempt: 2 })), inputRequest: { questions: listLines([{ id: 'Q1', ...question }]).join('\n'), truncated: false } });
    const { questionId, generation, revision } = w.journal.clarifications(w.run.id)[0];
    w.journal.appendAnswer(w.run.id, { operationId: randomUUID(), questionId, generation, revision, answer: 'Keep it' });
    await w.relayOf().sync(w.run.id);
    return w.resume.mock.calls.length;
  };
  it('lets the terminal go on when the board put the question again there', async () => {
    expect(await decided({ again: true })).toBe(1);
  });
  it.each([
    ['the board did not put it again', { again: false }], ['it put another question', { again: true, asked: ['Q2'] }], ['it put it in an earlier attempt', { again: true, attempt: 1 }],
  ])('types nothing when %s', async (_why, given) => expect(await decided(given)).toBe(0));
});
