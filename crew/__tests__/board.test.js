import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readRows } from '../src/board/rows.js';
import { readUnits } from '../src/board/units.js';
import { BRIEF, dump, planned, scriptedRun } from '../test-support/board.js';

let run;
let board;
let m1;
let m2;
beforeEach(() => {
  run = scriptedRun();
  ({ board } = run);
  [m1, m2] = ['m1', 'm2'].map(run.as);
});
afterEach(() => run.close());

const two = () => [planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/', 'package.json'])];
const piece = id => board.pieceShow(m1, { id });
const events = kind => readRows(run.db, 'events').filter(event => event.kind === kind);

describe('a round', () => {
  it('starts with its units, its brief and one split piece', () => {
    const status = board.status(m1);
    expect(status.units).toEqual([{ id: 'T1', text: 'Add the form', done: false }, { id: 'T2', text: 'Check the password', done: false }]);
    expect(status.phase).toEqual({ source: 'docs/todo.md', heading: 'Phase 1: Login' });
    expect(status.pieces.items).toEqual([expect.objectContaining({ id: 'P0', kind: 'split', status: 'open', covers: [] })]);
    expect(status.limits).toMatchObject({ active: 2, total: 3, minutes: 60 });
    expect(status.members.map(member => member.id)).toEqual(['m1', 'm2']);
    expect(board.brief(m1)).toEqual({ round: 1, brief: BRIEF });
    expect(readFileSync(path.join(run.home, 'runs', run.runId, 'briefs', '1.md'), 'utf8')).toBe(BRIEF);
  });

  it('knows a member by its token until the member retires', () => {
    const [{ token }] = run.members;
    expect(board.memberOfToken(run.runId, token)).toBe('m1');
    expect(board.memberOfToken(run.runId, 'f'.repeat(64))).toBeNull();
    expect(JSON.stringify(dump(run.db))).not.toContain(token);
    board.claim(m1, { id: 'P0' });
    board.endMember(run.runId, 'm1', 'retired');
    expect(board.memberOfToken(run.runId, token)).toBeNull();
    expect(board.pieceShow(m2, { id: 'P0' }).status).toBe('open');
  });
});

describe('the split', () => {
  it('adds every piece at once and finishes the split piece', () => {
    expect(run.split([...two(), planned('wire', ['T1'], ['src/app.js'], ['form', 'check'])])).toEqual({
      scope: 'phase', pieces: { form: 'P1', check: 'P2', wire: 'P3' },
    });
    expect(piece('P3').depends_on).toEqual(['P1', 'P2']);
    expect(piece('P0')).toMatchObject({ status: 'merged', claimed_by: null, summary: 'the brief asks for this' });
    expect(board.status(m1).scope).toBe('phase');
    expect(events('scope')).toEqual([expect.objectContaining({ actor: 'm1', subject: 'phase', detail: 'the brief asks for this' })]);
  });

  it('replaces the units with B1 for a follow-up', () => {
    run.split([planned('repair', ['B1'], ['src/'])], { scope: 'follow_up' });
    expect(board.status(m1).units).toEqual([{ id: 'B1', text: 'Everything the brief asks for', done: false }]);
    expect(events('scope')[0].subject).toBe('follow_up');
  });

  it('keeps the plan as it was for a follow-up', () => {
    const before = readFileSync(path.join(run.folder.root, 'fix', 'docs', 'todo.md'), 'utf8');
    run.split([planned('repair', ['B1'], ['src/'])], { scope: 'follow_up' });
    expect(readFileSync(path.join(run.folder.root, 'fix', 'docs', 'todo.md'), 'utf8')).toBe(before);
  });

  it.each([
    ['an uncovered unit', [planned('form', ['T1'], ['a'])], /T2/],
    ['a cycle', [planned('a', ['T1'], ['a'], ['b']), planned('b', ['T2'], ['b'], ['a'])], /cycle/],
    ['an unknown dependency', [planned('a', ['T1', 'T2'], ['a'], ['zz'])], /depends on zz/],
    ['no pieces', [], /1 to 30/],
    ['31 pieces', Array.from({ length: 31 }, (_, n) => planned(`p${n}`, ['T1', 'T2'], [`src/${n}`])), /1 to 30/],
  ])('is refused whole for %s', (_, pieces, message) => {
    board.claim(m1, { id: 'P0' });
    const before = dump(run.db);
    expect(() => board.planAdd(m1, { scope: 'phase', reason: 'r', pieces })).toThrow(message);
    expect(dump(run.db)).toEqual(before);
  });

  it.each([1, 30])('takes %i pieces', count => {
    run.split(Array.from({ length: count }, (_, n) => planned(`p${n}`, ['T1', 'T2'], [`src/${n}`])));
    expect(board.pieceList(m1, { page: 1, size: 100 }).total).toBe(count + 1);
  });

  it('is only for the member that holds the split piece', () => {
    board.claim(m1, { id: 'P0' });
    expect(() => board.planAdd(m2, { scope: 'phase', reason: 'r', pieces: two() })).toThrow(/claim P0/);
  });

  it('comes before any other change to the plan', () => {
    expect(() => board.pieceAdd(m2, planned('x', ['T1'], ['a']))).toThrow(/plan add/);
    expect(() => board.pieceDrop(m2, { id: 'P0' })).toThrow(/split/);
  });
});

describe('claims', () => {
  beforeEach(() => run.split([
    planned('form', ['T1'], ['src/a/', 'package.json']), planned('check', ['T2'], ['src/ab/', 'package.json']),
    planned('inside', ['T1'], ['src/a/x.js']), planned('later', ['T2'], ['docs/'], ['form']),
  ]));

  it('gives a free piece, and pieces that share only a shared path beside each other', () => {
    expect(board.claim(m1, { id: 'P1' })).toMatchObject({ id: 'P1', status: 'claimed', claimed_by: 'm1' });
    expect(board.claim(m2, { id: 'P2' }).claimed_by).toBe('m2');
    expect(board.status(m2).holds.id).toBe('P2');
  });

  it.each([
    ['a member that holds a piece', () => { board.claim(m2, { id: 'P2' }); }, 'P1', /you already hold P2/],
    ['a piece that is not open', () => { board.claim(m1, { id: 'P1' }); }, 'P1', /P1 is claimed by m1/],
    ['an unmerged dependency', () => {}, 'P4', /P4 waits for P1 \(open\)/],
    ['overlapping paths', () => { board.claim(m1, { id: 'P1' }); }, 'P3', /overlap those of P1 \(claimed by m1\) at src\/a\/x\.js/],
  ])('refuses %s, naming what is in the way', (_, before, id, message) => {
    before();
    const state = dump(run.db);
    expect(() => board.claim(m2, { id })).toThrow(message);
    expect(dump(run.db)).toEqual(state);
  });

  it('gives a piece once its dependency is merged', () => {
    board.claim(m1, { id: 'P1' });
    board.merged(run.runId, { piece: 'P1', submitted: '1'.repeat(40), changes: [], changedFiles: ['src/a/form.js'], commit: 'c'.repeat(40), summary: 'built' });
    expect(piece('P1')).toMatchObject({ status: 'merged', claimed_by: null });
    expect(board.claim(m2, { id: 'P4' }).status).toBe('claimed');
  });

  it('refuses a piece that does not exist', () => {
    expect(() => board.claim(m1, { id: 'P9' })).toThrow(/no piece P9/);
  });

  it('lets a claimed piece be amended within the overlap rule', () => {
    board.claim(m1, { id: 'P1' });
    board.claim(m2, { id: 'P2' });
    const state = dump(run.db);
    expect(() => board.pieceAmend(m1, { id: 'P2', paths: ['src/a/y.js'] })).toThrow(/P1 \(claimed by m1\)/);
    expect(dump(run.db)).toEqual(state);
    expect(board.pieceAmend(m1, { id: 'P2', paths: ['src/other/'] }).paths).toEqual(['src/other/']);
    expect(() => board.pieceAmend(m1, { id: 'P2', depends_on: ['P3'] })).toThrow(/merged/);
  });

  it('takes a piece back with its reason, and a third time makes it stuck', () => {
    for (const expected of ['open', 'open', 'stuck']) {
      board.claim(m1, { id: 'P1' });
      expect(board.release(m1, { reason: 'blocked' }).status).toBe(expected);
    }
    expect(piece('P1')).toMatchObject({ releases: 3, claimed_by: null });
    expect(() => board.release(m1, { reason: 'again' })).toThrow(/hold no piece/);
  });
});

describe('changing the plan', () => {
  beforeEach(() => run.split(two()));

  it('adds, amends and drops pieces', () => {
    expect(board.pieceAdd(m2, planned('more', ['T1'], ['src/more/'], ['P1']))).toMatchObject({ id: 'P3', depends_on: ['P1'], created_by: 'm2' });
    expect(board.pieceAmend(m2, { id: 'P3', title: 'Renamed', covers: ['T2'] })).toMatchObject({ title: 'Renamed', covers: ['T2'] });
    expect(board.pieceDrop(m1, { id: 'P3' }).status).toBe('dropped');
  });

  it.each([
    ['a drop that uncovers a unit', () => board.pieceDrop(m1, { id: 'P1' }), /T1/],
    ['an amend that uncovers a unit', () => board.pieceAmend(m1, { id: 'P1', covers: ['T2'] }), /T1/],
    ['an amend that makes a cycle', () => { board.pieceAmend(m1, { id: 'P1', depends_on: ['P2'] }); board.pieceAmend(m1, { id: 'P2', depends_on: ['P1'] }); }, /cycle/],
    ['a new piece that depends on nothing known', () => board.pieceAdd(m1, planned('x', ['T1'], ['x'], ['P9'])), /P9/],
    ['a drop of a claimed piece', () => { board.claim(m2, { id: 'P2' }); board.pieceDrop(m1, { id: 'P2' }); }, /claimed/],
  ])('refuses %s', (_, act, message) => {
    expect(act).toThrow(message);
  });

  it('validates merge dependencies on add, amend and drop, including cycles across both kinds', () => {
    expect(() => board.pieceAdd(m1, { ...planned('new', ['T1'], ['a']), merge_after: ['P99'] })).toThrow(/P99/);
    board.pieceAmend(m1, { id: 'P2', merge_after: ['P1'] });
    expect(() => board.pieceDrop(m1, { id: 'P1' })).toThrow(/P2 depends on P1/);
    expect(() => board.pieceAmend(m1, { id: 'P1', depends_on: ['P2'] })).toThrow(/cycle/);
    expect(piece('P1').depends_on).toEqual([]);
    expect(board.pieceAmend(m1, { id: 'P2', depends_on: ['P1'], merge_after: [] }).merge_after).toEqual([]);
  });

  it('refuses to drop a piece another depends on', () => {
    board.pieceAdd(m1, planned('extra', ['T1'], ['src/e/']));
    board.pieceAdd(m1, planned('after', ['T1'], ['src/f/'], ['P3']));
    expect(() => board.pieceDrop(m1, { id: 'P3' })).toThrow(/P4 depends on P3/);
  });
});

describe('notes', () => {
  const note = (body, paths = [], member = m1) => board.noteAdd(member, { kind: 'fact', body, paths });
  const search = (given = {}) => board.noteSearch(m2, { page: 1, size: 20, ...given });

  it('are added, edited, confirmed and deleted by any member, with the old text kept', () => {
    expect(note('The port is read from APP_PORT')).toMatchObject({ id: 'N1', author: 'm1', revision: 1 });
    expect(board.noteEdit(m2, { id: 'N1', body: 'The port is read from PORT' })).toMatchObject({ revision: 2, author: 'm1' });
    board.noteDelete(m2, { id: 'N1' });
    expect(search().total).toBe(0);
    expect(events('note_edit').map(event => event.detail)).toEqual(['The port is read from APP_PORT']);
    expect(events('note_delete').map(event => event.detail)).toEqual(['The port is read from PORT']);
    expect(note('Another').id).toBe('N2');
  });

  it('are found by their text', () => {
    note('Forms post JSON');
    note('Logs go to stderr');
    expect(search({ text: 'json' }).items.map(found => found.id)).toEqual(['N1']);
  });

  it('are marked out of date by a merge of a file they are about, and shown after current ones', () => {
    run.split(two());
    note('The form has two fields', ['src/form/']);
    note('The check is slow', ['src/check/']);
    note('No paths');
    board.claim(m2, { id: 'P1' });
    const marked = board.merged(run.runId, { piece: 'P1', submitted: '1'.repeat(40), changes: [], changedFiles: ['src/form/index.js'], commit: 'c'.repeat(40), summary: 'built' });
    expect(marked.map(found => found.id)).toEqual(['N1']);
    expect(search().items.map(found => [found.id, found.possibly_outdated_by])).toEqual([['N3', null], ['N2', null], ['N1', 'P1']]);
    expect(board.noteConfirm(m1, { id: 'N1' }).possibly_outdated_by).toBeNull();
    board.claim(m1, { id: 'P2' });
    board.merged(run.runId, { piece: 'P2', submitted: '1'.repeat(40), changes: [], changedFiles: ['src/check/a.js'], commit: 'd'.repeat(40), summary: 'built' });
    expect(board.noteEdit(m1, { id: 'N2', body: 'The check is fast' }).possibly_outdated_by).toBeNull();
  });

  it("cannot change the owner's answers", () => {
    board.ownerNote(run.runId, { body: 'Use the short form' });
    expect(() => board.noteEdit(m1, { id: 'N1', body: 'no' })).toThrow(/owner/);
    expect(() => board.noteDelete(m1, { id: 'N1' })).toThrow(/owner/);
  });

  it('are listed a page at a time', () => {
    for (let n = 1; n <= 23; n += 1) note(`Note ${n}`);
    expect(search()).toMatchObject({ total: 23, page: 1, size: 20 });
    expect(search().items).toHaveLength(20);
    expect(search({ page: 2 }).items.map(found => found.id)).toEqual(['N3', 'N2', 'N1']);
    expect(search({ size: 100 }).items).toHaveLength(23);
  });
});

describe('messages', () => {
  const inbox = member => board.inbox(member, { page: 1, size: 20 }).items;

  it('go to one member, or to all the others', () => {
    board.say(m1, { to: 'm2', text: 'The form is ready' });
    expect(board.say(m2, { to: 'all', text: 'Check is next' })).toEqual({ sent: ['m1'] });
    expect(inbox(m2)).toEqual([expect.objectContaining({ from: 'm1', text: 'The form is ready' })]);
    expect(inbox(m1)).toEqual([expect.objectContaining({ from: 'm2', text: 'Check is next' })]);
  });

  it('wake the one member they are for until they are delivered; those to all, and the service’s, wake nobody', () => {
    const woken = () => [...board.woken(run.runId)];
    board.say(m1, { to: 'all', text: 'Check is next' });
    board.rebrief(run.runId, { brief: BRIEF, found: readUnits({ brief: BRIEF, worktree: path.join(run.folder.root, 'fix') }) });
    expect(board.unread(run.runId)).toEqual(new Set(['m1', 'm2']));
    expect(woken()).toEqual([]);
    board.say(m1, { to: 'm2', text: 'The form is ready' });
    expect(woken()).toEqual(['m2']);
    board.startTurn(run.runId, 'm2', null, board.messagesFor(run.runId, 'm2').map(one => one.id));
    expect(woken()).toEqual([]);
  });

  it('are delivered once and stay readable', () => {
    board.say(m1, { to: 'm2', text: 'Hello' });
    expect(board.status(m2).unread).toBe(1);
    expect(inbox(m2)[0].new).toBe(true);
    expect(inbox(m2)).toEqual([expect.objectContaining({ text: 'Hello', new: false })]);
    expect(board.status(m2).unread).toBe(0);
  });

  it.each([['m9', /no member m9/], ['m1', /yourself/]])('refuses a message to %s', (to, message) => {
    expect(() => board.say(m1, { to, text: 'x' })).toThrow(message);
  });

  it('marks a member that waits', () => {
    board.wait(m2);
    expect(board.status(m1).members[1].status).toBe('waiting');
  });
});
