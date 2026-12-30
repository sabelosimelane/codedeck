/** Only what an open owner question blocks waits; everything else goes on (Adaptive clarifications §4). */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { readRows } from '../src/board/rows.js';
import { digestOf, readUnits } from '../src/board/units.js';
import { ownerHolds } from '../src/owner-holds.js';
import { checkedRecord, detailOf } from '../src/board/recovery-records.js';
import { fittedRecord, readyItems } from '../src/ready-scope.js';
import { recoveryPage } from '../src/recovery-page.js';
import { claimToSuspend } from '../src/staffing.js';
import { planned, scriptedRun } from '../test-support/board.js';
import { writeFiles } from '../test-support/repo.js';

const large = vi.hoisted(() => ({ items: null }));
// A round cannot practically be brought to the largest record, so a test may hand the board its items.
vi.mock('../src/ready-scope.js', async original => {
  const actual = await original();
  return { ...actual, readyItems: given => large.items ?? actual.readyItems(given) };
});
afterEach(() => { large.items = null; });

const unit = (id, text = `Build ${id}`, given = {}) => ({ id, text, line: null, done: 0, ...given });
const piece = (id, covers, given = {}) => ({ id, kind: 'work', status: 'open', covers, depends_on: [], merge_after: [], investigation: null, ...given });
const obligation = (id, text, given = {}) => ({ id, text, phase: null, source: { path: 'request', line: 1 }, ...given });
const question = (id, targets, given = {}) => ({ id, kind: 'behaviour', targets, dependants: [], pieceId: null, ...given });
const listed = found => Object.fromEntries(found);
const holds = given => {
  const { pieces, units } = ownerHolds({ units: [], pieces: [], obligations: [], phase: { source: null, heading: null }, questions: [], ...given });
  return { pieces: listed(pieces), units: listed(units) };
};

