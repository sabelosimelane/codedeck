import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { openDatabase } from '../src/board/db.js';
import { readUnits } from '../src/board/units.js';
import { LIMIT_REACHED } from '../src/service-questions.js';
import { turnsToGive } from '../src/staffing.js';
import { BRIEF, dump, planned, scriptedRun } from '../test-support/board.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const WORKFLOW = '11111111-1111-4111-8111-111111111111';
const OBJECTIVE = '22222222-2222-4222-8222-222222222222';
const ISSUE = { totals: sha('totals'), menu: sha('menu'), docs: sha('docs') };
const CASES = [{ name: 'empty basket', outcome: 'fail' }, { name: 'one item', outcome: 'pass' }];

let run;
const others = [];
afterEach(() => {
  for (const db of others.splice(0)) db.close();
  run?.close();
  run = null;
});

const rule = (key, issue, more = {}) => ({ key, checkIds: [`${key}.check`], issueIds: [issue], risk: `${key} may be wrong`, cases: CASES, prior: null, ...more });
const TOTALS = rule('totals.sum', ISSUE.totals);
const MENU = rule('menu.close', ISSUE.menu, { cases: [{ name: 'second click', outcome: 'fail' }, { name: 'first click', outcome: 'pass' }] });

/** What a workflow's brief declares after Verify's `attempt`. */
function briefOf(attempt, rules, { verified = [], issues = rules.flatMap(one => one.issueIds.map((id, n) => [id, one.checkIds[n] ?? 'extra.check'])) } = {}) {
  const line = { version: 1, workflowRunId: WORKFLOW, objectiveId: OBJECTIVE, stepIndex: 2, attempt, rules, verified };
  return [BRIEF, ...issues.map(([id, check]) => `REPAIR_ISSUE ${id} ${check}`), `REPAIR_RECOVERY ${JSON.stringify(line)}`, ''].join('\n');
}
const linkOf = attempt => ({ workflowRunId: WORKFLOW, stepIndex: 1, attempt });

function setup({ members = 3, limits = {}, now } = {}) {
  run = scriptedRun({ members, staffing: 'self', limits: { active: 4, total: 6, ...limits }, now });
  let link = linkOf(1);
  const open = db => createBoard({ db, home: run.home, now, adaptive: { intent: 'deliver' }, currentLink: () => link });
  let board = open(run.db);
  let commits = 0;
  const stage = {
    get board() { return board; },
    /** The same database through a connection of its own. */
    second() {
      const db = openDatabase(path.join(run.home, 'crew.db'));
      others.push(db);
      return open(db);
    },
    /** As a crew that is started again: it knows no workflow until the next brief. */
    reopen() { board = stage.second(); link = null; return board; },
    state: () => board.read(run.runId),
    piece: id => stage.state().pieces.find(one => one.id === id),
    chain: id => stage.state().pieces.find(one => one.recovery?.id === id)?.recovery,
    events: kind => run.db.prepare('SELECT * FROM events WHERE kind = ? ORDER BY id').all(kind).map(row => ({ subject: row.subject, actor: row.actor, ...JSON.parse(row.detail) })),
    outcomes: id => stage.events('repair_outcome').filter(one => one.subject === id).map(one => one.result),
    merge(id) {
      commits += 1;
      const commit = String(commits).padStart(40, 'c');
      board.merged(run.runId, { piece: id, changedFiles: [`${id}.js`], commit, submitted: commit, changes: [], proof: null, summary: 'built' });
    },
    build(member, id) {
      if (stage.piece(id).claimed_by !== member) board.claim(run.as(member), { id });
      board.beginFinish(run.as(member));
      stage.merge(id);
    },
    /** The next round, with what Verify found at `attempt`. */
    next(attempt, rules, options) {
      board.setRun(run.runId, { status: 'reported' });
      link = linkOf(attempt);
      const brief = briefOf(attempt, rules, options);
      const { profile, project_config: projectConfig } = stage.state().run;
      board.newRound(run.runId, { brief, found: stage.found(brief), profile, projectConfig });
      return brief;
    },
    found: brief => ({ ...readUnits({ brief, worktree: path.join(run.folder.root, 'fix') }), intent: 'deliver' }),
    rebrief: brief => board.rebrief(run.runId, { brief, found: stage.found(brief) }),
    plan(member, pieces) {
      const split = stage.state().pieces.find(one => one.kind === 'split');
      board.claim(run.as(member), { id: split.id });
      return board.planAdd(run.as(member), { scope: 'follow_up', reason: 'what was found', pieces });
    },
  };
  return stage;
}

const fix = (key, issueIds, paths, more = {}) => ({ ...planned(key, ['B1'], paths), issueIds, activity: 'implementation', ...more });
const diagnosis = (id, approach, more = {}) => ({
  rule: id, missed: 'The empty case was never tried', approach, why: 'It handles both cases in one place', callers: 'The basket and the invoice',
  regressions: CASES.map(({ name }) => ({ case: name, test: `totals ${name}` })), ...more,
});

