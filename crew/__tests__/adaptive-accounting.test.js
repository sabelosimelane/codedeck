import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { activityPage } from '../src/activity-page.js';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { insert, readRows, update } from '../src/board/rows.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';

let run;
let clock;
afterEach(() => { run?.close(); run = undefined; });

const workflowRunId = '00000000-0000-4000-8000-000000000041';
const other = '00000000-0000-4000-8000-000000000042';
const secondBoard = '00000000-0000-4000-8000-000000000043';
const link = { workflowRunId, stepIndex: 1, attempt: 2 };
const query = { workflowRunId, afterSeq: 0, size: 100 };
const sha = value => createHash('sha256').update(value).digest('hex');
const at = seconds => new Date(Date.UTC(2026, 0, 5, 9, 0, seconds)).toISOString();
const own = { tokens: false, cost: false };
const cumulative = { tokens: true, cost: true };

function open(options = {}) {
  clock = 0;
  run = scriptedRun({ now: () => new Date(at(clock)), ...options });
}
const read = (changes = {}) => activityPage(run.home, { ...query, ...changes });
const start = (member = 'm1', to = link) => run.board.startTurn(run.runId, member, to);
const end = (number, { member = 'm1', outcome = 'ok', conversationId = 'invented-session', input = 10, output = 5, costUsd = 0.5, totals = own } = {}) =>
  run.board.endTurn(run.runId, member, number, {
    outcome, exitCode: 0, conversationId, tokens: input === null ? null : { input, output }, costUsd, totals,
  });
const closings = () => readRows(run.db, 'events', { kind: 'turn_closed' });
const names = data => data.map(row => `${row.phase} ${row.memberId}/${row.turn}`);

/** Every page of the given size, each from where the last one ended. After each page one of `later` happens. */
function walk(size, later) {
  const rows = [];
  for (let afterSeq = 0, more = true; more || later.length;) {
    const page = read({ afterSeq, size });
    expect(page.data.length).toBeLessThanOrEqual(size);
    rows.push(...page.data);
    ({ throughSeq: afterSeq, hasMore: more } = page);
    if (later.length) {
      later.shift()();
      more = true;
    }
  }
  return rows;
}