describe('what a question holds', () => {
  const units = [unit('T1', 'R1: Carton'), unit('T2', 'R2: Caption'), unit('T3', 'R3: Weight')];
  const obligations = [obligation('R1', 'Carton'), obligation('R2', 'Caption'), obligation('R3', 'Weight')];

  it('holds the piece of its target and what depends on it, and nothing else', () => {
    const pieces = [piece('P1', ['T1']), piece('P2', ['T2'], { depends_on: ['P1'] }), piece('P3', ['T3'])];
    expect(holds({ units, obligations, pieces, questions: [question('Q1', ['R1'])] })).toEqual({ pieces: { P1: ['Q1'], P2: ['Q1'] }, units: { T1: ['Q1'] } });
  });

  it('holds declared dependants, and an item two questions name for both', () => {
    const pieces = [piece('P1', ['T1']), piece('P2', ['T2']), piece('P3', ['T3'])];
    const questions = [question('Q10', ['T3'], { dependants: ['R2'] }), question('Q2', ['R1'], { dependants: ['T2'] })];
    expect(holds({ units, obligations, pieces, questions }).pieces).toEqual({ P1: ['Q2'], P2: ['Q2', 'Q10'], P3: ['Q10'] });
    expect(holds({ units, obligations, pieces, questions: questions.slice(0, 1) }).pieces).toEqual({ P2: ['Q10'], P3: ['Q10'] });
  });

  it('follows merge order and a merged target, and ends in a cycle', () => {
    const pieces = [piece('P1', ['T1'], { status: 'merged' }), piece('P2', ['T2'], { merge_after: ['P1', 'P3'] }), piece('P3', ['T3'], { depends_on: ['P2'] })];
    expect(holds({ units, obligations, pieces, questions: [question('Q1', ['R1'])] }).pieces).toEqual({ P2: ['Q1'], P3: ['Q1'] });
  });

  describe('requirements and units with the same words', () => {
    const at = line => ({ phase: 2, source: { path: 'todo.md', line } });
    const phase = { source: 'todo.md', heading: 'Phase 2: Keep eligible work moving' };
    const stands = (id, line) => unit(id, 'Check validation', { line });
    const twins = [obligation('R2', 'Check validation', at(39)), obligation('R3', 'Check validation', at(40))];
    const found = (givenUnits, obligations, target) => holds({
      units: [...givenUnits, unit('T9', 'Other work', { line: 60 })], obligations, phase,
      pieces: [piece('P9', ['T9'])], questions: [question('Q1', [target], { pieceId: 'P9' })],
    }).units;

    it('holds no unit for a requirement of another phase', () => {
      const later = obligation('R6', 'Check validation', { phase: 3, source: { path: 'todo.md', line: 50 } });
      expect(found([stands('T1', 39)], [twins[0], later], 'R6')).toEqual({});
    });

    it('leaves a unit on the line of another requirement with the same words', () => {
      expect(found([stands('T2', 40)], twins, 'R2')).toEqual({});
      expect(found([stands('T2', 40)], twins, 'R3')).toEqual({ T2: ['Q1'] });
    });

    it.each([39, 41])('holds its own task for its requirement on line %i', line => {
      expect(found([stands('T1', line), stands('T2', 40)], twins, 'R2')).toEqual({ T1: ['Q1'] });
    });

    const both = { T1: ['Q1'], T2: ['Q1'] };

    it('R2 with T2 on line 40 listed before T1 on line 41', () => {
      expect(found([stands('T2', 40), stands('T1', 41)], twins, 'R2')).toEqual({ T1: ['Q1'] });
    });

    it('R2 with T1 on line 40 and T2 on line 41', () => {
      expect(found([stands('T1', 40), stands('T2', 41)], twins, 'R2')).toEqual(both);
    });

    it('R3 with T1 on line 40 and T2 on line 41', () => {
      expect(found([stands('T1', 40), stands('T2', 41)], twins, 'R3')).toEqual(both);
    });

    it('R2 with T1 on line 39 and T2 on line 40', () => {
      expect(found([stands('T1', 39), stands('T2', 40)], twins, 'R2')).toEqual({ T1: ['Q1'] });
    });

    it.each([['T1 first', ['T1', 'T2']], ['T2 first', ['T2', 'T1']]])('keeps the unmoved task to its requirement, listed %s', (_name, order) => {
      const lines = { T1: 41, T2: 40 };
      expect(found(order.map(id => stands(id, lines[id])), twins, 'R3')).toEqual({ T2: ['Q1'] });
    });

    it('holds every task that cannot be told apart', () => {
      const moved = [stands('T1', 41), stands('T2', 42), stands('T3', 43)];
      expect(found(moved, twins, 'R2')).toEqual({ T1: ['Q1'], T2: ['Q1'], T3: ['Q1'] });
    });
  });

  it('holds both meanings of a label that names a requirement and a unit', () => {
    const colliding = [unit('T1', 'T2: Carton'), unit('T2', 'T1: Caption'), unit('T3', 'R3: Weight')];
    const named = [obligation('T2', 'Carton'), obligation('T1', 'Caption'), obligation('R3', 'Weight')];
    const pieces = [piece('P1', ['T1']), piece('P2', ['T2']), piece('P3', ['T3'])];
    expect(holds({ units: colliding, obligations: named, pieces, questions: [question('Q1', ['T2'])] }).pieces).toEqual({ P1: ['Q1'], P2: ['Q1'] });
  });

  it('holds everything for a request that names nothing to do, but no read-only investigation', () => {
    const pieces = [piece('P0', [], { kind: 'split' }), piece('P4', ['T1'], { investigation: 'H1' })];
    expect(holds({ units, obligations, pieces, questions: [question('Q1', ['request'], { kind: 'intake' })] }))
      .toEqual({ pieces: { P0: ['Q1'] }, units: { T1: ['Q1'], T2: ['Q1'], T3: ['Q1'] } });
  });

  it('holds the split only when no unit is left to plan', () => {
    const pieces = [piece('P0', [], { kind: 'split' })];
    expect(holds({ units, obligations, pieces, questions: [question('Q1', ['R1', 'R2'])] }).pieces).toEqual({});
    expect(holds({ units, obligations, pieces, questions: [question('Q1', ['R1', 'R2']), question('Q2', ['R3'])] }).pieces).toEqual({ P0: ['Q1', 'Q2'] });
  });

  it('lets no question about extra or its own service work hold what was asked for', () => {
    const pieces = [piece('P1', ['T1'])];
    const questions = [question('Q1', ['R1'], { kind: 'expansion' }), question('Q2', ['request'], { kind: 'service' })];
    expect(holds({ units, obligations, pieces, questions })).toEqual({ pieces: {}, units: {} });
  });

  describe('in a phase', () => {
    const phase = { source: 'docs/todo.md', heading: 'Phase 2: Labels' };
    const at = (line, number = 2) => ({ phase: number, source: { path: 'docs/todo.md', line } });
    const tasks = [unit('T1', 'Print the label', { line: 5 }), unit('T2', 'Print the label', { line: 6 }), unit('T3', `Weigh ${'x '.repeat(20)}end`, { line: 7 })];
    const pinned = [obligation('R1', 'Print the label', at(5)), obligation('R2', 'Print the label', at(6)), obligation('R3', 'Weigh x x', at(7)),
      obligation('R4', 'Choose the region', at(12, 3)), obligation('R5', 'Keep it small')];
    const pieces = [piece('P1', ['T1']), piece('P2', ['T2']), piece('P3', ['T3'])];
    const held = (target, given) => holds({ units: tasks, obligations: pinned, phase, pieces, questions: [question('Q1', [target], given)] }).pieces;

    it('tells repeated tasks apart by their line and knows a part of a long one', () => {
      expect([held('R1'), held('R2'), held('R3')]).toEqual([{ P1: ['Q1'] }, { P2: ['Q1'] }, { P3: ['Q1'] }]);
    });
    it('holds nothing now for a decision a later phase needs', () => {
      expect(held('R4', { pieceId: 'P1' })).toEqual({});
    });
    it('holds what the asker was working on when a target has no place on the board, and everything without that', () => {
      expect(held('R5', { pieceId: 'P2' })).toEqual({ P2: ['Q1'] });
      expect(held('R5')).toEqual({ P1: ['Q1'], P2: ['Q1'], P3: ['Q1'] });
    });
    it.each([
      ['is the split', piece('P0', [], { kind: 'split', status: 'merged' })], ['is merged', piece('P0', [], { status: 'merged' })],
      ['was dropped', piece('P0', [], { status: 'dropped' })], ['only investigates', piece('P0', [], { investigation: 'H1' })], ['is unknown', piece('P9', [], { status: 'merged' })],
    ])('holds everything when what the asker was working on %s', (_why, asker) => {
      const found = holds({ units: tasks, obligations: pinned, phase, pieces: [asker, ...pieces], questions: [question('Q1', ['R5'], { pieceId: 'P0' })] });
      expect(found.pieces).toMatchObject({ P1: ['Q1'], P2: ['Q1'], P3: ['Q1'] });
    });
  });

  it.each([
    ['units', { units: null }], ['units[0].id', { units: [unit('')] }], ['units[0].text', { units: [unit('T1', 3)] }], ['units[0].line', { units: [unit('T1', 'a', { line: 0 })] }],
    ['units[0].done', { units: [unit('T1', 'a', { done: 2 })] }], ['pieces', { pieces: 1 }], ['pieces[0].id', { pieces: [piece(null, [])] }],
    ['pieces[0].kind', { pieces: [piece('P1', [], { kind: 'other' })] }], ['pieces[0].status', { pieces: [piece('P1', [], { status: 'gone' })] }],
    ['pieces[0].covers', { pieces: [piece('P1', 'T1')] }], ['pieces[0].depends_on', { pieces: [piece('P1', [], { depends_on: [1] })] }],
    ['pieces[0].merge_after', { pieces: [piece('P1', [], { merge_after: null })] }], ['pieces[0].investigation', { pieces: [piece('P1', [], { investigation: 2 })] }],
    ['obligations', { obligations: {} }], ['obligations[0].id', { obligations: [obligation('', 'a')] }], ['obligations[0].text', { obligations: [obligation('R1', '')] }],
    ['obligations[0].phase', { obligations: [obligation('R1', 'a', { phase: 'two' })] }], ['obligations[0].source', { obligations: [obligation('R1', 'a', { source: null })] }],
    ['phase', { phase: null }], ['phase.source', { phase: { source: 1, heading: null } }], ['phase.heading', { phase: { source: 'a.md', heading: 4 } }],
    ['questions', { questions: null }], ['questions[0].id', { questions: [question('one', ['R1'])] }], ['questions[0].kind', { questions: [question('Q1', ['R1'], { kind: 'guess' })] }],
    ['questions[0].targets', { questions: [question('Q1', [])] }], ['questions[0].dependants', { questions: [question('Q1', ['R1'], { dependants: null })] }],
    ['questions[0].pieceId', { questions: [question('Q1', ['R1'], { pieceId: 4 })] }],
  ])('refuses a missing or invalid %s', (field, given) => {
    expect(() => holds(given)).toThrow(`owner holds: ${field} `);
  });
});