/** Round 1: m1 built both units. Round 2: Verify found the totals wrong. */
function first(options) {
  const stage = setup(options);
  stage.plan1 = () => {
    const { board } = stage;
    board.claim(run.as('m1'), { id: 'P0' });
    board.planAdd(run.as('m1'), { scope: 'phase', reason: 'as asked', pieces: [planned('first', ['T1'], ['a']), planned('second', ['T2'], ['b'])] });
    stage.build('m1', 'P1');
    stage.build('m1', 'P2');
  };
  stage.plan1();
  return stage;
}
/** A, B after A, and C on its own, in the round after Verify's first attempt. */
function blockedPlan(options) {
  const stage = first(options);
  stage.next(2, [TOTALS, MENU]);
  const reply = stage.plan('m1', [
    fix('a', [ISSUE.totals], ['a']), fix('b', [ISSUE.menu], ['b'], { depends_on: ['a'] }), fix('c', [ISSUE.menu], ['c']),
  ]);
  return { ...stage, ids: reply.pieces, reply, stage };
}
/** Fails the original repair and the changed approach, so that the specialist is due for A. */
function specialistDue(options) {
  const made = blockedPlan(options);
  const { stage, ids } = made;
  const { board } = stage;
  board.unable(run.as('m1'), { reason: 'The sum is rounded elsewhere', evidence: 'totals empty basket still fails' });
  board.claim(run.as('m1'), { id: ids.a });
  board.diagnose(run.as('m1'), diagnosis('R1', 'Round only once, at the end'));
  board.unable(run.as('m1'), { reason: 'The end is reached twice', evidence: 'totals empty basket still fails' });
  return made;
}
function heldRule(options) {
  const made = specialistDue(options);
  const { stage } = made;
  const { memberId } = stage.board.reserveSpecialist(run.runId);
  stage.board.unable(run.as(memberId), { reason: 'No safe way was found', evidence: 'the reproduction fails' });
  return { ...made, specialist: memberId, question: stage.state().holds[0] };
}
const answerOf = (hold, more = {}) => ({ questionId: hold.question, generation: hold.generation, operationId: randomUUID(), answer: 'Use whole cents everywhere', via: 'host', ...more });