describe('adaptive-accounting: member activity', () => {
  it('gives the opening and the closing of a turn in order, with a hashed session and nothing guessed while it is open', () => {
    open();
    start();
    const opened = {
      seq: expect.any(Number), phase: 'opened', crewRunId: run.runId, ...link, round: 1, memberId: 'm1', turn: 1,
      provider: 'claude', model: 'opus', effort: null, work: null, sessionKey: null, startedAt: at(0), endedAt: null, outcome: null,
      inputTokens: null, outputTokens: null, costUsd: null, shared: 'none',
    };
    expect(read().data).toEqual([opened]);
    clock = 30;
    end(1);
    const before = dump(run.db);
    const page = read();
    expect(page).toEqual({
      asOf: expect.stringMatching(/^\d{4}-.*Z$/), afterSeq: 0, throughSeq: page.data[1].seq, hasMore: false,
      data: [opened, {
        ...opened, phase: 'closed', sessionKey: sha('invented-session'), endedAt: at(30), outcome: 'ok',
        inputTokens: 10, outputTokens: 5, costUsd: 0.5,
      }],
    });
    expect(page.data[1].seq).toBeGreaterThan(page.data[0].seq);
    expect(JSON.stringify(page)).not.toContain('invented-session');
    expect(closings().every(row => !row.detail.includes('invented-session'))).toBe(true);
    expect(dump(run.db)).toEqual(before);
  });

  it('keeps missing figures null beside an observed zero, and an unnamed session null', () => {
    open();
    end(start(), { outcome: 'failed', conversationId: null, input: null, costUsd: null });
    end(start(), { outcome: 'timed_out', input: 0, output: 0, costUsd: 0 });
    expect(read().data.filter(row => row.phase === 'closed')).toMatchObject([
      { outcome: 'failed', sessionKey: null, inputTokens: null, outputTokens: null, costUsd: null, shared: 'none' },
      { outcome: 'timed_out', inputTokens: 0, outputTokens: 0, costUsd: 0, shared: 'none' },
    ]);
  });

  it('closes a turn once, and leaves no closing behind when the end is refused or cannot be stored', () => {
    open();
    const number = start();
    expect(() => run.board.endTurn(run.runId, 'm1', number, {
      outcome: 'not an outcome', exitCode: 0, conversationId: null, tokens: { input: 'x', output: 1 }, costUsd: {}, totals: own,
    })).toThrow();
    expect(closings()).toEqual([]);
    expect(readRows(run.db, 'turns')[0].ended_at).toBeNull();
    end(number);
    expect(() => end(number)).toThrow(/not open/);
    run.board.endUnfinishedTurns(run.runId);
    expect(closings()).toHaveLength(1);
  });

  it('a restart closes each turn left open exactly once, in the session it resumed', () => {
    open();
    end(start());
    start();
    start('m2');
    run.db.close();
    run.db = openDatabase(path.join(run.home, 'crew.db'));
    run.board = createBoard({ db: run.db, home: run.home, now: () => new Date(at(clock)) });
    const seen = read().throughSeq;
    clock = 90;
    run.board.endUnfinishedTurns(run.runId);
    run.board.endUnfinishedTurns(run.runId);
    const { data } = read({ afterSeq: seen });
    expect(names(data)).toEqual(['closed m1/2', 'closed m2/1']);
    expect(data).toMatchObject([
      { outcome: 'stopped', endedAt: at(90), sessionKey: sha('invented-session'), inputTokens: null, outputTokens: null, costUsd: null },
      { outcome: 'stopped', endedAt: at(90), sessionKey: null },
    ]);
  });

  it('leaves a turn open that an older build closed, and one it never linked out of the closings', () => {
    open();
    end(start());
    run.db.prepare("DELETE FROM events WHERE kind = 'turn_closed'").run();
    expect(read().data).toMatchObject([{ phase: 'opened', endedAt: null, outcome: null, inputTokens: null }]);
    start();
    run.db.prepare("DELETE FROM events WHERE kind = 'turn_origin'").run();
    run.board.endUnfinishedTurns(run.runId);
    expect(closings()).toEqual([]);
    expect(read().data).toEqual([]);
  });

  it.each([
    [{ tokens: true, cost: false }, 'tokens'], [{ tokens: false, cost: true }, 'cost'], [cumulative, 'both'],
  ])('marks usage that spans several attempts as shared and still gives it (%j)', (totals, shared) => {
    open();
    end(start(), { input: 10, output: 0, costUsd: 1, totals });
    start();
    run.board.endUnfinishedTurns(run.runId);
    end(start('m1', { ...link, attempt: 3 }), { input: 30, output: 0, costUsd: 3, totals });
    expect(read().data.filter(row => row.phase === 'closed').map(row => [row.attempt, row.inputTokens, row.costUsd, row.shared])).toEqual([
      [2, 10, 1, 'none'], [2, null, null, 'none'], [3, totals.tokens ? 20 : 30, totals.cost ? 2 : 3, shared],
    ]);
  });

  it('says what a turn worked on: held at its start, or claimed during it', () => {
    open();
    const planning = start();
    run.split([planned('a', ['T1'], ['src/a.js']), planned('b', ['T2'], ['src/b.js'])]);
    end(planning);
    run.board.claim(run.as('m1'), { id: 'P1' });
    const building = start();
    run.board.release(run.as('m1'), { reason: 'an invented reason' });
    end(building);
    end(start());
    run.board.addReporter(run.runId, { config: { name: 'reporter', provider: 'claude', model: 'opus', effort: null, count: 1 }, worktree: '/srv/app' });
    end(start('reporter'), { member: 'reporter' });
    update(run.db, 'pieces', { id: 'P2' }, { kind: 'repair' });
    run.board.claim(run.as('m2'), { id: 'P2' });
    end(start('m2'), { member: 'm2' });
    expect(read().data.map(row => [row.phase, row.memberId, row.turn, row.work])).toEqual([
      ['opened', 'm1', 1, null], ['closed', 'm1', 1, 'split'],
      ['opened', 'm1', 2, 'piece'], ['closed', 'm1', 2, 'piece'],
      ['opened', 'm1', 3, null], ['closed', 'm1', 3, null],
      ['opened', 'reporter', 1, 'reporter'], ['closed', 'reporter', 1, 'reporter'],
      ['opened', 'm2', 1, 'repair'], ['closed', 'm2', 1, 'repair'],
    ]);
  });

  it.each([1, 2, 3])('pages of %i lose and repeat nothing while turns are added between them', size => {
    open();
    end(start());
    start('m2');
    const rows = walk(size, [() => end(1, { member: 'm2' }), () => end(start()), () => end(start())]);
    expect(rows).toEqual(read().data);
    expect(names(rows)).toEqual([
      'opened m1/1', 'closed m1/1', 'opened m2/1', 'closed m2/1', 'opened m1/2', 'closed m1/2', 'opened m1/3', 'closed m1/3',
    ]);
    expect(new Set(rows.map(row => row.seq)).size).toBe(8);
    const nothing = read({ afterSeq: rows.at(-1).seq });
    expect(nothing).toMatchObject({ afterSeq: rows.at(-1).seq, throughSeq: rows.at(-1).seq, hasMore: false, data: [] });
  });

  it('joins two boards of one workflow run in one order, and leaves out the turns of another run or of none', () => {
    open();
    end(start());
    end(start('m2', { ...link, workflowRunId: other }), { member: 'm2' });
    end(start('m2', null), { member: 'm2' });
    // A second board: the same members' names and turn numbers.
    insert(run.db, 'crew_runs', { ...readRows(run.db, 'crew_runs')[0], id: secondBoard, run_worktree: '/srv/other' });
    insert(run.db, 'members', { ...readRows(run.db, 'members')[0], run_id: secondBoard, conversation_id: null });
    run.board.startTurn(secondBoard, 'm1', { ...link, stepIndex: 3 });
    end(start());
    run.board.endUnfinishedTurns(secondBoard);
    const { data } = read();
    expect(data.map(row => [row.crewRunId === secondBoard ? 'second' : 'first', row.phase, row.stepIndex, row.turn])).toEqual([
      ['first', 'opened', 1, 1], ['first', 'closed', 1, 1], ['second', 'opened', 3, 1],
      ['first', 'opened', 1, 2], ['first', 'closed', 1, 2], ['second', 'closed', 3, 1],
    ]);
    expect(data.map(row => row.seq)).toEqual(data.map(row => row.seq).toSorted((a, b) => a - b));
    expect(names(read({ workflowRunId: other }).data)).toEqual(['opened m2/1', 'closed m2/1']);
  });

  it('refuses damaged records by row and never repeats their content', () => {
    open();
    end(start());
    const [closing] = closings();
    const put = changes => update(run.db, 'events', { id: closing.id }, { ...closing, ...changes });
    for (const detail of ['private', '{}', '{"sessionKey":"private","work":null}', '{"sessionKey":null,"work":"private"}', '{"sessionKey":null,"work":null,"private":1}']) {
      put({ detail });
      expect(read).toThrow(new RegExp(`^events row ${closing.id}: turn_closed (?!.*private)`));
    }
    put({ subject: '1:m1:9' });
    expect(read).toThrow(/turn_closed .*turn_origin/);
    put({});
    run.board.record(run.runId, 'turn_closed', closing.subject, closing.detail);
    expect(read).toThrow(/duplicate turn_closed/);
    run.db.prepare('DELETE FROM events WHERE id > ?').run(closing.id);
    update(run.db, 'turns', { number: 1 }, { ended_at: null, outcome: null });
    expect(read).toThrow(/turn_closed .*ended/);
    update(run.db, 'turns', { number: 1 }, { ended_at: at(-5), outcome: 'ok' });
    expect(read).toThrow(/ended_at precedes started_at/);
    run.db.prepare('DELETE FROM turns').run();
    expect(read).toThrow(/turn_origin .*recorded turn/);
  });

  it.each([
    ['workflowRunId', null], ['workflowRunId', 'x'], ['workflowRunId', [other]], ['workflowRunId', undefined],
    ['afterSeq', -1], ['afterSeq', 0.5], ['afterSeq', '0'], ['afterSeq', undefined], ['afterSeq', Number.MAX_SAFE_INTEGER + 1],
    ['size', 0], ['size', 101], ['size', '1'], ['size', undefined], ['other', true],
  ])('refuses %s %j before reading', (field, value) => {
    expect(() => activityPage('/unused', { ...query, [field]: value })).toThrow(field === 'other' ? /no other fields/ : field);
  });

  it('requires a home and a query object', () => {
    expect(() => activityPage(null, query)).toThrow(/home/);
    expect(() => activityPage('/unused', null)).toThrow(/query/);
  });

  it('serves the command, without creating a missing store, and refuses malformed queries', () => {
    open();
    const home = run.folder.root;
    const invoke = (...args) => spawnSync(process.execPath, [BIN, 'activity', ...args], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    const found = invoke(JSON.stringify({ ...query, afterSeq: 7 }));
    expect(JSON.parse(found.stdout)).toEqual({ asOf: expect.any(String), afterSeq: 7, throughSeq: 7, hasMore: false, data: [] });
    expect(existsSync(path.join(home, '.codedeck-crew'))).toBe(false);
    expect(invoke('private string').stderr).toMatch(/activity query must be JSON\s*$/);
    expect(invoke(JSON.stringify({ ...query, page: 0 }))).toMatchObject({ status: 1, stdout: '', stderr: expect.stringMatching(/no other fields/) });
    expect(invoke('{}', '{}').stderr).toMatch(/one query/);
  });
});
