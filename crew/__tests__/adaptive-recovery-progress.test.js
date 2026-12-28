import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { readUnits } from '../src/board/units.js';
import { BRIEF, planned, scriptedRun } from '../test-support/board.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const WORKFLOW = '11111111-1111-4111-8111-111111111111';
const OBJECTIVE = '22222222-2222-4222-8222-222222222222';
const ISSUE = { totals: sha('totals'), menu: sha('menu'), notes: sha('notes') };
const CASES = [{ name: 'empty basket', outcome: 'fail' }, { name: 'one item', outcome: 'pass' }, { name: 'free item', outcome: 'pass' }];
const NEW_CASE = { name: 'three items', outcome: 'fail' };
const TOTALS = { key: 'totals.sum', checkIds: ['totals.check'], issueIds: [ISSUE.totals], risk: 'A total may be wrong', cases: CASES, prior: null };
const MENU = { key: 'menu.close', checkIds: ['menu.check'], issueIds: [ISSUE.menu], risk: 'A menu may stay open', cases: [{ name: 'second click', outcome: 'fail' }], prior: null };

let run;
afterEach(() => {
  run?.close();
  run = null;
});

const fix = (key, issueId, file) => ({ ...planned(key, ['B1'], [file]), issueIds: [issueId], activity: 'implementation' });
const regressionsOf = cases => cases.map(({ name }) => ({ case: name, test: `totals ${name}` }));
const diagnosis = (approach, more = {}) => ({
  rule: 'R1', missed: `Not seen before: ${approach}`, approach, why: 'It handles the cases in one place', callers: 'The basket and the invoice',
  regressions: regressionsOf(CASES), ...more,
});

/** Verify found two rules wrong. m1 could not repair the totals and holds them again, for a changed approach. */
function redesign() {
  run = scriptedRun({ members: 3, staffing: 'self', limits: { active: 4, total: 6 } });
  let attempt = 1;
  const board = createBoard({
    db: run.db, home: run.home, adaptive: { intent: 'deliver' }, currentLink: () => ({ workflowRunId: WORKFLOW, stepIndex: 1, attempt }),
  });
  const read = () => board.read(run.runId);
  const events = kind => run.db.prepare('SELECT * FROM events WHERE kind = ? ORDER BY id').all(kind).map(row => ({ subject: row.subject, ...JSON.parse(row.detail) }));
  let commits = 0;
  function build(member, id) {
    if (read().pieces.find(one => one.id === id).claimed_by !== member) board.claim(run.as(member), { id });
    board.beginFinish(run.as(member));
    commits += 1;
    const commit = String(commits).padStart(40, 'c');
    board.merged(run.runId, { piece: id, changedFiles: [`${id}.js`], commit, submitted: commit, changes: [], proof: null, summary: 'built' });
  }
  board.claim(run.as('m1'), { id: 'P0' });
  board.planAdd(run.as('m1'), { scope: 'phase', reason: 'as asked', pieces: [planned('first', ['T1'], ['a']), planned('second', ['T2'], ['b'])] });
  build('m1', 'P1');
  build('m1', 'P2');

  board.setRun(run.runId, { status: 'reported' });
  attempt = 2;
  const line = { version: 1, workflowRunId: WORKFLOW, objectiveId: OBJECTIVE, stepIndex: 2, attempt, rules: [TOTALS, MENU], verified: [] };
  const brief = [BRIEF, `REPAIR_ISSUE ${ISSUE.totals} totals.check`, `REPAIR_ISSUE ${ISSUE.menu} menu.check`, `REPAIR_ISSUE ${ISSUE.notes} notes.check`, `REPAIR_RECOVERY ${JSON.stringify(line)}`, ''].join('\n');
  const { profile, project_config: projectConfig } = read().run;
  board.newRound(run.runId, { brief, found: { ...readUnits({ brief, worktree: path.join(run.folder.root, 'fix') }), intent: 'deliver' }, profile, projectConfig });
  board.addReporter(run.runId, { config: read().members[0].config, worktree: path.join(run.home, 'worktrees', 'reporter') });
  board.claim(run.as('m1'), { id: read().pieces.find(one => one.kind === 'split').id });
  const { pieces } = board.planAdd(run.as('m1'), {
    scope: 'follow_up', reason: 'what was found', pieces: [fix('totals', ISSUE.totals, 'a'), fix('menu', ISSUE.menu, 'c'), fix('notes', ISSUE.notes, 'e')],
  });
  board.unable(run.as('m1'), { reason: 'The sum is rounded elsewhere', evidence: 'totals empty basket still fails' });
  board.claim(run.as('m1'), { id: pieces.totals });
  return {
    board, pieces, events, build,
    status: () => board.status(run.as('m1')).recovery,
    diagnose: (approach, more) => board.diagnose(run.as('m1'), diagnosis(approach, more)),
    finish: () => board.beginFinish(run.as('m1')),
    /** The reporter sees the same rule fail in a case nobody recorded. */
    learn: (cases = [CASES[0], NEW_CASE, CASES[1]], file = 'd') => board.pieceAdd(run.as('reporter'), {
      ...fix(`found ${file}`, ISSUE.totals, file), merge_after: [], repairs: ['P1'], premise: { key: TOTALS.key, rule: 'Totals are the sum of the items', cases },
    }),
    ledger: () => ['repair_attempt', 'repair_outcome', 'repair_diagnosis'].map(kind => events(kind).filter(one => one.subject === 'R1')),
  };
}