describe('what a brief adds to the ledger', () => {
  it('opens one chain per rule, with the member that merged the work as original owner', () => {
    const stage = first();
    stage.next(2, [TOTALS, MENU]);
    expect(stage.events('repair_chain')).toMatchObject([
      { subject: 'R1', key: 'totals.sum', risk: 'totals.sum may be wrong', episode: 1, reopens: null, source: 'verify', originalOwner: 'm1', used: 0 },
      { subject: 'R2', key: 'menu.close' },
    ]);
    expect(stage.events('repair_example').filter(one => one.subject === 'R1').map(one => one.name)).toEqual(['empty basket', 'one item']);
  });

  it('leaves the owner unknown when several members merged work and none is linked', () => {
    const stage = setup();
    stage.board.claim(run.as('m1'), { id: 'P0' });
    stage.board.planAdd(run.as('m1'), { scope: 'phase', reason: 'as asked', pieces: [planned('first', ['T1'], ['a']), planned('second', ['T2'], ['b'])] });
    stage.build('m1', 'P1');
    stage.build('m2', 'P2');
    stage.next(2, [TOTALS]);
    expect(stage.events('repair_chain')[0].originalOwner).toBeNull();
  });

  it('changes nothing when the same Verify attempt is briefed again, also after the repair merged', () => {
    const stage = first();
    const brief = stage.next(2, [TOTALS]);
    const { pieces } = stage.plan('m1', [fix('a', [ISSUE.totals], ['a'])]);
    const ledger = () => run.db.prepare("SELECT kind, subject, detail FROM events WHERE kind LIKE 'repair_%' ORDER BY id").all();
    const before = ledger();
    stage.rebrief(brief);
    expect(ledger()).toEqual(before);
    stage.build('m1', pieces.a);
    const merged = ledger();
    stage.rebrief(brief);
    expect(ledger()).toEqual(merged);
    expect(stage.chain('R1')).toMatchObject({ state: 'awaiting', stage: 'repair' });
  });

  it('counts several names and cases of one rule in one attempt once', () => {
    const stage = first();
    stage.next(2, [TOTALS]);
    stage.build('m1', stage.plan('m1', [fix('a', [ISSUE.totals], ['a'])]).pieces.a);
    const alias = rule('invoice.sum', ISSUE.docs, { cases: [...CASES, { name: 'two items', outcome: 'pass' }] });
    stage.next(3, [TOTALS, { ...alias, checkIds: TOTALS.checkIds }], { issues: [[ISSUE.totals, 'totals.sum.check'], [ISSUE.docs, 'invoice.sum.check']] });
    expect(stage.events('repair_chain')).toHaveLength(1);
    expect(stage.outcomes('R1')).toEqual(['merged', 'failed']);
    const { pieces } = stage.plan('m1', [fix('again', [ISSUE.totals, ISSUE.docs], ['a'])]);
    expect(stage.piece(pieces.again).recovery).toMatchObject({ id: 'R1', stage: 'redesign', aliases: ['invoice.sum'] });
    expect(stage.piece(pieces.again).recovery.cases.map(one => one.name)).toEqual(['empty basket', 'one item', 'two items']);
  });

  it('counts one failed retest once when two connections bring it, and an attempt given up once', () => {
    const stage = first();
    stage.next(2, [TOTALS]);
    const { pieces } = stage.plan('m1', [fix('a', [ISSUE.totals], ['a']), fix('more', [ISSUE.totals], ['c'])]);
    stage.build('m1', pieces.a);
    expect(stage.outcomes('R1')).toEqual([]);
    stage.build('m1', pieces.more);
    const brief = briefOf(3, [TOTALS]);
    const boards = [stage.board, stage.second()];
    for (const board of boards) board.rebrief(run.runId, { brief, found: stage.found(brief) });
    expect(stage.outcomes('R1')).toEqual(['merged', 'failed']);
    const { id } = stage.board.pieceAdd(run.as('m1'), { ...fix('again', [ISSUE.totals], ['a']), merge_after: [] });
    stage.board.claim(run.as('m1'), { id });
    boards[0].unable(run.as('m1'), { reason: 'No way in', evidence: 'still fails' });
    expect(() => boards[1].unable(run.as('m1'), { reason: 'No way in', evidence: 'still fails' })).toThrow(/hold no piece/);
    expect(stage.outcomes('R1')).toEqual(['merged', 'failed', 'unable']);
  });

  it('closes a verified rule, and opens another episode when it fails after that', () => {
    const stage = first();
    stage.next(2, [TOTALS]);
    stage.build('m1', stage.plan('m1', [fix('a', [ISSUE.totals], ['a'])]).pieces.a);
    stage.next(3, [MENU], { verified: ['totals.sum'] });
    expect(stage.outcomes('R1')).toEqual(['merged', 'verified']);
    stage.build('m1', stage.plan('m1', [fix('m', [ISSUE.menu], ['b'])]).pieces.m);
    stage.next(4, [TOTALS], { verified: ['menu.close'] });
    expect(stage.events('repair_chain').at(-1)).toMatchObject({ subject: 'R3', key: 'totals.sum', episode: 2, reopens: 'R1', originalOwner: 'm1', used: 0 });
  });

  it('takes over the used attempts of an earlier run, and holds at once when all are used', () => {
    const failed = ['repair', 'redesign', 'specialist'].map(stage => ({ stage, approach: `the ${stage} way` }));
    const stage = first();
    stage.next(2, [{ ...TOTALS, prior: { episode: 1, used: 1, failed: failed.slice(0, 1) } }, { ...MENU, prior: { episode: 1, used: 3, failed } }]);
    const { pieces, claimed } = stage.plan('m1', [fix('a', [ISSUE.totals], ['a']), fix('m', [ISSUE.menu], ['b'])]);
    expect(claimed.id).toBe(pieces.a);
    expect(stage.piece(pieces.a).recovery).toMatchObject({ stage: 'redesign', attempts: [{ n: 2, stage: 'redesign', assignee: 'm1' }] });
    expect(stage.piece(pieces.m).held).toBe('R2');
    expect(stage.state().holds).toMatchObject([{ rule: 'R2', reason: 'specialist_failed', generation: 1 }]);
  });

  it.each([
    ['two records', brief => `${brief}\nREPAIR_RECOVERY {}`],
    ['no JSON', brief => brief.replace(/REPAIR_RECOVERY .*/, 'REPAIR_RECOVERY {')],
    ['another workflow run', brief => brief.replace(`"workflowRunId":"${WORKFLOW}"`, `"workflowRunId":"${OBJECTIVE}"`)],
    ['a missing field', brief => brief.replace('"verified":[]', '"checked":[]')],
  ])('refuses the round whole for %s', (_what, broken) => {
    const stage = first();
    stage.board.setRun(run.runId, { status: 'reported' });
    const { profile, project_config: projectConfig } = stage.state().run;
    const brief = broken(briefOf(2, [TOTALS]));
    const before = dump(run.db);
    expect(() => stage.board.newRound(run.runId, { brief, found: stage.found(brief), profile, projectConfig, link: linkOf(2) })).toThrow(/REPAIR_RECOVERY/);
    expect(dump(run.db)).toEqual(before);
  });

  it('reads no ledger in a round that is not adaptive', () => {
    run = scriptedRun();
    run.board.setRun(run.runId, { status: 'reported' });
    const { profile, project_config: projectConfig } = run.board.read(run.runId).run;
    const brief = briefOf(2, [TOTALS]);
    run.board.newRound(run.runId, { brief, found: readUnits({ brief, worktree: path.join(run.folder.root, 'fix') }), profile, projectConfig, link: linkOf(2) });
    expect(run.db.prepare("SELECT count(*) FROM events WHERE kind = 'repair_chain'").pluck().get()).toBe(0);
    expect(() => run.board.reserveSpecialist(run.runId)).toThrow(/Adaptive/);
    expect(run.board.read(run.runId).pieces[0]).not.toHaveProperty('held');
  });
});

