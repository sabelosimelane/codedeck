/** What the staffing decisions of an adaptive round leave as it was: every other round, and older boards. Names are invented. */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { staffingPage } from '../src/staffing-page.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';

const WORKFLOW = '00000000-0000-4000-8000-000000000001';
const ASK = { config: 'builder', reason: 'two parts can be built apart', handoff: 'Take the second part.' };
const TWO = [planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/'])];
const estimate = {
  basis: { kind: 'judgement', evidence: 'Comparable independent changes' },
  work: [{ piece: 'P1', ms: 600_000 }, { piece: 'P2', ms: 600_000 }],
  startupMs: 1000, briefingMs: 1000, integrationMs: 1000, verificationMs: 1000,
  exclusive: [], output: 'One commit with its test', stop: 'Stop when the targeted test passes',
};
let run;
let reopened;
afterEach(() => { reopened?.close(); reopened = undefined; run.close(); });

const staffingEvents = (db = run.db) => db.prepare("SELECT kind FROM events WHERE kind LIKE 'staffing%'").pluck().all();
const memberRows = board => board.read(run.runId).members.map(member => [member.id, member.status]);
const refused = (work, message) => {
  const before = dump(run.db);
  expect(work).toThrow(message);
  expect(dump(run.db)).toEqual(before);
};
const merge = (board, piece) => board.merged(run.runId, {
  piece, changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'built',
});

describe('rounds without a policy', () => {
  it('self staffing recruits, wakes and retires without an estimate, and stores no decision', () => {
    run = scriptedRun({ members: 1, staffing: 'self', limits: { active: 3, total: 3 } });
    run.split(TWO);
    const m1 = run.as('m1');

    expect(run.board.recruit(m1, { ...ASK, piece: 'P2' })).toEqual({ recruited: 'm2' });
    // The piece is only suggested: the newcomer claims it, or another, by itself.
    expect(run.board.read(run.runId).pieces.find(piece => piece.id === 'P2')).toMatchObject({ status: 'open', claimed_by: null });
    expect(run.board.resumeStarts(run.runId)).toEqual([]);
    run.board.setStatus(run.runId, 'm2', 'waiting');
    expect(run.board.wake(m1, { id: 'm2', text: 'The form is in.' })).toEqual({ woken: 'm2' });
    expect(run.board.retire(m1, { id: 'm2', reason: 'no work for it' })).toEqual({ retired: 'm2', released: null });

    expect(memberRows(run.board)).toEqual([['m1', 'idle'], ['m2', 'retired']]);
    expect(staffingEvents()).toEqual([]);
  });

  it('self staffing refuses an estimate and changes nothing', () => {
    run = scriptedRun({ members: 1, staffing: 'self', limits: { active: 3, total: 3 } });
    run.split(TWO);
    refused(() => run.board.recruit(run.as('m1'), { ...ASK, piece: 'P2', estimate }), /only accepted in an Adaptive round/);
  });

  it('fixed staffing still leaves its members to the service, with or without an estimate', () => {
    run = scriptedRun({ members: 2 });
    run.split(TWO);
    const m1 = run.as('m1');
    refused(() => run.board.recruit(m1, ASK), /fixed staffing/);
    refused(() => run.board.recruit(m1, { ...ASK, piece: 'P2', estimate }), /fixed staffing/);
    refused(() => run.board.wake(m1, { id: 'm2', text: 'x' }), /fixed staffing/);
    refused(() => run.board.retire(m1, { id: 'm2', reason: 'x' }), /fixed staffing/);
  });

  it('the automatic pair still leaves its members to the scheduler, and may wake one', () => {
    run = scriptedRun({ members: 2, staffing: 'self' });
    const board = createBoard({ db: run.db, home: run.home, paired: true });
    const m1 = run.as('m1');
    board.claim(m1, { id: 'P0' });
    board.planAdd(m1, { scope: 'phase', reason: 'as asked', pieces: TWO });
    refused(() => board.recruit(m1, ASK), /scheduler assigns developers automatically/);
    refused(() => board.recruit(m1, { ...ASK, piece: 'P2', estimate }), /scheduler assigns developers automatically/);
    refused(() => board.retire(m1, { id: 'm2', reason: 'x' }), /scheduler assigns developers automatically/);
    board.setStatus(run.runId, 'm2', 'waiting');
    // Unlike in an adaptive round, one that holds no piece may be woken.
    expect(board.wake(m1, { id: 'm2', text: 'Look at the plan.' })).toEqual({ woken: 'm2' });
    expect(staffingEvents()).toEqual([]);
  });
});

describe('an adaptive round', () => {
  /** A round whose one member holds P1, on the board of the connection given. */
  function adaptive(active) {
    run = scriptedRun({ members: 1, staffing: 'self', limits: { active, total: 3 } });
    const board = createBoard({ db: run.db, home: run.home, adaptive: { intent: 'deliver' } });
    board.claim(run.as('m1'), { id: 'P0' });
    board.planAdd(run.as('m1'), { scope: 'phase', reason: 'as asked', pieces: TWO });
    return board;
  }

  it('with room for one member recruits nobody, however much a peer would gain', () => {
    const board = adaptive(1);
    const answer = board.recruit(run.as('m1'), { ...ASK, piece: 'P2', estimate });
    expect(answer).toMatchObject({ action: 'keep', code: 'active_limit', memberId: null });
    expect(memberRows(board)).toEqual([['m1', 'idle']]);
    expect(board.read(run.runId).pieces.find(piece => piece.id === 'P2')).toMatchObject({ status: 'open', claimed_by: null });
  });

  it('with room for two recruits on the same request', () => {
    const board = adaptive(2);
    expect(board.recruit(run.as('m1'), { ...ASK, piece: 'P2', estimate })).toMatchObject({ action: 'recruit', code: 'gain', memberId: 'm2' });
  });

  it('goes on with a board that holds no decision yet, and keeps every row it had', () => {
    // One member and no staffing record is what a round of the build before decisions left behind.
    adaptive(2);
    const events = run.db.prepare('SELECT * FROM events ORDER BY id').all();
    expect(staffingEvents()).toEqual([]);

    reopened = openDatabase(path.join(run.home, 'crew.db'));
    const board = createBoard({ db: reopened, home: run.home, adaptive: { intent: 'deliver' } });
    expect(board.resumeStarts(run.runId)).toEqual([]);
    expect(staffingPage(run.home, { workflowRunId: WORKFLOW, afterSeq: 0, size: 10 }).data).toEqual([]);
    merge(board, 'P1');
    expect(board.claim(run.as('m1'), { id: 'P2' })).toMatchObject({ status: 'claimed', claimed_by: 'm1' });
    merge(board, 'P2');

    expect(board.read(run.runId).pieces.map(piece => piece.status)).toEqual(['merged', 'merged', 'merged']);
    expect(reopened.prepare('SELECT * FROM events ORDER BY id').all().slice(0, events.length)).toEqual(events);
    expect(staffingEvents(reopened)).toEqual([]);
  });
});