describe('what each item waits for', () => {
  const states = (units, pieces, heldUnits = new Map()) => readyItems({ units, pieces: pieces.map(one => ({ held: null, waits_for: [], ...one })), heldUnits });
  it('tells ready, building, waiting, later, stuck and built apart, with the reasons', () => {
    const units = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'].map(id => unit(id));
    const pieces = [
      piece('P1', ['T1'], { held: 'Q1', waits_for: ['Q1', 'Q2'] }), piece('P2', ['T2'], { status: 'claimed' }), piece('P3', ['T3'], { depends_on: ['P2'], merge_after: ['P4'] }),
      piece('P4', ['T4'], { status: 'stuck' }), piece('P5', ['T5'], { status: 'merged' }), piece('P6', ['T6'], { held: 'R3' }), piece('P7', ['T7']),
    ];
    const plainItem = { questionIds: [], ruleIds: [], after: [] };
    expect(states(units, pieces, new Map([['T8', ['Q4']]]))).toEqual([
      { ...plainItem, id: 'T1', text: 'Build T1', state: 'held', questionIds: ['Q1', 'Q2'] }, { ...plainItem, id: 'T2', text: 'Build T2', state: 'building' },
      { ...plainItem, id: 'T3', text: 'Build T3', state: 'later', after: ['T2', 'T4'] }, { ...plainItem, id: 'T4', text: 'Build T4', state: 'stuck' },
      { ...plainItem, id: 'T5', text: 'Build T5', state: 'built' }, { ...plainItem, id: 'T6', text: 'Build T6', state: 'held', ruleIds: ['R3'] },
      { ...plainItem, id: 'T7', text: 'Build T7', state: 'ready' }, { ...plainItem, id: 'T8', text: 'Build T8', state: 'held', questionIds: ['Q4'] },
    ]);
  });
  it('leaves out what was done before the round and what only investigates, and shortens a long item', () => {
    const units = [unit('T1', 'Old', { done: 1 }), unit('T2', `A ${'very '.repeat(60)}\nlong one`)];
    const [item, ...others] = states(units, [piece('P1', ['T2'], { status: 'claimed', investigation: 'H1' })]);
    expect(others).toEqual([]);
    expect(item).toMatchObject({ id: 'T2', state: 'ready' });
    expect(item.text).toMatch(/^A very .*…$/);
    expect(item.text.length).toBeLessThanOrEqual(120);
  });
});

