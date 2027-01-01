import { afterEach, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { insert, update } from '../src/board/rows.js';
import { readUnits } from '../src/board/units.js';
import { BRIEF, dump, planned, scriptedRun } from '../test-support/board.js';

const adaptive = { intent: 'deliver', autoEval: true, barrier: true };
const workflow = { workflowRunId: '11111111-1111-4111-8111-111111111111', stepIndex: 1, attempt: 1 };
const other = { ...workflow, workflowRunId: '22222222-2222-4222-8222-222222222222' };
let run;
afterEach(() => { run?.close(); run = null; });

function setup(members = 1) {
  run = scriptedRun({ members, staffing: 'self', plan: '## Phase 1: Plugins\n- [ ] Build a plugin\n' });
  const { db, home, runId, as } = run;
  let link = workflow;
  let ms = 0;
  const who = as('m1');
  const board = createBoard({ db, home, adaptive, currentLink: () => link, now: () => new Date(ms) });
  function build(key, { reassign = false } = {}) {
    board.claim(who, { id: board.read(runId).pieces.find(piece => piece.kind === 'split').id });
    const { pieces } = board.planAdd(who, { scope: 'phase', reason: 'Build plugin', pieces: [planned(key, ['T1'], [key + '.js'])] });
    const piece = pieces[key];
    if (reassign) {
      board.release(who, { reason: 'Retry' });
      ms += 60000;
      link = workflow;
      board.claim(who, { id: piece });
    }
    ms += 190000;
    board.merged(runId, { piece, changedFiles: [], commit: 'c'.repeat(40), submitted: 'd'.repeat(40), changes: [], summary: 'built' });
    return piece;
  }
  function next(origin = workflow) {
    const { profile, project_config: projectConfig, run_worktree: worktree } = board.read(runId).run;
    board.setRun(runId, { status: 'reported' });
    link = origin;
    board.newRound(runId, { brief: BRIEF, found: { ...readUnits({ brief: BRIEF, worktree }), intent: 'deliver' }, profile, projectConfig });
  }
  return { build, next, status: () => board.status(who).staffing, setLink: value => { link = value; } };
}

it('separates prior workflow timings from current work, counting only the final claim and leaving the board untouched', () => {
  const { build, next, status, setLink } = setup();
  setLink(other);
  build('mail', { reassign: true });
  next({ ...workflow, stepIndex: 3, attempt: 2 });
  build('calendar');
  const before = dump(run.db);
  expect(status()).toEqual({
    ready: [], decisions: [], merged: [{ piece: 'P3', elapsedMs: 190000, activeMs: null }],
    priorMerged: [{ piece: 'P1', title: 'Piece mail', round: 1, elapsedMs: 190000, activeMs: null }],
  });
  expect(dump(run.db)).toEqual(before);
  setLink(other);
  expect(status()).not.toHaveProperty('priorMerged');
  setLink(null);
  expect(status()).not.toHaveProperty('priorMerged');
});

it('counts only the final claimant’s overlapping turns once, excluding pauses and clipping both ends in each round', () => {
  const { build, next, status } = setup(2);
  build('mail', { reassign: true });
  const at = seconds => new Date(seconds * 1000).toISOString();
  function turn(round, member, number, start, end) {
    insert(run.db, 'turns', {
      run_id: run.runId, round, member_id: member, number, started_at: at(start),
      ended_at: end === null ? null : at(end), exit_code: end === null ? null : 0, outcome: end === null ? null : 'ok',
      input_tokens: null, output_tokens: null, cost_usd: null,
    });
  }
  // Final claim at 60s, merge at 250s. Only 60–90 and 240–250 count.
  turn(1, 'm1', 1, 0, 20);
  expect(status().merged[0].activeMs).toBeNull();
  turn(1, 'm1', 2, 50, 80);
  turn(1, 'm1', 3, 75, 90);
  turn(1, 'm2', 1, 90, 240);
  turn(1, 'm1', 4, 240, 280);
  expect(status().merged).toEqual([{ piece: 'P1', elapsedMs: 190000, activeMs: 40000 }]);
  next();
  build('calendar');
  turn(2, 'm1', 1, 430, null);
  expect(status()).toMatchObject({
    merged: [{ piece: 'P3', elapsedMs: 190000, activeMs: 10000 }],
    priorMerged: [{ piece: 'P1', elapsedMs: 190000, activeMs: 40000 }],
  });
});

it('keeps the last twelve eligible merges newest first across rounds, excluding other workflows and unlinked claims', () => {
  const { build, next, status } = setup();
  const ids = [];
  for (let i = 1; i <= 13; i++) {
    ids.push(build('plugin' + i));
    next(i === 13 ? other : workflow);
  }
  build('anotherWorkflow');
  next(null);
  build('standalone');
  next();
  const legacy = build('noOrigin');
  update(run.db, 'events', { kind: 'claim', subject: legacy }, { detail: '' });
  next();
  expect(status().priorMerged?.map(row => row.piece)).toEqual(ids.slice(-12).reverse());
});

it('omits previous investigations, repair rules, repair assignments, issue work and reporter additions', () => {
  const { build, next, status } = setup();
  const at = new Date(0).toISOString();
  const record = (kind, subject, detail, actor = 'm1') =>
    insert(run.db, 'events', { run_id: run.runId, at, kind, subject, actor, detail: JSON.stringify(detail) });
  build('mail');
  const previous = key => { next(); return build(key); };
  const probe = { file: 'probe.test.js', name: 'shows the failure' };
  record('hypothesis', 'H1', { version: 1, link: workflow, round: 2, pieceId: previous('probe'), hypothesis: {
    cause: { key: 'input', claim: 'The probe receives the wrong input' }, symptoms: ['T1.input'],
    prediction: 'The probe receives null', probe, control: { ...probe, name: 'valid input' },
    falsifier: 'The probe receives valid input', stop: 'The contrast is known',
    purpose: 'cause', paths: ['probe.test.js'], separate: null,
  } });
  record('repair_rule', previous('fix'), { workflowRunId: workflow.workflowRunId, premise: {
    key: 'input', rule: 'Require input', cases: ['empty', 'missing', 'valid'].map((name, i) => ({ name, outcome: i === 2 ? 'pass' : 'fail' })),
  } });
  record('repair_link', 'R1', { version: 1, link: workflow, round: 4, type: 'piece', value: previous('linked') }, 'service');
  record('repair_attempt', 'R2', { version: 1, link: workflow, round: 5, n: 1, stage: 'repair', assignee: 'm1',
    replaces: null, pieces: [previous('attempt')] }, 'service');
  record('piece_activity', previous('issue'), { activity: 'implementation', count: 1 });
  update(run.db, 'pieces', { id: previous('reporter') }, { created_by: 'reporter' });
  update(run.db, 'pieces', { id: previous('repair') }, { kind: 'repair' });
  next();
  expect(status().priorMerged).toEqual([{ piece: 'P1', title: 'Piece mail', round: 1, elapsedMs: 190000, activeMs: null }]);
});

it('validates the active workflow before showing any previous timing', () => {
  const { build, next, status, setLink } = setup();
  build('mail');
  next();
  setLink({ ...workflow, workflowRunId: null });
  expect(status).toThrow(/workflowRunId/);
});

it('rejects a current claim after the merge instead of reporting a zero duration', () => {
  const { build, status } = setup();
  build('mail');
  update(run.db, 'events', { kind: 'claim', subject: 'P1' }, { at: new Date(200000).toISOString() });
  expect(status).toThrow(/P1.*elapsed/);
});

it.each([
  ['title', 'pieces', { id: 'P1' }, { title: null }, /pieces row .*title/],
  ['origin JSON', 'events', { kind: 'claim', subject: 'P1' }, { detail: '{' }, /claim detail must be JSON/],
  ['origin attempt', 'events', { kind: 'claim', subject: 'P1' }, { detail: JSON.stringify({ ...workflow, attempt: 0 }) }, /attempt/],
  ['matching actor', 'events', { kind: 'claim', subject: 'P1' }, { actor: 'm2' }, /P1.*matching claim and merge/],
  ['claim order', 'events', { kind: 'claim', subject: 'P1' }, { id: 9999 }, /P1.*matching claim and merge/],
  ['elapsed time', 'events', { kind: 'claim', subject: 'P1' }, { at: new Date(200000).toISOString() }, /P1.*elapsed/],
])('validates persisted %s before reporting prior timings', (_label, table, where, changes, why) => {
  const { build, next, status } = setup();
  build('mail');
  next();
  update(run.db, table, where, changes);
  expect(status).toThrow(why);
});