describe('an attempt after a failed one', () => {
  it('is refused until its diagnosis has a regression for a case that was found since', () => {
    const { diagnose, learn, status, finish, ledger } = redesign();
    diagnose('Round once');
    expect(status().diagnosisNeeded).toBe(false);
    learn();
    expect(status()).toMatchObject({ diagnosisNeeded: true, diagnosis: { approach: 'Round once' } });
    const before = ledger();
    expect(finish).toThrow(/R1.*three items.*crew diagnose/s);
    expect(ledger()).toEqual(before);
    expect(status()).toMatchObject({ stage: 'redesign', state: 'active', attempt: 2 });
  });

  it('goes on under the same approach once the new case has its regression', () => {
    const { diagnose, learn, status, finish, events, pieces } = redesign();
    diagnose('Round once');
    learn();
    const more = { regressions: regressionsOf([...CASES, NEW_CASE]) };
    expect(diagnose('Round once', more)).toMatchObject({ rule: 'R1', replayed: false });
    expect(diagnose('Round once', more)).toMatchObject({ replayed: true });
    expect(status()).toMatchObject({ diagnosisNeeded: false, attempt: 2 });
    expect(finish().piece.id).toBe(pieces.totals);
    expect(events('repair_attempt').filter(one => one.subject === 'R1')).toHaveLength(2);
  });

  it('goes on for every further case that is found during it', () => {
    const { diagnose, learn, status } = redesign();
    diagnose('Round once');
    learn();
    diagnose('Round once', { regressions: regressionsOf([...CASES, NEW_CASE]) });
    const later = { name: 'removed item', outcome: 'fail' };
    learn([CASES[0], later, CASES[1]], 'f');
    expect(status().diagnosisNeeded).toBe(true);
    diagnose('Round once', { regressions: regressionsOf([...CASES, NEW_CASE, later]) });
    expect(status()).toMatchObject({ diagnosisNeeded: false, attempt: 2 });
  });

  it('may answer the new case with another approach, but not with one that failed', () => {
    const { board, pieces, diagnose, learn } = redesign();
    diagnose('Round once');
    learn();
    const more = { regressions: regressionsOf([...CASES, NEW_CASE]) };
    diagnose('Sum whole cents', more);
    expect(() => diagnose(' round ONCE', more)).toThrow(/approach must change/);
    board.unable(run.as('m1'), { reason: 'Cents are lost earlier', evidence: 'totals three items still fails' });
    const { memberId } = board.reserveSpecialist(run.runId);
    expect(board.read(run.runId).pieces.find(one => one.id === pieces.totals).claimed_by).toBe(memberId);
    expect(() => board.diagnose(run.as(memberId), diagnosis('Sum whole cents', more))).toThrow(/approach must change/);
    expect(board.diagnose(run.as(memberId), diagnosis('Keep the items unrounded', more))).toMatchObject({ stage: 'specialist' });
  });

  it('cannot leave the new case out of the longer diagnosis', () => {
    const { diagnose, learn } = redesign();
    diagnose('Round once');
    learn();
    expect(() => diagnose('Round once', { why: 'Said in other words' })).toThrow(/regression/);
  });

  it('gets nothing from a repeated failure or from other work that passed', () => {
    const { diagnose, learn, status, finish, build, pieces, ledger } = redesign();
    const before = ledger();
    build('m2', pieces.notes);
    expect(status()).toMatchObject({ stage: 'redesign', attempt: 2, diagnosisNeeded: true });
    expect(finish).toThrow(/crew diagnose/);
    expect(ledger()).toEqual(before);

    diagnose('Round once');
    learn(CASES);
    expect(status().diagnosisNeeded).toBe(false);
    expect(() => diagnose('Round once', { why: 'Said in other words' })).toThrow(/approach must change/);
  });
});