describe('which held claim makes room', () => {
  const member = (id, status = 'idle') => ({ id, status });
  const waiting = piece('P1', ['T1'], { status: 'claimed', claimed_by: 'm1', held: 'Q1', waits_for: ['Q1'], paths: ['src/'] });
  const ready = (id, paths, given) => piece(id, ['T2'], { claimed_by: null, paths, waits_for: [], ...given });
  const pick = given => claimToSuspend({ members: [member('m1')], sharedPaths: [], uncovered: 0, running: new Set(), resting: new Set(), pieces: [waiting, ready('P2', ['src/form/'])], ...given });

  it('opens the claim of a member that could build something, also when its own files were in the way', () => {
    expect(pick()).toBe('m1');
    expect(pick({ pieces: [waiting], uncovered: 1 })).toBe('m1');
  });
  it.each([
    ['nothing else is ready', { pieces: [waiting, ready('P2', ['lib/'], { depends_on: ['P1'] })] }],
    ['a merge has to come first', { pieces: [waiting, ready('P2', ['lib/'], { merge_after: ['P1'] })] }],
    ['somebody is free for it', { members: [member('m1'), member('m2')] }],
    ['its turn has not ended', { running: new Set(['m1']) }], ['it rests', { resting: new Set(['m1']) }],
    ['the piece waits for nobody', { pieces: [{ ...waiting, held: null, waits_for: [] }, ready('P2', ['lib/'])] }],
  ])('keeps the claim when %s', (_why, given) => expect(pick(given)).toBeNull());
});

const file = '.codedeck/runs/ab12/obligations.json';
const link = { workflowRunId: randomUUID(), stepIndex: 1, attempt: 1 };
const ITEMS = ['Carton', 'Caption', 'Partner access', 'Weight', 'Volume'];
let run;
let second;
afterEach(() => { second?.close(); second = undefined; run?.close(); run = undefined; });

function world({ decisions = 'owner-v1', members = 2, split = true, pieces } = {}) {
  run = scriptedRun({ members, staffing: 'self' });
  const open = db => createBoard({ db, home: run.home, adaptive: { intent: 'deliver' }, currentLink: () => link });
  const board = open(run.db);
  const { runId, as } = run;
  const worktree = board.read(runId).run.run_worktree;
  const briefOf = (items = ITEMS) => {
    const contents = JSON.stringify({
      version: 1, intent: 'deliver', progressFile: null,
      obligations: items.map((text, index) => ({ id: `R${index + 1}`, text, occurrence: 1, phase: null, source: { path: 'request', digest: digestOf('request'), line: index + 1, section: null } })),
      ...(decisions && { decisions }),
    });
    writeFiles(worktree, { [file]: contents });
    return `Build the shipment.\nOBLIGATIONS ${file} sha256=${digestOf(contents)}`;
  };
  const rebrief = items => { const brief = briefOf(items); board.rebrief(runId, { brief, found: readUnits({ brief, worktree, adaptive: true }) }); };
  rebrief();
  const ask = (targets, given = {}, who = 'm1') => board.askOwner(as(who), { question: `About ${targets.join(' and ')}?`, kind: 'behaviour', targets, ...given }).asked;
  const row = id => board.read(runId).pieces.find(one => one.id === id);
  const seqOf = id => readRows(run.db, 'events', { run_id: runId, kind: 'owner_question', subject: id }).at(-1).id;
  const decide = (questionId, answer = 'Large') => board.recoveryAnswer(runId, {
    questionId, generation: 1, operationId: randomUUID(), action: 'answer', answer, via: 'host', workflowRunId: link.workflowRunId, questionSeq: seqOf(questionId),
  });
  const plan = pieces ?? [planned('carton', ['T1'], ['src/carton/']), planned('caption', ['T2'], ['src/caption/'], ['carton']), planned('partner', ['T3'], ['src/partner/']),
    planned('weight', ['T4'], ['src/weight/']), planned('volume', ['T5'], ['src/volume/'])];
  const splitNow = () => { board.claim(as('m1'), { id: 'P0' }); return board.planAdd(as('m1'), { scope: 'phase', reason: 'one piece each', pieces: plan }); };
  const merge = (id, who) => {
    if (row(id).status === 'open') board.claim(as(who), { id });
    board.beginFinish(as(who));
    board.merged(runId, { piece: id, changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: `built ${id}`, done: [] });
  };
  return { board, runId, as, ask, row, decide, rebrief, merge, splitNow, reconnect: () => { second = openDatabase(path.join(run.home, 'crew.db')); return open(second); }, ...(split && { planned: splitNow() }) };
}

