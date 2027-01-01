import { afterEach, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { evaluateAdaptiveOpportunities } from '../src/crew.js';
import { readUnits } from '../src/board/units.js';
import { BRIEF, dump, planned, scriptedRun } from '../test-support/board.js';
import { estimate } from '../test-support/staffing.js';

const adaptive = { intent: 'deliver', autoEval: true, barrier: true };
let run;
afterEach(() => { run?.close(); run = null; });

function setup(limits = {}, policy = adaptive) {
  run = scriptedRun({ members: 1, staffing: 'self', limits });
  const board = createBoard({ db: run.db, home: run.home, adaptive: policy });
  const who = run.as('m1');
  const { runId } = run;
  board.claim(who, { id: 'P0' });
  const plan = (staffing, second = {}, extra = {}) => board.planAdd(who, {
    scope: 'phase', reason: 'two components', staffing, ...extra,
    pieces: [planned('export', ['T1'], ['export.js']), { ...planned('filter', ['T2'], ['filter.js']), ...second }],
  });
  const evaluate = () => {
    const { pieces, members } = board.read(runId);
    return evaluateAdaptiveOpportunities({ board, runId, pieces, members });
  };
  const events = kind => run.db.prepare('SELECT actor, subject, detail FROM events WHERE kind = ?').all(kind);
  return { board, who, runId, plan, evaluate, events };
}

const proposal = { piece: 'filter', config: 'builder', reason: 'distinct files', handoff: 'Build the filter.' };
const priced = { ...proposal, estimate: estimate({ P1: 8, P2: 6 }) };
const abstention = { ...proposal, abstain: true };

it('requires complete, distinct staffing entries before opening independent work, atomically', () => {
  const { plan } = setup();
  const before = dump(run.db);
  for (const [value, error] of [
    [[], /missing.*filter/], [[priced, priced], /duplicate/], [[{ ...priced, piece: 'ghost' }], /unknown/],
    [[{ ...priced, piece: 'export' }], /claimed/], [[{ ...priced, config: 'ghost' }], /config/],
    [[{ ...priced, reason: null }], /reason/], [[{ ...priced, handoff: '' }], /handoff/],
    [[{ ...priced, abstain: true }], /estimate/], [[proposal], /estimate/], [null, /staffing/],
  ]) {
    expect(() => plan(value)).toThrow(error);
    expect(dump(run.db)).toEqual(before);
  }
  expect(plan([priced]).claimed).toMatchObject({ id: 'P1' });
});

it('supersedes previous staffing estimates when a resumed round changes agents', () => {
  const { board, runId, who, plan, evaluate, events } = setup();
  plan([priced]);
  const { run: { profile, run_worktree: worktree } } = board.read(runId);
  const next = { ...profile, reporter: 'new', members: [{ ...profile.members[0], name: 'new', model: 'sonnet' }] };
  const found = { ...readUnits({ brief: BRIEF, worktree }), intent: 'deliver' };
  board.rebrief(runId, { brief: BRIEF, found, profile: next });
  expect(evaluate()).toEqual([]);
  expect(events('staffing_estimate')).toHaveLength(1);
  board.submitEstimate(who, { ...priced, config: 'new', piece: 'P2' });
  board.rebrief(runId, { brief: BRIEF, found, profile: next });
  expect(evaluate()).toMatchObject([{ action: 'recruit', pieceId: 'P2' }]);
});

it('starts a peer from the plan, records the service decision, and preserves merge order', () => {
  const { plan, evaluate, events, board, runId } = setup();
  plan([priced], { merge_after: ['export'] });
  expect(evaluate()).toMatchObject([{ action: 'recruit', pieceId: 'P2', memberId: 'm2' }]);
  expect(board.read(runId).members.find(m => m.id === 'm2')).toMatchObject({ recruited_by: 'service' });
  expect(board.read(runId).pieces.find(p => p.id === 'P2')).toMatchObject({ merge_after: ['P1'] });
  expect(evaluate()).toEqual([]);
  expect(events('staffing_decision')).toMatchObject([{ actor: 'service', subject: 'D1' }]);
  expect(JSON.parse(events('staffing_decision')[0].detail)).toMatchObject({ code: 'gain', gainMs: 300000 });
});

it('keeps an unsupported estimate once, then revises it in the same turn when evidence arrives', () => {
  const { board, who, plan, evaluate, events, runId } = setup();
  plan([abstention]);
  expect(evaluate()).toMatchObject([{ action: 'keep', code: 'no_basis' }]);
  evaluate();
  expect(events('staffing_decision')).toHaveLength(1);
  expect(board.submitEstimate(who, { ...priced, piece: 'P2' })).toMatchObject({ revision: 2 });
  expect(evaluate()).toMatchObject([{ action: 'recruit', pieceId: 'P2' }]);
  expect(board.read(runId).members).toHaveLength(2);
  expect(events('staffing_decision')).toHaveLength(2);
});

it('reconsiders a chain of folder locks before opening a multi-unit phase and keeps the retry atomic', () => {
  const { board, who, evaluate } = setup();
  const before = dump(run.db);
  const first = planned('export', ['T1'], ['src/', 'tests/']);
  const later = planned('filter', ['T2'], ['tests/'], ['export']);
  const submit = (pieces, staffing = []) => board.planAdd(who, { scope: 'phase', reason: 'deliver both', pieces, staffing });
  for (const pieces of [[first, later], [{ ...first, covers: ['T1', 'T2'] }]]) {
    expect(() => submit(pieces)).toThrow(/specific files.*merge_after.*serialReason/i);
    expect(dump(run.db)).toEqual(before);
  }
  submit([{ ...first, paths: ['src/export.js', 'tests/export.js'] },
    { ...later, paths: ['tests/filter.js'], depends_on: [], merge_after: ['export'] }], [priced]);
  expect(evaluate()).toMatchObject([{ action: 'recruit', pieceId: 'P2', memberId: 'm2' }]);
});

it('validates the serial explanation and never uses it to bypass staffing for ready work', () => {
  const { plan } = setup();
  const before = dump(run.db);
  for (const serialReason of [null, false, ' ', 'x'.repeat(501), 'x\0y']) {
    expect(() => plan([], { depends_on: ['export'] }, { serialReason })).toThrow(/serialReason/);
  }
  expect(() => plan([], {}, { serialReason: 'wait' })).toThrow(/missing.*filter/);
  expect(() => plan([priced], {}, { serialReason: 'wait' })).toThrow(/serialReason/);
  expect(dump(run.db)).toEqual(before);
});

it('records a real prerequisite without requiring a speculative estimate', () => {
  const { plan, evaluate, events } = setup();
  const serialReason = 'Filter needs the field names generated by export.';
  plan([], { depends_on: ['export'] }, { serialReason });
  expect(events('serial_plan')).toEqual([{ actor: 'm1', subject: 'P0', detail: serialReason }]);
  expect(evaluate()).toEqual([]);
});

it('applies the same path normalization to plan eligibility, status and admission', () => {
  const { plan, board, who, evaluate } = setup();
  plan([], { paths: ['EXPORT.js'] }, { serialReason: 'Both change the same file.' });
  expect(board.status(who).staffing.ready).toEqual([]);
  board.submitEstimate(who, { ...priced, piece: 'P2' });
  expect(evaluate()).toMatchObject([{ action: 'keep', code: 'path_conflict' }]);
});

it('reports newly ready work and accepts a revised estimate after its dependency merges', () => {
  const { board, who, runId, evaluate } = setup();
  board.planAdd(who, {
    scope: 'phase', reason: 'one prerequisite for two components', serialReason: 'Both need the generated schema.',
    pieces: [planned('schema', ['T1'], ['schema.js']), planned('export', ['T2'], ['export.js'], ['schema']),
      planned('filter', ['T2'], ['filter.js'], ['schema'])],
  });
  expect(board.status(who).staffing.ready).toEqual([]);
  board.merged(runId, { piece: 'P1', changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'schema', done: ['T1'] });
  board.claim(who, { id: 'P2' });
  expect(board.status(who).staffing.ready).toEqual(['P3']);
  board.submitEstimate(who, { ...priced, piece: 'P3' });
  expect(evaluate()).toMatchObject([{ action: 'keep', code: 'stale_estimate' }]);
  board.submitEstimate(who, { ...proposal, piece: 'P3', estimate: estimate({ P2: 8, P3: 6 }) });
  expect(evaluate()).toMatchObject([{ action: 'recruit', pieceId: 'P3' }]);
});

it('does not ask a one-slot profile to supply estimates', () => {
  const { plan, evaluate } = setup({ active: 1 });
  plan([]);
  expect(evaluate()).toEqual([]);
});

it('reconsiders an unprofitable start once an idle peer is available', () => {
  const { plan, board, runId, evaluate, events } = setup();
  plan([{ ...proposal, estimate: estimate({ P1: 8, P2: 6 }, { startup: 10 }) }]);
  expect(evaluate()).toMatchObject([{ code: 'no_gain' }]);
  evaluate();
  expect(events('staffing_decision')).toHaveLength(1);
  board.addMember(runId, { config: board.read(runId).run.profile.members[0], worktree: run.home + '/second' });
  expect(evaluate()).toMatchObject([{ action: 'wake', memberId: 'm2', code: 'idle_peer' }]);
  expect(events('staffing_decision')).toHaveLength(2);
});

it('exposes the last decision and measured claim-to-merge times for a revised estimate', () => {
  const { plan, board, runId, evaluate, who } = setup();
  plan([abstention]);
  evaluate();
  expect(board.status(who).staffing).toEqual({
    ready: ['P2'], decisions: [{ decision: 'D1', piece: 'P2', action: 'keep', code: 'no_basis' }], merged: [],
  });
  board.merged(runId, { piece: 'P1', changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'built' });
  run.db.prepare("UPDATE events SET at = ? WHERE kind = 'claim' AND subject = 'P1'").run('2026-01-01T00:00:00.000Z');
  run.db.prepare("UPDATE events SET at = ? WHERE kind = 'merged_by' AND subject = 'P1'").run('2026-01-01T00:03:10.000Z');
  expect(board.status(who).staffing.merged).toEqual([{ piece: 'P1', elapsedMs: 190000, activeMs: null }]);
});

it('does not reassign a recovery-controlled piece or one waiting for its owner', () => {
  const { plan, board, runId } = setup();
  plan([priced]);
  const { pieces, members } = board.read(runId);
  for (const state of [{ recovery: { id: 'R1' } }, { held: 'Q1' }, { reserved: true }, { investigation: 'H1' }]) {
    const marked = pieces.map(piece => piece.id === 'P2' ? { ...piece, ...state } : piece);
    expect(evaluateAdaptiveOpportunities({ board, runId, members, pieces: marked })).toEqual([]);
  }
});

it('preserves v1 plan and claim rules and rejects automatic estimate writes', () => {
  const { plan, board, who } = setup({}, { intent: 'deliver' });
  expect(() => plan([priced])).toThrow(/adaptive-v2/);
  expect(() => plan([], {}, { serialReason: 'v2 only' })).toThrow(/adaptive-v2/);
  plan([]);
  expect(() => board.submitEstimate(who, { ...priced, piece: 'P2' })).toThrow(/adaptive-v2/);
});

it('validates stored estimate records before acting and names the bad field without printing its contents', () => {
  const { plan, evaluate, events } = setup();
  plan([priced]);
  const data = JSON.parse(events('staffing_estimate')[0].detail);
  const write = run.db.prepare("UPDATE events SET detail = ? WHERE kind = 'staffing_estimate'");
  for (const [field, value] of Object.entries({
    version: 0, round: 2, revision: -1, config: 'unknown', reason: null, handoff: '', abstain: 4,
    estimate: { ...data.estimate, work: null }, extra: null,
  })) {
    write.run(JSON.stringify({ ...data, [field]: value }));
    expect(evaluate).toThrow(new RegExp('events row [0-9]+.*' + field));
  }
  write.run('{unreadable');
  expect(evaluate).toThrow(/events row .*staffing_estimate detail must be JSON/);
  write.run(JSON.stringify(data));
  run.db.prepare("UPDATE events SET actor = 'service' WHERE kind = 'staffing_estimate'").run();
  expect(evaluate).toThrow(/events row .*actor/);
  expect(events('staffing_decision')).toEqual([]);
});

it('stores valid escaped handoffs up to the command limit', () => {
  const { plan, board, runId } = setup();
  const handoff = '\u0001'.repeat(1999) + 'a';
  plan([{ ...priced, handoff }]);
  expect(board.latestEstimate(runId, 'P2').handoff).toBe(handoff);
});

it('never lets a solo claimant park itself waiting for a later merge', () => {
  const { plan, board, who } = setup();
  plan([abstention], { merge_after: ['export'] });
  board.release(who, { reason: 'free to claim again' });
  expect(() => board.claim(who, { id: 'P2' })).toThrow(/merges after P1/);
});

it('keeps merge-only work serial when a second turn is unavailable', () => {
  const { plan, evaluate } = setup({ turnsPerPiece: 1 });
  plan([priced], { merge_after: ['export'] });
  expect(evaluate()).toMatchObject([{ action: 'keep', code: 'turn_limit' }]);
});

it('reserves a peer only for a safe early build and refuses its premature finish', () => {
  const { board, who, evaluate } = setup({ active: 2 });
  const values = estimate({ P1: 8, P2: 6, P3: 6 });
  board.planAdd(who, {
    scope: 'phase', reason: 'three components',
    pieces: [
      planned('export', ['T1'], ['export.js']),
      { ...planned('filter', ['T2'], ['filter.js']), merge_after: ['export'] },
      { ...planned('sort', ['T2'], ['sort.js']), merge_after: ['export'] },
    ],
    staffing: ['filter', 'sort'].map(piece => ({ ...proposal, piece, estimate: values })),
  });
  expect(evaluate()).toMatchObject([
    { action: 'recruit', pieceId: 'P2' },
    { action: 'keep', pieceId: 'P3', code: 'active_limit' },
  ]);
  expect(() => board.beginFinish(run.as('m2'))).toThrow(/P1/);
});

it('projects ordinary serial claims in dependency order when a later piece merges first', () => {
  const { board, who, evaluate } = setup();
  const values = estimate({ P1: 8, P2: 6, P3: 3 });
  board.planAdd(who, {
    scope: 'phase', reason: 'three components',
    pieces: [
      planned('export', ['T1'], ['export.js']),
      { ...planned('filter', ['T2'], ['filter.js']), merge_after: ['sort'] },
      planned('sort', ['T2'], ['sort.js'], ['export']),
    ],
    staffing: [{ ...proposal, estimate: values }],
  });
  expect(evaluate()).toMatchObject([{ action: 'recruit', pieceId: 'P2', gainMs: 300000 }]);
});
