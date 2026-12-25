import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { turnsToGive } from '../src/staffing.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';

const server = planned('server', ['T1', 'T2'], ['api.js', 'test/api.test.js']);
const client = planned('client', ['T1'], ['public/', 'test/page.test.js']);
const broad = planned('all', ['T1'], ['test/']);
let run, board, first, second;
beforeEach(() => {
  run = scriptedRun();
  board = createBoard({ db: run.db, home: run.home, paired: true });
  first = run.as('m1');
  second = run.as('m2');
});
afterEach(() => run.close());

const submit = (pieces, scope = 'phase') => board.planAdd(first, { scope, reason: 'Build settings', pieces });

describe('automatic Develop planning', () => {
  it.each([null, 1, 'true'])('refuses invalid paired = %j', paired => {
    expect(() => createBoard({ db: run.db, home: run.home, paired })).toThrow(/paired.*boolean/);
  });

  it.each([
    ['one broad piece', [server]],
    ['serialized work', [server, { ...client, depends_on: ['server'] }]],
    ['one file shared', [server, { ...client, paths: ['api.js'] }]],
    ['a parent directory', [server, broad]],
    ['the whole tree', [server, { ...client, paths: ['./'] }]],
    ['a review', [server, { ...client, title: 'Code review', goal: 'Review the server changes' }]],
    ['a read-only assignment', [server, { ...client, goal: 'Read-only review of the builder work' }]],
    ['a review after two builds', [server, client, { ...broad, title: 'Independent review', goal: 'Review changes' }]],
  ])('refuses %s atomically and lets the planner retry', (_, pieces) => {
    board.claim(first, { id: 'P0' });
    const before = dump(run.db);
    expect(() => submit(pieces)).toThrow(/two independent development pieces.*paths.*Verify/);
    expect(dump(run.db)).toEqual(before);
    expect(submit([server, client]).pieces).toEqual({ server: 'P1', client: 'P2' });
  });

  it('lets the browser test start with the implementation but finish only after it merges', () => {
    board.claim(first, { id: 'P0' });
    const browser = { ...planned('browser', ['T1'], ['test/browser.test.js']), merge_after: ['server'] };
    const { pieces } = submit([server, browser]);
    board.claim(first, { id: pieces.server });
    const held = board.claim(second, { id: pieces.browser });
    expect(held).toMatchObject({ depends_on: [], merge_after: ['P1'] });
    expect(board.status(second).pieces.items.find(piece => piece.id === held.id).merge_after).toEqual(['P1']);
    expect(() => board.beginFinish(second)).toThrow(/P2.*P1.*end.*turn/i);
    expect(() => board.merged(run.runId, { piece: 'P2', commit: 'd'.repeat(40), changedFiles: [], summary: 'test' })).toThrow(/P2.*P1/);
    expect(board.pieceShow(second, { id: held.id })).toMatchObject({ status: 'claimed', claimed_by: 'm2' });
    board.beginFinish(first);
    board.merged(run.runId, { piece: 'P1', commit: 'c'.repeat(40), changedFiles: ['api.js'], summary: 'built' });
    expect(board.beginFinish(second).piece.status).toBe('merging');
  });

  it('puts two independent builders first even if a broad piece came first in the plan', () => {
    board.claim(first, { id: 'P0' });
    const later = planned('later', ['T1'], ['docs/'], ['client', 'server']);
    const { pieces } = submit([broad, later, server, client]);
    expect(pieces).toEqual({ server: 'P1', client: 'P2', all: 'P3', later: 'P4' });
    expect(board.pieceShow(first, { id: pieces.later }).depends_on).toEqual(['P2', 'P1']);
    const state = board.read(run.runId);
    expect(turnsToGive({
      ...state, sharedPaths: state.run.project_config.sharedPaths, uncovered: 0, unread: new Set(),
      asking: new Set(), running: new Set(), resting: new Set(),
    })).toEqual(['m1', 'm2']);
    expect(() => board.claim(first, { id: pieces.all })).toThrow(/blocks.*P1.*P2/);
    board.claim(first, { id: pieces.client });
    board.claim(second, { id: pieces.server });
    expect(board.status(first).holds.id).toBe('P2');
    expect(board.status(second).holds.id).toBe('P1');
  });

  it('accepts two implementations of one brief unit, including real work on a review feature', () => {
    board.claim(first, { id: 'P0' });
    const a = { ...server, covers: ['B1'], title: 'Review dialog', goal: 'Build the review API' };
    const b = { ...client, covers: ['B1'], title: 'Review UI', goal: 'Implement the review page' };
    expect(submit([a, b], 'follow_up').pieces).toEqual({ server: 'P1', client: 'P2' });
  });

  it('keeps new assignments and amended assignments in Develop', () => {
    board.claim(first, { id: 'P0' });
    submit([server, client]);
    const before = dump(run.db);
    expect(() => board.pieceAdd(first, { ...client, goal: 'Review the implementation' })).toThrow(/Verify/);
    expect(() => board.pieceAmend(first, { id: 'P2', title: 'Read-only review' })).toThrow(/Verify/);
    expect(dump(run.db)).toEqual(before);
  });

  it('permits resplitting an existing held piece without releasing its builder', () => {
    run.split([{ ...server, paths: ['./'] }]);
    board.claim(first, { id: 'P1' });
    expect(() => board.beginFinish(first)).toThrow(/crew piece add/);
    const before = dump(run.db);
    expect(() => board.pieceAdd(first, client)).toThrow(/crew piece amend P1.*before.*crew piece add/);
    expect(() => board.pieceAdd(first, { ...client, depends_on: ['P1'] })).toThrow(/dependencies/);
    expect(dump(run.db)).toEqual(before);
    board.pieceAmend(first, { id: 'P1', paths: server.paths });
    board.pieceAdd(first, client);
    board.claim(second, { id: 'P2' });
    expect(board.status(first).holds.id).toBe('P1');
    expect(board.status(second).holds.id).toBe('P2');
    expect(board.beginFinish(first).piece.status).toBe('merging');
  });
});

it('reserves staffing for the scheduler in automatic self mode', () => {
  const self = scriptedRun({ staffing: 'self', limits: { active: 6, total: 6 } });
  try {
    self.split([server, client]);
    const automatic = createBoard({ db: self.db, home: self.home, paired: true });
    const who = self.as('m1');
    const before = dump(self.db);
    expect(() => automatic.recruit(who, { config: 'builder', reason: 'help', handoff: 'Build' })).toThrow(/scheduler/);
    expect(() => automatic.retire(who, { id: 'm2', reason: 'finished' })).toThrow(/scheduler/);
    expect(() => automatic.wake(who, { id: 'm2', text: 'start' })).toThrow(/scheduler/);
    expect(dump(self.db)).toEqual(before);
  } finally { self.close(); }
});