describe('the stages of one rule', () => {
  it('gives the first repair to the original owner alone', () => {
    const { stage, ids, reply } = blockedPlan();
    expect(reply.claimed).toMatchObject({ id: ids.a, claimed_by: 'm1' });
    expect(stage.events('repair_attempt')).toMatchObject([{ subject: 'R1', n: 1, stage: 'repair', assignee: 'm1', replaces: null, pieces: [ids.a] }]);
    expect(stage.piece(ids.c).takers).toEqual(['m1']);
    expect(() => stage.board.claim(run.as('m2'), { id: ids.c })).toThrow(/R2/);
  });

  it('refuses a piece whose issues belong to two rules', () => {
    const stage = first();
    stage.next(2, [TOTALS, MENU]);
    expect(() => stage.plan('m1', [fix('both', [ISSUE.totals, ISSUE.menu], ['a'])])).toThrow(/one repair rule/);
  });

  it('refuses to give an attempt back without saying why it cannot be done', () => {
    const { stage } = blockedPlan();
    expect(() => stage.board.release(run.as('m1'), { reason: 'later' })).toThrow(/crew unable/);
    expect(() => stage.board.retire(run.as('m1'), { id: 'm1', reason: 'done' })).toThrow(/crew unable/);
  });

  it('asks the same owner for a changed diagnosis before the second attempt can be finished', () => {
    const { stage, ids } = blockedPlan();
    expect(stage.board.unable(run.as('m1'), { reason: 'Rounded elsewhere', evidence: 'still fails' })).toMatchObject({ rule: 'R1', piece: ids.a, stage: 'redesign' });
    expect(() => stage.board.claim(run.as('m2'), { id: ids.a })).toThrow(/R1/);
    stage.board.claim(run.as('m1'), { id: ids.a });
    expect(stage.board.status(run.as('m1')).recovery).toMatchObject({ rule: 'R1', stage: 'redesign', attempt: 2, diagnosisNeeded: true });
    expect(() => stage.board.beginFinish(run.as('m1'))).toThrow(/crew diagnose/);
    expect(() => stage.board.diagnose(run.as('m1'), diagnosis('R1', 'Round once', { regressions: [{ case: 'one item', test: 'totals one item' }] }))).toThrow(/regression/);
    const given = diagnosis('R1', 'Round once');
    expect(stage.board.diagnose(run.as('m1'), given)).toMatchObject({ rule: 'R1', replayed: false });
    expect(stage.board.diagnose(run.as('m1'), given)).toMatchObject({ replayed: true });
    expect(stage.events('repair_diagnosis')).toHaveLength(1);
    expect(stage.board.status(run.as('m1')).recovery).toMatchObject({ diagnosisNeeded: false, diagnosis: { approach: 'Round once' } });
    expect(stage.board.beginFinish(run.as('m1')).piece.id).toBe(ids.a);
  });

  it('refuses a diagnosis before anything failed, of another rule, or by somebody else', () => {
    const { stage } = blockedPlan();
    expect(() => stage.board.diagnose(run.as('m1'), diagnosis('R1', 'Round once'))).toThrow(/no failed attempt/);
    expect(() => stage.board.diagnose(run.as('m1'), diagnosis('R2', 'Round once'))).toThrow(/not R2/);
    expect(() => stage.board.diagnose(run.as('m2'), diagnosis('R1', 'Round once'))).toThrow(/hold no piece/);
  });

  it('takes a piece back after all its turns as an attempt that failed, once', () => {
    const { stage, ids } = blockedPlan();
    stage.board.releaseByService(run.runId, ids.a, 'it was not finished after 8 turns');
    expect(stage.piece(ids.a)).toMatchObject({ status: 'open', turns_used: 0, releases: 0 });
    expect(stage.events('repair_outcome')).toMatchObject([{ n: 1, result: 'unable', evidence: `turns:${ids.a}:1` }]);
  });

  it.each(['failed', 'retired'])('uses no attempt for a member that failed, and hands the stage to one replacement (%s)', status => {
    const { stage, ids } = blockedPlan();
    stage.board.endMember(run.runId, 'm1', status);
    expect(stage.outcomes('R1')).toEqual([]);
    stage.board.claim(run.as('m2'), { id: ids.a });
    expect(stage.events('repair_attempt').at(-1)).toMatchObject({ n: 1, stage: 'repair', assignee: 'm2', replaces: 'm1' });
    expect(stage.events('repair_chain')[0].originalOwner).toBe('m1');
  });
});

describe('a repair found inside the round', () => {
  const premise = { key: 'totals.sum', rule: 'Totals are the sum of the items', cases: [CASES[0], { name: 'three items', outcome: 'fail' }, CASES[1]] };
  const repair = (more = {}) => ({ ...planned('internal', ['B1'], ['a']), merge_after: [], issueIds: [ISSUE.totals], activity: 'implementation', repairs: ['P1'], premise, ...more });

  function reporting() {
    const stage = first();
    stage.board.addReporter(run.runId, { config: stage.state().members[0].config, worktree: path.join(run.home, 'worktrees', 'reporter') });
    stage.next(2, [TOTALS]);
    return { stage, a: stage.plan('m1', [fix('a', [ISSUE.totals], ['a'])]).pieces.a };
  }

  it('joins the attempt that is still open', () => {
    const { stage } = reporting();
    const added = stage.board.pieceAdd(run.as('reporter'), repair());
    expect(stage.piece(added.id).recovery.id).toBe('R1');
    expect(stage.events('repair_chain')).toHaveLength(1);
    expect(stage.outcomes('R1')).toEqual([]);
  });

  it('ends the merged attempt, and Verify finding the same failure later uses no other', () => {
    const { stage, a } = reporting();
    stage.build('m1', a);
    const { id } = stage.board.pieceAdd(run.as('reporter'), repair());
    expect(stage.events('repair_outcome').map(one => [one.result, one.evidence])).toEqual([['merged', `merged:${a}`], ['failed', `crew:2:${id}`]]);
    expect(stage.piece(id).recovery).toMatchObject({ stage: 'redesign', state: 'ready', used: 1 });
  });

  it('takes a reviewed premise as the diagnosis', () => {
    const { stage, a } = reporting();
    stage.build('m1', a);
    const review = { assumption: 'Items were never empty', change: 'Sum from zero', callers: 'Basket and invoice' };
    const { id } = stage.board.pieceAdd(run.as('reporter'), repair({ premise: { ...premise, review } }));
    expect(stage.events('repair_diagnosis')).toMatchObject([{ subject: 'R1', actor: 'reporter', approach: 'Sum from zero', missed: 'Items were never empty' }]);
    stage.board.claim(run.as('m1'), { id });
    expect(stage.board.status(run.as('m1')).recovery.diagnosisNeeded).toBe(false);
  });

  it('refuses a premise of another rule than its issues', () => {
    const { stage } = blockedPlan();
    stage.board.addReporter(run.runId, { config: stage.state().members[0].config, worktree: path.join(run.home, 'worktrees', 'reporter') });
    expect(() => stage.board.pieceAdd(run.as('reporter'), repair({ issueIds: [ISSUE.menu] }))).toThrow(/R2.*R1/s);
  });

  it('puts a failed final check in the chain once its holder names the rule', () => {
    const { stage, a } = reporting();
    stage.build('m1', a);
    const id = stage.board.addRepair(run.runId, 'The check fails', { passed: false, command: 'npm test', ended: 'exit 1', output: '' });
    stage.board.claim(run.as('m2'), { id });
    const reply = stage.board.premise(run.as('m2'), { premise });
    expect(reply).toMatchObject({ released: id });
    expect(stage.piece(id)).toMatchObject({ status: 'open', claimed_by: null, releases: 0, takers: ['m1'], recovery: { stage: 'redesign' } });
    expect(stage.board.claim(run.as('m1'), { id }).claimed_by).toBe('m1');
  });
});