describe('the board', () => {
  it('claims the first ready piece behind a held one, and refuses what waits by its question', () => {
    const w = world({ split: false });
    const both = w.ask(['R1'], { dependants: ['R2'] });
    const partner = w.ask(['R3'], { kind: 'permission' });
    expect(w.splitNow().claimed).toMatchObject({ id: 'P4', held: null, waits_for: [] });
    expect(['P1', 'P2', 'P3'].map(id => w.row(id).waits_for)).toEqual([[both], [both], [partner]]);
    for (const [id, asked] of [['P1', both], ['P3', partner]]) expect(() => w.board.claim(w.as('m2'), { id })).toThrow(`${id} waits for the owner's answer to ${asked}`);
    expect(w.board.claim(w.as('m2'), { id: 'P5' }).claimed_by).toBe('m2');
  });

  it('releases an item only with the last question that holds it, and keeps the order of the plan', () => {
    const w = world();
    w.board.release(w.as('m1'), { reason: 'asks first' });
    const first = w.ask(['R1'], { dependants: ['R2'] });
    const caption = w.ask(['R2']);
    expect(w.decide(first).state).toBe('applied');
    expect([w.row('P1').held, w.row('P2').waits_for]).toEqual([null, [caption]]);
    expect(() => w.board.claim(w.as('m2'), { id: 'P2' })).toThrow(/P2 waits for P1 \(open\).*owner's answer to Q2/);
    w.merge('P1', 'm1');
    expect(() => w.board.claim(w.as('m1'), { id: 'P2' })).toThrow(`owner's answer to ${caption}`);
    w.decide(caption);
    expect(w.board.claim(w.as('m1'), { id: 'P2' }).claimed_by).toBe('m1');
  });

  it('keeps a piece waiting through what is already built, whatever dependency is taken away', () => {
    const w = world({ pieces: [planned('carton', ['T1'], ['src/carton/']), planned('caption', ['T2'], ['src/caption/'], ['carton']), planned('partner', ['T3'], ['src/partner/'], ['caption']),
      planned('rest', ['T4', 'T5'], ['src/rest/'])] });
    w.merge('P1', 'm1');
    w.merge('P2', 'm1');
    w.board.claim(w.as('m1'), { id: 'P3' });
    const id = w.ask(['R1']);
    const amend = changes => w.board.pieceAmend(w.as('m1'), { id: 'P3', ...changes });
    for (const changes of [{ depends_on: [] }, { depends_on: [], covers: ['T3', 'T4'] }]) expect(() => amend(changes)).toThrow(`P3 waits for the owner's answer to ${id} through what it depends on`);
    expect(w.row('P3')).toMatchObject({ depends_on: ['P2'], waits_for: [id] });
    expect(() => w.board.beginFinish(w.as('m1'))).toThrow(`owner's answer to ${id}`);
    expect(amend({ depends_on: ['P1'] }).waits_for).toEqual([id]);
    expect(amend({ depends_on: [], merge_after: ['P1'] }).waits_for).toEqual([id]);
    w.decide(id);
    expect(amend({ merge_after: [] })).toMatchObject({ merge_after: [], waits_for: [] });
  });

  it('still lets the ready part of a waiting piece be split off', () => {
    const w = world({ pieces: [planned('carton', ['T1'], ['src/carton/']), planned('both', ['T2', 'T3'], ['src/both/'], ['carton']), planned('rest', ['T4', 'T5'], ['src/rest/'])] });
    const id = w.ask(['R2']);
    w.board.pieceAdd(w.as('m2'), { title: 'Caption', goal: 'The caption alone', covers: ['T2'], paths: ['src/caption/'], depends_on: ['P1'], merge_after: [] });
    expect(w.board.pieceAmend(w.as('m2'), { id: 'P2', covers: ['T3'] }).waits_for).toEqual([]);
    expect(w.row('P4').waits_for).toEqual([id]);
  });

  it('checks a direct claim against a hold another connection has just written, and the other way round', () => {
    const w = world({ members: 3 });
    const other = w.reconnect();
    other.askOwner(w.as('m3'), { question: 'Which partner?', kind: 'permission', targets: ['R3'] });
    expect(() => w.board.claim(w.as('m2'), { id: 'P3' })).toThrow(/owner's answer to Q1/);
    w.board.claim(w.as('m2'), { id: 'P4' });
    other.askOwner(w.as('m3'), { question: 'Which unit of weight?', kind: 'behaviour', targets: ['R4'] });
    expect(() => w.board.beginFinish(w.as('m2'))).toThrow(/P4 waits for the owner's answer to Q2/);
    expect(w.board.messagesFor(w.runId, 'm2').map(one => one.body).join()).toContain('Q2');
  });

  it('fences a merge that was on its way when the question was asked', () => {
    const w = world();
    const { generation } = w.board.beginFinish(w.as('m1'));
    w.ask(['R1'], {}, 'm2');
    expect(w.board.landable(w.runId, 'P1', generation)).toBe(false);
    expect(() => w.board.merged(w.runId, { piece: 'P1', changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'late' })).toThrow(/owner's answer/);
    w.board.refuseFinish(w.runId, 'P1', 'held');
    expect(w.row('P1')).toMatchObject({ status: 'claimed', claimed_by: 'm1', held: 'Q1' });
  });

  it('gives a held claim back without counting it, fences its turn and keeps where its work is', () => {
    const w = world();
    const { generation } = (w.board.startTurn(w.runId, 'm1'), w.board.beginFinish(w.as('m1')));
    w.board.refuseFinish(w.runId, 'P1', 'again');
    const asked = w.ask(['R1']);
    const id = w.board.suspendHeld(w.runId, 'm1');
    expect(w.row('P1')).toMatchObject({ status: 'open', claimed_by: null, releases: 0, turns_used: 1, held: asked });
    expect(w.board.suspensions(w.runId)).toEqual([{ id, memberId: 'm1', pieceId: 'P1' }]);
    expect(w.reconnect().suspensions(w.runId)).toHaveLength(1);
    expect(w.board.landable(w.runId, 'P1', generation)).toBe(false);
    expect(() => w.board.suspendHeld(w.runId, 'm1')).toThrow(/holds no piece/);
    w.board.suspensionSettled(w.runId, id, 'refs/crew/kept/m1-abc');
    w.board.suspensionSettled(w.runId, id, 'refs/crew/kept/m1-abc');
    expect(w.board.suspensions(w.runId)).toEqual([]);
    w.decide(asked);
    expect(w.board.claim(w.as('m1'), { id: 'P1' }).unfinished_work).toEqual(['refs/crew/kept/m1-abc']);
    expect(() => w.board.suspendHeld(w.runId, 'm1')).toThrow(/waits for no answer/);
  });

  it('holds a unit nobody has planned yet and the plan itself when nothing is left to plan', () => {
    const w = world({ split: false });
    w.board.claim(w.as('m1'), { id: 'P0' });
    w.ask(['request'], { kind: 'intake' });
    expect(w.board.read(w.runId).heldUnits).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);
    expect(() => w.board.planAdd(w.as('m1'), { scope: 'phase', reason: 'guess', pieces: ITEMS.map((_, index) => planned(`p${index}`, [`T${index + 1}`], [`src/${index}/`])) })).toThrow(/P0 waits for the owner's answer to Q1/);
  });

  it('carries what waits over a plan that replaces the units', () => {
    const w = world({ split: false });
    w.board.claim(w.as('m1'), { id: 'P0' });
    const id = w.ask(['R1']);
    const plan = w.board.planAdd(w.as('m1'), { scope: 'follow_up', reason: 'repairs come first', pieces: [planned('fix', ['B1'], ['src/'])] });
    expect(plan.claimed).toBeNull();
    expect(w.row('P1').waits_for).toEqual([id]);
    expect(() => w.board.claim(w.as('m2'), { id: 'P1' })).toThrow(`owner's answer to ${id}`);
    w.decide(id);
    expect(w.board.claim(w.as('m2'), { id: 'P1' }).claimed_by).toBe('m2');
  });

  it('gives an answer to whoever builds what it released, not only to the asker', () => {
    const w = world({ members: 3 });
    w.board.claim(w.as('m2'), { id: 'P3' });
    const access = w.ask(['R3'], { kind: 'permission', question: 'May the partner see it?' });
    const heard = who => w.board.messagesFor(w.runId, who).map(one => one.body).filter(body => body.startsWith('The owner answered'));
    w.decide(access, 'No. Keep it off');
    for (const who of ['m1', 'm2']) expect(heard(who)).toEqual([expect.stringMatching(/\[Q1\].*grants no access: No\. Keep it off$/)]);
    expect(heard('m3')).toEqual([]);
    const decision = { id: access, kind: 'permission', askedBy: 'm1', targets: ['R3'], question: 'May the partner see it?', answer: 'No. Keep it off' };
    expect(w.row('P3').decisions).toEqual([decision]);
    expect(w.board.status(w.as('m3')).pieces.items.find(one => one.id === 'P3').decisions).toEqual([access]);
    w.board.release(w.as('m2'), { reason: 'another builds it' });
    expect(w.board.claim(w.as('m3'), { id: 'P3' }).decisions).toEqual([decision]);
    expect(w.reconnect().read(w.runId).pieces.find(one => one.id === 'P3').decisions).toEqual([decision]);
    expect(w.row('P4')).not.toHaveProperty('decisions');
  });

  it('shows no decision for a question that was replaced', () => {
    const w = world();
    w.ask(['R1']);
    w.rebrief([...ITEMS, 'Colour']);
    expect(w.row('P1')).not.toHaveProperty('decisions');
  });

  it('shows a decision only to the request it was made for', () => {
    const w = world();
    const decisions = () => w.board.read(w.runId).pieces.flatMap(one => (one.decisions ?? []).map(({ id, answer }) => [one.id, id, answer]));
    const access = w.ask(['R3'], { kind: 'permission', question: 'May the partner see it?' });
    w.decide(access, 'Yes, the partner may');
    w.rebrief();
    expect(decisions()).toEqual([['P3', access, 'Yes, the partner may']]);
    const other = ['Carton', 'Caption', 'Customer records', 'Weight', 'Volume'];
    w.rebrief(other);
    expect(decisions()).toEqual([]);
    const again = w.ask(['R1'], { question: 'Which carton?' });
    w.decide(again, 'Large');
    w.rebrief(other);
    expect(decisions()).toEqual([['P1', again, 'Large'], ['P2', again, 'Large']]);
    expect(w.reconnect().read(w.runId).pieces.find(one => one.id === 'P3')).not.toHaveProperty('decisions');
    w.rebrief();
    expect(decisions()).toEqual([]);
  });

  it('counts messages as read only with the turn that carries them', () => {
    const w = world();
    w.board.message(w.runId, { from: 'owner', to: 'm1', body: 'Keep it off' });
    const carried = w.board.messagesFor(w.runId, 'm1');
    expect(carried.at(-1).body).toBe('Keep it off');
    expect(w.board.messagesFor(w.runId, 'm1')).toEqual(carried);
    w.board.message(w.runId, { from: 'owner', to: 'm1', body: 'And quiet' });
    w.board.startTurn(w.runId, 'm1', null, carried.map(one => one.id));
    expect(w.board.messagesFor(w.runId, 'm1').map(one => one.body)).toEqual(['And quiet']);
    expect(() => w.board.startTurn(w.runId, 'm2', null, [carried[0].id])).toThrow(/startTurn: message/);
  });

  it('keeps an item held when its piece is changed, and lets the free part of one go', () => {
    const w = world({ pieces: [planned('both', ['T1', 'T4'], ['src/']), planned('rest', ['T2', 'T3', 'T5'], ['lib/'], ['both'])] });
    w.ask(['R1']);
    expect(() => w.board.pieceDrop(w.as('m1'), { id: 'P2' })).toThrow(/waits for Q1/);
    expect(() => w.board.pieceAmend(w.as('m1'), { id: 'P2', depends_on: [] })).toThrow(/must go on waiting for P1/);
    const added = w.board.pieceAdd(w.as('m1'), planned('carton', ['T1'], ['carton/']));
    expect(added.held).toBe('Q1');
    expect(w.board.pieceAmend(w.as('m1'), { id: 'P1', covers: ['T4'] }).held).toBeNull();
  });

  it('leaves read-only investigations of what waits open, each hypothesis on its own', () => {
    const w = world();
    w.ask(['R4']);
    const hypothesis = (key, name) => ({
      cause: { key, claim: `Check ${key}` }, symptoms: ['T4'], prediction: 'Only this changes the sum', probe: { file: 'probe.test.js', name }, control: { file: 'probe.test.js', name: 'numbers add up' },
      falsifier: 'The sum is right', stop: 'One result', purpose: 'cause', paths: ['probe.test.js'], separate: null,
    });
    const [first, second] = [['text-input', 'text is joined'], ['rounding', 'halves are rounded']].map(given => w.board.investigate(w.as('m2'), hypothesis(...given)));
    expect([first.created, second.created, w.row(first.piece).held, w.row(second.piece).held]).toEqual([true, true, null, null]);
    expect(w.board.claim(w.as('m2'), { id: second.piece }).claimed_by).toBe('m2');
    expect(w.row('P4').held).toBe('Q1');
  });

  it('counts what is ready and what waits, with units that have no piece', () => {
    const w = world({ split: false });
    w.ask(['R1'], { dependants: ['R2'] });
    w.board.observeScope(w.runId);
    expect(JSON.parse(readRows(run.db, 'events', { kind: 'recovery_scope' }).at(-1).detail)).toMatchObject({ ready: 3, held: 2 });
  });

  it('records what goes on, what waits and the budget once per change, and nothing while it waits', () => {
    const w = world();
    const records = () => recoveryPage(run.home, { workflowRunId: link.workflowRunId, afterSeq: 0, size: 100 }).data.filter(one => one.kind === 'ready_scope').map(one => one.body);
    const states = () => Object.fromEntries(records().at(-1).items.map(one => [one.id, one.state]));
    expect(states()).toEqual({ T1: 'building', T2: 'later', T3: 'ready', T4: 'ready', T5: 'ready' });
    const first = w.ask(['R1'], { dependants: ['R2'] });
    const partner = w.ask(['R3'], { kind: 'permission' });
    w.board.observeReady(w.runId, { asked: [first, partner] });
    const waiting = records();
    expect(waiting.at(-1)).toMatchObject({ waiting: 'answers', asked: [first, partner], total: 5, budget: { minutesUsed: 0, tokensUsed: 0, unknownTurns: 0 } });
    expect(waiting.at(-1).items.map(one => [one.id, one.state, one.questionIds])).toEqual([['T1', 'held', ['Q1']], ['T2', 'held', ['Q1']], ['T3', 'held', ['Q2']], ['T4', 'ready', []], ['T5', 'ready', []]]);
    w.board.observeReady(w.runId, { asked: [first, partner] });
    w.reconnect().observeReady(w.runId);
    expect(records()).toHaveLength(waiting.length);
    w.decide(partner, 'No');
    expect(records().at(-1)).toMatchObject({ waiting: 'answers', asked: [first] });
    expect(states()).toMatchObject({ T1: 'held', T3: 'ready' });
    w.board.observeReady(w.runId, { asked: [] });
    expect(records().at(-1)).toMatchObject({ waiting: null, asked: [] });
  });

  it('keeps a large round going on a record that fits, and writes it once', () => {
    const w = world();
    const ids = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix}${1000 + index}`);
    large.items = ids('T', 101).map(id => ({ id, text: 'x'.repeat(120), state: 'held', questionIds: ids('Q', 30), ruleIds: ids('R', 30), after: ids('T', 30) }));
    const written = () => readRows(run.db, 'events', { kind: 'ready_scope' });
    const before = written().length;
    w.board.observeReady(w.runId);
    expect(written()).toHaveLength(before + 1);
    const record = checkedRecord(written().at(-1));
    expect([record.total, record.items.length]).toEqual([101, 100]);
    expect(record.items.every(one => one.questionIds.length >= 1)).toBe(true);
    w.reconnect().observeReady(w.runId);
    expect(written()).toHaveLength(before + 1);
  });

  it('says when the owner is asked for more of a limit or about the crew itself', () => {
    const w = world();
    const last = () => checkedRecord(readRows(run.db, 'events', { kind: 'ready_scope' }).at(-1)).waiting;
    for (const [asked, waiting] of [['The limit of 60 minutes of work has been reached. Grant the same again? Answer yes to go on.', 'limit'], ['The members did nothing', 'service']]) {
      w.board.ask(w.runId, { question: asked, recommended: 'yes' });
      w.board.observeReady(w.runId, { asked: [w.board.read(w.runId).questions.at(-1).id] });
      expect(last()).toBe(waiting);
    }
    expect(() => w.board.observeReady(w.runId, { asked: ['Q9'] })).toThrow(/observeReady: Q9/);
  });

  it.each([
    ['waiting', { waiting: 'soon' }], ['waiting', { waiting: null }], ['asked', { asked: ['one'] }], ['total', { total: 0 }], ['items', { items: null }],
    ...['id', 'text', 'state', 'questionIds', 'ruleIds', 'after'].map(field => [`items[0].${field}`, { items: [{ ...{ id: 'T1', text: 'a', state: 'ready', questionIds: [], ruleIds: [], after: [] }, [field]: 7 }] }]),
    ...['minutesUsed', 'minutesLimit', 'tokensUsed', 'tokensLimit', 'unknownTurns'].map(field => [`budget.${field}`, { budget: { minutesUsed: 1, minutesLimit: 2, tokensUsed: 1, tokensLimit: null, unknownTurns: 0, [field]: -1 } }]),
  ])('refuses a record with a wrong %s', (field, given) => {
    const body = { waiting: 'answers', asked: ['Q1'], total: 1, items: [{ id: 'T1', text: 'a', state: 'ready', questionIds: [], ruleIds: [], after: [] }],
      budget: { minutesUsed: 1, minutesLimit: 2, tokensUsed: 1, tokensLimit: null, unknownTurns: 0 } };
    expect(() => detailOf('ready_scope', { link, round: 1, ...body })).not.toThrow();
    expect(() => detailOf('ready_scope', { link, round: 1, ...body, ...given })).toThrow(`ready_scope.${field}`);
  });

  it('keeps questions over the same request, and closes them for another one', () => {
    const w = world();
    const id = w.ask(['R1']);
    w.rebrief();
    expect(w.row('P1').held).toBe(id);
    expect(w.board.read(w.runId).questions.map(one => one.id)).toEqual([id]);
    w.rebrief([...ITEMS, 'Colour']);
    expect(w.board.read(w.runId).questions).toEqual([]);
    expect(w.row('P1').held).toBeNull();
  });

  it('leaves a round that pinned no owner decisions as it was', () => {
    const w = world({ decisions: null });
    w.board.askOwner(w.as('m1'), { question: 'Which size?', recommended: 'Large' });
    expect(w.row('P1')).toMatchObject({ held: null });
    expect(w.row('P1')).not.toHaveProperty('waits_for');
    expect(w.board.read(w.runId)).not.toHaveProperty('heldUnits');
    w.board.observeReady(w.runId, { asked: [] });
    expect(readRows(run.db, 'events', { kind: 'ready_scope' })).toEqual([]);
    expect(w.board.beginFinish(w.as('m1')).piece.id).toBe('P1');
  });
});

describe('a progress record that must fit', () => {
  const ids = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix}${1000 + index}`);
  const recordOf = (count, reasons, text = 'x'.repeat(120), total = count) => ({
    waiting: 'answers', asked: ids('Q', 30), total,
    items: ids('T', count).map(id => ({ id, text, state: 'held', questionIds: ids('Q', reasons), ruleIds: ids('R', reasons), after: ids('T', reasons) })),
  });
  const stored = record => detailOf('ready_scope', {
    link, round: 1, ...record, budget: { minutesUsed: 1, minutesLimit: 2, tokensUsed: 1, tokensLimit: null, unknownTurns: 0 },
  });
  const fits = record => { try { return stored(record).length > 0; } catch (error) { if (/must not exceed/.test(error.message)) return false; throw error; } };

  it.each([
    ['100 full items', recordOf(100, 30), 100],
    ['the first 100 of 101 items', recordOf(100, 30, 'x'.repeat(120), 101), 101],
  ])('cuts the reasons of %s and keeps every item and total', (_name, record, total) => {
    expect(fits(record)).toBe(false);
    const cut = fittedRecord(record, fits);
    expect(() => stored(cut)).not.toThrow();
    expect([cut.total, cut.items.length, cut.asked]).toEqual([total, 100, record.asked]);
    expect(cut.items.every(one => one.questionIds.length >= 1 && one.ruleIds.length >= 1 && one.after.length >= 1)).toBe(true);
  });

  it('leaves a record that fits as it is, and drops items only when one reason each is still too much', () => {
    const small = recordOf(99, 0);
    expect(fittedRecord(small, fits)).toBe(small);
    const escaped = fittedRecord(recordOf(100, 1, '\ud800'.repeat(120)), fits);
    expect(() => stored(escaped)).not.toThrow();
    expect(escaped.total).toBe(100);
    expect(escaped.items.length).toBeLessThan(100);
  });
});
