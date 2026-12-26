import { afterEach, beforeEach, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { planned, scriptedRun } from '../test-support/board.js';

let run, board, first, second;
beforeEach(() => {
  run = scriptedRun({ staffing: 'self' });
  board = createBoard({ db: run.db, home: run.home, paired: true });
  first = run.as('m1');
  second = run.as('m2');
  board.claim(first, { id: 'P0' });
});
afterEach(() => run.close());

const producer = planned('producer', ['T1', 'T2'], ['page.js']);
const test = { ...planned('browser', ['T1'], ['test/browser.js']), merge_after: ['producer'] };
const plan = pieces => board.planAdd(first, { scope: 'phase', reason: 'test first', pieces }).pieces;

it('reserves a developer for the implementation even on a direct claim', () => {
  const ids = plan([producer, test, { ...test, key: 'other', paths: ['other.js'] }]);
  board.claim(first, { id: ids.browser });
  expect(() => board.claim(second, { id: ids.other })).toThrow(/prerequisite/);
  board.claim(second, { id: ids.producer });
});

it('refuses an amendment that locks a waiting developer against their own prerequisite', () => {
  const ids = plan([producer, test]);
  board.claim(first, { id: ids.browser });
  expect(() => board.pieceAmend(second, { id: ids.producer, paths: ['test/'] })).toThrow(/prerequisite/);
  expect(board.pieceShow(second, { id: ids.producer }).paths).toEqual(producer.paths);
});

it('refuses a false initial pair when one claim would block a later prerequisite', () => {
  const integration = planned('integration', ['T2'], ['test/'], ['producer']);
  expect(() => plan([producer, integration, { ...test, merge_after: ['integration'] }])).toThrow(/independent/);
});

it('lets the browser test start with the implementation but finish only after it merges', () => {
  const pieces = plan([producer, test]);
  board.claim(first, { id: pieces.producer });
  const held = board.claim(second, { id: pieces.browser });
  expect(held).toMatchObject({ depends_on: [], merge_after: ['P1'] });
  expect(board.status(second).pieces.items.find(piece => piece.id === held.id).merge_after).toEqual(['P1']);
  expect(() => board.beginFinish(second)).toThrow(/P2.*P1.*end.*turn/i);
  expect(() => board.merged(run.runId, { piece: 'P2', commit: 'd'.repeat(40), submitted: '1'.repeat(40), changes: [], changedFiles: [], summary: 'test' })).toThrow(/P2.*P1/);
  expect(board.pieceShow(second, { id: held.id })).toMatchObject({ status: 'claimed', claimed_by: 'm2' });
  board.beginFinish(first);
  board.merged(run.runId, { piece: 'P1', commit: 'c'.repeat(40), submitted: '1'.repeat(40), changes: [], changedFiles: ['page.js'], summary: 'built' });
  expect(board.beginFinish(second).piece.status).toBe('merging');
});

it('converts an existing open development dependency without losing the active claim or changing other work', () => {
  const ids = plan([producer, planned('controls', ['T2'], ['controls.js']), { ...test, depends_on: ['producer'], merge_after: [] }]);
  const before = board.claim(first, { id: ids.producer });
  const edited = board.pieceAmend(first, { id: ids.browser, depends_on: [], merge_after: [ids.producer] });
  expect(edited).toMatchObject({ depends_on: [], merge_after: [ids.producer] });
  expect(board.claim(second, { id: ids.browser }).status).toBe('claimed');
  expect(board.pieceShow(first, { id: ids.producer })).toEqual(before);
  expect(() => board.beginFinish(second)).toThrow(/must merge after/);
});

it('protects the final turn when claiming a test manually', () => {
  const single = scriptedRun({ staffing: 'self', limits: { active: 2, total: 2, turnsPerPiece: 1 } });
  try {
    const { pieces } = single.split([producer, test]);
    expect(() => single.board.claim(single.as('m1'), { id: pieces.browser })).toThrow(/turn/);
  } finally { single.close(); }
});