describe('a rule that may be known already', () => {
  const partly = rule('cart.sum', ISSUE.menu, { cases: [CASES[0], { name: 'negative item', outcome: 'fail' }] });
  function uncertain() {
    const stage = first();
    stage.next(2, [TOTALS, partly]);
    const { pieces, claimed } = stage.plan('m1', [fix('doubt', [ISSUE.menu], ['b']), fix('a', [ISSUE.totals], ['a'])]);
    return { stage, pieces, claimed };
  }

  it('is not repaired twice: its piece waits until a member settles it', () => {
    const { stage, pieces, claimed } = uncertain();
    expect(claimed.id).toBe(pieces.a);
    expect(stage.piece(pieces.doubt).reserved).toBe('R2');
    expect(() => stage.board.claim(run.as('m2'), { id: pieces.doubt })).toThrow(/crew reconcile/);
    expect(() => stage.board.reconcile(run.as('m2'), { rule: 'R2', sameAs: 'R9', reason: 'It looks alike' })).toThrow(/R1/);
  });

  it('becomes part of the known rule, with its cases and pieces', () => {
    const { stage, pieces } = uncertain();
    expect(stage.board.reconcile(run.as('m2'), { rule: 'R2', sameAs: 'R1', reason: 'One function sums both' })).toMatchObject({ rule: 'R1' });
    expect(stage.piece(pieces.doubt).recovery).toMatchObject({ id: 'R1', attempts: [{ n: 1 }] });
    expect(stage.piece(pieces.doubt).recovery.cases.map(one => one.name)).toContain('negative item');
    expect(stage.piece(pieces.doubt).reserved).toBeNull();
    expect(() => stage.board.reconcile(run.as('m2'), { rule: 'R2', sameAs: null, reason: 'Changed my mind' })).toThrow(/nothing to reconcile/);
  });

  it('becomes a rule of its own', () => {
    const { stage, pieces } = uncertain();
    expect(stage.board.reconcile(run.as('m2'), { rule: 'R2', sameAs: null, reason: 'Another function' })).toMatchObject({ rule: 'R2', stage: 'repair' });
    expect(stage.piece(pieces.doubt)).toMatchObject({ reserved: null, recovery: { id: 'R2' } });
  });
});

describe('the one fresh specialist', () => {
  it('is another member with a new conversation, given the history', () => {
    const { stage, ids } = specialistDue();
    expect(stage.piece(ids.a)).toMatchObject({ reserved: 'R1', status: 'open' });
    for (const id of ['m1', 'm2']) expect(() => stage.board.claim(run.as(id), { id: ids.a })).toThrow(/specialist/);
    stage.board.setConversation(run.runId, 'm2', 'an-earlier-conversation');
    const reply = stage.board.reserveSpecialist(run.runId);
    expect(reply).toMatchObject({ action: 'reserved', ruleId: 'R1', pieceId: ids.a, memberId: 'm2', start: 'wake', retired: null });
    expect(stage.piece(ids.a)).toMatchObject({ status: 'claimed', claimed_by: 'm2' });
    expect(stage.state().members.find(one => one.id === 'm2').conversation_id).toBeNull();
    expect(stage.events('repair_attempt').at(-1)).toMatchObject({ n: 3, stage: 'specialist', assignee: 'm2' });
    const [message] = stage.board.messagesFor(run.runId, 'm2');
    expect(message.body).toContain('Round only once, at the end');
    expect(message.body).toContain('empty basket (fail)');
    expect(stage.board.reserveSpecialist(run.runId)).toBeNull();
  });

  it('goes to one member when two connections ask at once', () => {
    const { stage, ids } = specialistDue();
    const replies = [stage.board, stage.second()].map(board => board.reserveSpecialist(run.runId));
    expect(replies.filter(Boolean)).toHaveLength(1);
    expect(stage.events('repair_attempt').filter(one => one.stage === 'specialist')).toHaveLength(1);
    expect(stage.piece(ids.a).claimed_by).toBe(replies[0].memberId);
  });

  it('is recruited when nobody else is there, and a failed start uses no attempt', () => {
    const { stage, ids } = specialistDue({ members: 1 });
    const reply = stage.board.reserveSpecialist(run.runId);
    expect(reply).toMatchObject({ action: 'reserved', start: 'recruit', memberId: 'm2' });
    expect(stage.board.resumeStarts(run.runId)).toEqual(['m2']);
    stage.board.startFailed(run.runId, 'm2', 'the worktree could not be made');
    expect(stage.outcomes('R1')).toEqual(['unable', 'unable']);
    expect(stage.piece(ids.a)).toMatchObject({ reserved: 'R1', status: 'open' });
    expect(stage.board.reserveSpecialist(run.runId)).toMatchObject({ action: 'reserved', memberId: 'm3' });
    expect(stage.events('repair_attempt').filter(one => one.stage === 'specialist').map(one => [one.n, one.replaces])).toEqual([[3, null], [3, 'm2']]);
  });

  it('waits for one more place without using the attempt, and takes it once granted', () => {
    const { stage, ids } = specialistDue({ members: 1, limits: { active: 1, total: 1 } });
    for (let i = 0; i < 2; i += 1) expect(stage.board.reserveSpecialist(run.runId)).toMatchObject({ action: 'capacity', shortfall: 'total' });
    expect(stage.events('repair_pending')).toHaveLength(1);
    const id = stage.board.ask(run.runId, { question: `${LIMIT_REACHED} 1 members in a round has been reached. Grant one more place?`, recommended: 'yes' });
    stage.board.answer(run.runId, { ids: [id], text: 'yes', note: 'One more place' });
    expect(stage.outcomes('R1')).toEqual(['unable', 'unable']);
    expect(stage.board.reserveSpecialist(run.runId)).toMatchObject({ action: 'reserved', pieceId: ids.a, memberId: 'm2' });
  });

  it('reports no active time if a specialist could not start and no replacement was granted', () => {
    let at = Date.parse('2026-01-05T10:00:00.000Z');
    const { stage } = specialistDue({ members: 1, limits: { active: 1, total: 2 }, now: () => new Date(at) });
    const { board } = stage;
    const { memberId } = board.reserveSpecialist(run.runId);
    board.startFailed(run.runId, memberId, 'the worktree could not be made');
    at += 5 * 60_000;
    expect(board.reserveSpecialist(run.runId)).toMatchObject({ action: 'capacity', shortfall: 'total' });
    const id = board.ask(run.runId, { question: `${LIMIT_REACHED} 2 members in a round has been reached. Grant one more place?`, recommended: 'yes' });
    board.answer(run.runId, { ids: [id], text: 'no', note: 'No more places' });
    expect(board.reserveSpecialist(run.runId)).toMatchObject({ action: 'hold' });
    expect(stage.state().questions.at(-1).question).toContain(`Attempt 3 (specialist, ${memberId}, 0s active, 5m 0s elapsed)`);
  });

  it('turns a refused place into a question about the rule', () => {
    const { stage } = specialistDue({ members: 1, limits: { active: 1, total: 1 } });
    stage.board.reserveSpecialist(run.runId);
    const id = stage.board.ask(run.runId, { question: `${LIMIT_REACHED} 1 members in a round has been reached. Grant one more place?`, recommended: 'yes' });
    stage.board.answer(run.runId, { ids: [id], text: 'no', note: 'No more places' });
    expect(stage.board.reserveSpecialist(run.runId)).toMatchObject({ action: 'hold' });
    expect(stage.state().holds).toMatchObject([{ rule: 'R1', reason: 'no_specialist', generation: 1 }]);
  });

  it('waits while the minutes of the round are used up', () => {
    let at = Date.parse('2026-01-05T10:00:00.000Z');
    const { stage } = specialistDue({ now: () => new Date(at), limits: { minutes: 10, turnMinutes: 5 } });
    const turn = stage.board.startTurn(run.runId, 'm3');
    at += 20 * 60_000;
    stage.board.endTurn(run.runId, 'm3', turn, { outcome: 'ok', exitCode: 0, conversationId: null, totals: { tokens: false, cost: false }, tokens: null, costUsd: null });
    expect(stage.board.reserveSpecialist(run.runId)).toMatchObject({ action: 'capacity', shortfall: 'minutes' });
    expect(stage.events('repair_attempt').filter(one => one.stage === 'specialist')).toEqual([]);
  });

  it('cannot be recruited or woken by a member', () => {
    const { stage, ids } = blockedPlan();
    const given = { basis: { kind: 'judgement', evidence: 'alike' }, work: [], startupMs: 1, briefingMs: 1, integrationMs: 1, verificationMs: 1, exclusive: [], output: 'c', stop: 'done' };
    expect(() => stage.board.recruit(run.as('m1'), { config: 'builder', reason: 'help', piece: ids.c, handoff: 'Build it', estimate: { ...given, work: [{ piece: ids.a, ms: 1 }] } })).toThrow(/the crew decides/);
  });
});

describe('a held rule', () => {
  it('clips turns to the attempt, counts overlapping intervals once and includes the still open turn', () => {
    const origin = Date.parse('2026-01-05T10:00:00.000Z');
    const at = seconds => new Date(origin + seconds * 1000);
    let seconds = 0;
    const { stage } = specialistDue({ now: () => at(seconds) });
    const { board } = stage;
    const { memberId } = board.reserveSpecialist(run.runId);
    // Persisted turns can overlap if the host clock moved back. One can still be open at crew unable.
    const turns = [[-50, -40], [-10, 15], [10, 25], [50, 80], [45, null]];
    turns.forEach(([from, to], i) => {
      run.db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        run.runId, 2, memberId, i + 1, at(from).toISOString(), to === null ? null : at(to).toISOString(),
        to === null ? null : 0, to === null ? null : 'ok', null, null, null);
    });
    seconds = 60;
    board.unable(run.as(memberId), { reason: 'No safe way was found', evidence: 'the reproduction fails' });
    // 0–25 and 45–60.
    expect(stage.state().questions[0].question).toContain(`Attempt 3 (specialist, ${memberId}, 40s active, 1m 0s elapsed)`);
  });

  it('counts only the assigned specialist turns and shows the wall time across a long pause', () => {
    let at = Date.parse('2026-01-05T10:00:00.000Z');
    const { stage, ids } = specialistDue({ now: () => new Date(at) });
    const { board } = stage;
    const { memberId } = board.reserveSpecialist(run.runId);
    const work = (member, ms) => {
      const turn = board.startTurn(run.runId, member);
      at += ms;
      board.endTurn(run.runId, member, turn, { outcome: 'ok', exitCode: 0, conversationId: null, totals: { tokens: false, cost: false }, tokens: null, costUsd: null });
    };
    work(memberId, 120_000);
    work('m1', 3 * 60_000);
    work(memberId, 252_000);
    board.diagnose(run.as(memberId), diagnosis('R1', 'Use whole cents throughout', { missed: 'Adding fractional prices loses cents' }));
    stage.build(memberId, ids.a);
    work(memberId, 20 * 60_000);
    at += 154 * 60_000;
    stage.next(3, [TOTALS]);
    expect(stage.state().questions[0].question).toContain(`Attempt 3 (specialist, ${memberId}, 6m 12s active, 183m 12s elapsed)`);
  });

  it('stops the rule and what depends on it, asks once, and leaves the rest free', () => {
    const { stage, ids, question } = heldRule();
    expect(question).toMatchObject({ rule: 'R1', reason: 'specialist_failed', generation: 1, pieces: [ids.a], dependants: [ids.b], free: [ids.c] });
    expect([ids.a, ids.b, ids.c].map(id => stage.piece(id).held)).toEqual(['R1', 'R1', null]);
    const questions = stage.state().questions;
    expect(questions).toMatchObject([{
      id: question.question,
      asked_by: 'service',
      generation: 1,
      options: [
        'Try again with my instructions (describe what to change)',
        'Narrow the requirement and try again (describe what to relax)',
        'Revert to the previous behaviour',
      ],
      recommended: 'Pick an option or explain what to change (your reply allows one more repair attempt).',
    }]);
    expect(questions[0].question).toBe([
      'Repair blocked: R1 — totals.sum',
      'Three automatic attempts (initial fix, redesign, and a fresh specialist) all failed.',
      'Risk: totals.sum may be wrong',
      'Still failing: empty basket',
      `Blocked downstream: ${ids.b}`,
      '- Attempt 1 (repair, m1, 0s active, 0s elapsed): no specific approach recorded: unable',
      '- Attempt 2 (redesign, m1, 0s active, 0s elapsed): Round only once, at the end: unable',
      '- Attempt 3 (specialist, m2, 0s active, 0s elapsed): no specific approach recorded: unable',
    ].join('\n'));
    expect(stage.events('repair_hold')[0]).toMatchObject({ attempts: 3, remaining: ['empty basket'] });
    for (const id of ['m1', 'm2', 'm3']) expect(() => stage.board.claim(run.as(id), { id: ids.a })).toThrow(/blocked until the owner/);
    expect(stage.board.reserveSpecialist(run.runId)).toBeNull();
    stage.build('m1', ids.c);
    expect(stage.piece(ids.c).status).toBe('merged');
    expect(stage.board.status(run.as('m1')).blocked).toMatchObject([{ rule: 'R1' }]);
  });

  it('gives no turn for held work, and one to the owner of what is free', () => {
    const { stage, ids } = heldRule();
    const wanted = () => turnsToGive({
      members: stage.state().members, pieces: stage.state().pieces, sharedPaths: [], unread: new Set(), asking: new Set(), uncovered: 0, running: new Set(), resting: new Set(),
    });
    expect(wanted()).toEqual(['m1']);
    stage.build('m1', ids.c);
    expect(wanted()).toEqual([]);
  });

  it('refuses to finish, drop or depend around it', () => {
    const { stage, ids, specialist } = heldRule();
    expect(() => stage.board.beginFinish(run.as(specialist))).toThrow(/hold no piece/);
    expect(() => stage.board.pieceDrop(run.as('m1'), { id: ids.b })).toThrow(/cannot be dropped/);
    expect(() => stage.board.pieceAmend(run.as('m1'), { id: ids.b, depends_on: [] })).toThrow(/must go on waiting/);
  });

  it('applies the answer once, for one attempt, whichever connection brings it', () => {
    const { stage, ids, question } = heldRule();
    const given = answerOf(question);
    const [one, two] = [stage.board, stage.second()];
    expect(one.recoveryAnswer(run.runId, { ...given, generation: 2 })).toMatchObject({ state: 'conflict' });
    expect(one.recoveryAnswer(run.runId, { ...given, questionId: 'Q99' })).toMatchObject({ state: 'conflict' });
    expect(one.recoveryAnswer(run.runId, given)).toEqual({ state: 'applied', reason: null });
    expect(two.recoveryAnswer(run.runId, given)).toEqual({ state: 'replayed', reason: null });
    expect(two.recoveryAnswer(run.runId, { ...given, answer: 'Something else' })).toMatchObject({ state: 'conflict' });
    expect(two.recoveryAnswer(run.runId, answerOf(question, { answer: 'Something else' }))).toMatchObject({ state: 'conflict' });
    expect(stage.events('repair_answer')).toHaveLength(1);
    expect(stage.state().questions).toEqual([]);
    expect(stage.piece(ids.a)).toMatchObject({ held: null, recovery: { stage: 'owner', state: 'ready' } });
    // Its dependant still waits for the piece itself.
    expect(() => one.claim(run.as('m1'), { id: ids.b })).toThrow(/must be merged/);
  });

  it('asks again under the next generation when the attempt the owner allowed fails', () => {
    const { stage, ids, question } = heldRule();
    stage.board.recoveryAnswer(run.runId, answerOf(question));
    const [taker] = stage.piece(ids.a).takers ?? ['m1'];
    stage.board.claim(run.as(taker), { id: ids.a });
    expect(stage.board.status(run.as(taker)).recovery).toMatchObject({ stage: 'owner', ownerAnswer: 'Use whole cents everywhere', attempt: 4 });
    stage.board.unable(run.as(taker), { reason: 'Whole cents do not fit', evidence: 'still fails' });
    expect(stage.state().holds).toMatchObject([{ rule: 'R1', reason: 'owner_attempt_failed', generation: 2 }]);
    expect(stage.board.recoveryAnswer(run.runId, answerOf(question))).toMatchObject({ state: 'conflict' });
  });

  it('is answered by its own command only', () => {
    const { stage, question } = heldRule();
    expect(() => stage.board.answer(run.runId, { ids: [question.question], text: 'yes', note: 'yes' })).toThrow(/recoveryAnswer/);
  });

  it('keeps its question through a new brief and a restart', () => {
    const { stage, ids, question } = heldRule();
    stage.rebrief(briefOf(2, [TOTALS, MENU]));
    expect(stage.state().questions.map(one => one.id)).toEqual([question.question]);
    stage.reopen();
    expect(stage.piece(ids.a).held).toBe('R1');
    expect(stage.state().holds).toMatchObject([{ question: question.question, generation: 1 }]);
    expect(stage.outcomes('R1')).toEqual(['unable', 'unable', 'unable']);
  });

  it('stays linked to its workflow when it is answered after a restart', () => {
    const { stage, question } = heldRule();
    stage.reopen();
    expect(stage.board.recoveryAnswer(run.runId, answerOf(question))).toMatchObject({ state: 'applied' });
    stage.board.observeScope(run.runId);
    for (const kind of ['repair_answer', 'recovery_scope']) expect(stage.events(kind).at(-1).link).toEqual(linkOf(2));
  });

  it('asks again in a new round under the same generation, and the old question is over', () => {
    const { stage, question } = heldRule();
    stage.next(3, [TOTALS, MENU]);
    const [again] = stage.state().holds;
    expect(again).toMatchObject({ rule: 'R1', generation: 1 });
    expect(again.question).not.toBe(question.question);
    expect(stage.board.recoveryAnswer(run.runId, answerOf(question))).toMatchObject({ state: 'conflict' });
    const reply = stage.plan('m1', [fix('a', [ISSUE.totals], ['a']), fix('m', [ISSUE.menu], ['b'], { depends_on: ['a'] })]);
    expect(reply.claimed).toBeNull();
    expect(stage.board.recoveryAnswer(run.runId, answerOf(again))).toMatchObject({ state: 'applied' });
  });

  it('writes nothing of a hold when a later write fails', () => {
    const { stage } = specialistDue();
    const { memberId } = stage.board.reserveSpecialist(run.runId);
    run.db.exec("CREATE TRIGGER fail_hold BEFORE INSERT ON events WHEN NEW.kind = 'repair_hold' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    const before = dump(run.db);
    expect(() => stage.board.unable(run.as(memberId), { reason: 'No safe way', evidence: 'fails' })).toThrow(/injected/);
    expect(dump(run.db)).toEqual(before);
  });
});

describe('what can go on', () => {
  it('is recorded only when it changed', () => {
    const { stage, ids } = heldRule();
    expect(stage.board.observeScope(run.runId)).toBe(true);
    expect(stage.board.observeScope(run.runId)).toBe(false);
    expect(stage.events('recovery_scope')).toMatchObject([{ subject: 'board', ready: 0, held: 2, holds: [{ ruleId: 'R1', pieces: [ids.a], dependants: [ids.b], free: [ids.c] }] }]);
    stage.build('m1', ids.c);
    expect(stage.board.observeScope(run.runId)).toBe(true);
    expect(stage.events('recovery_scope').at(-1).holds[0].free).toEqual([]);
  });
});
