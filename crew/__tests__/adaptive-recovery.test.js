import { describe, expect, it } from 'vitest';
import {
  advance, authorise, diagnosisProblem, foldChains, holdScope, matchRule, pickSpecialist,
} from '../src/recovery.js';

const fail = name => ({ name, outcome: 'fail' });
const pass = name => ({ name, outcome: 'pass' });
const chain = patch => ({
  id: 'R1', key: 'current revision', episode: 1, reopens: null, risk: 'wrong recipient', source: 'verify',
  originalOwner: 'm1', used: 0, priorFailed: [], aliases: [], checkIds: [], issueIds: [],
  cases: [fail('late read'), fail('lATE write'), pass('unchanged control')], pieces: ['P1'],
  attempts: [], stage: 'repair', state: 'ready', diagnoses: [], hold: null,
  evidenceIds: [], outcomeEvidenceIds: [], reconciledTo: null, ...patch,
});
const outcome = (evidence, result = 'failed') => ({ evidence, result });
const attempt = (n, stage, assignee, result, evidence = null, replaces = null) => ({
  n, stage, assignee, result, evidence, replaces,
});
const config = name => ({ name, provider: 'fake', model: name, effort: null, count: 1 });
const member = (id, patch) => ({
  id, status: 'idle', resting: false, pieceId: null, config: config('one'), ...patch,
});
const record = (seq, kind, fields, subject = 'R1') => ({
  seq, kind, subject, actor: kind === 'repair_answer' ? 'owner' : 'service',
  body: { version: 1, link: { workflowRunId: 'aa111111-1111-4111-8111-111111111111', stepIndex: 1, attempt: 1 }, round: 1, ...fields },
});
const initial = (seq = 1, subject = 'R1', patch) => record(seq, 'repair_chain', {
  key: 'current revision', risk: 'wrong recipient', episode: 1, reopens: null,
  source: 'verify', originalOwner: 'm1', used: 0, priorFailed: [], ...patch,
}, subject);
const choice = patch => ({
  chain: chain({ stage: 'specialist', used: 2 }),
  members: [member('m1')], workers: ['m1'], limits: { active: 1, total: 1 },
  started: 1, granted: { total: 0 }, configs: [config('two')], ...patch,
});

describe('adaptive recovery decisions', () => {
  it('keeps aliases and case identity across renamed work, moved files and new checks', () => {
    const chains = [chain({ aliases: ['write only current'], checkIds: ['old check'] })];
    const match = given => matchRule({ given, chains });
    expect(match({ key: ' WRITE only  CURRENT ', cases: [], checkIds: [] })).toEqual({ match: 'same', ruleId: 'R1' });
    expect(match({
      key: 'new title', cases: [pass('new control'), fail('latewrite'), fail('ＬＡＴＥ read')],
      checkIds: ['new check'], paths: ['moved.js'], agent: 'm9',
    })).toEqual({ match: 'same', ruleId: 'R1' });
    expect(match({ key: 'other', cases: [fail('late read')], checkIds: [] })).toEqual({ match: 'uncertain', ruleId: 'R1', candidates: ['R1'] });
    const several = [chain({ id: 'R1' }), chain({ id: 'R2', key: 'another rule' })];
    expect(matchRule({ given: { key: 'other', cases: [fail('late read')], checkIds: [] }, chains: several }))
      .toEqual({ match: 'uncertain', ruleId: null, candidates: ['R1', 'R2'] });
    expect(match({ key: 'other', cases: [fail('unrelated')], checkIds: [] })).toEqual({ match: 'new', ruleId: null });
  });

  it('advances each failed callback once and holds after the specialist', () => {
    const first = attempt(1, 'repair', 'm1', 'failed', 'verify:first');
    const second = attempt(2, 'redesign', 'm1', 'failed', 'verify:second');
    const specialist = attempt(3, 'specialist', 'm2', 'merged', 'merge:specialist');
    expect(advance(chain({ used: 1, state: 'active', attempts: [attempt(1, 'repair', 'm1', null)] }),
      outcome('verify:first'))).toMatchObject({ changed: true, stage: 'redesign', state: 'ready' });
    const working = chain({ used: 3, stage: 'specialist', state: 'awaiting', attempts: [first, second, specialist] });
    expect(advance(working, outcome('verify:first'))).toMatchObject({ changed: false, stage: 'specialist' });
    expect(advance(working, outcome('verify:third'))).toEqual({
      changed: true, stage: 'specialist', state: 'held', hold: { generation: 1, reason: 'specialist_failed' },
    });
    expect(advance(working, outcome('verify:green', 'verified'))).toMatchObject({ changed: true, state: 'resolved' });
  });

  it('does not reopen a held rule from unrelated success, and authorises only one owner attempt per answer', () => {
    const hold = { generation: 1, reason: 'specialist_failed', questionId: 'Q1', answered: false };
    const held = chain({ used: 3, stage: 'specialist', state: 'held', hold });
    const members = [member('m1'), member('m2')];
    expect(advance(held, outcome('verify:other', 'verified'))).toMatchObject({ changed: false, state: 'held' });
    expect(authorise({ chain: held, members, memberId: 'm2' }).ok).toBe(false);
    const answered = chain({ ...held, stage: 'owner', state: 'ready', hold: { ...hold, answered: true } });
    expect(authorise({ chain: answered, members, memberId: 'm2' }).ok).toBe(true);
    const active = chain({ ...answered, state: 'active', attempts: [attempt(4, 'owner', 'm2', null)] });
    expect(authorise({ chain: active, members, memberId: 'm2' }).ok).toBe(false);
    expect(advance(active, outcome('verify:fourth'))).toMatchObject({
      stage: 'owner', state: 'held', hold: { generation: 2, reason: 'owner_attempt_failed' },
    });
  });

  it('holds specialist capacity before spending the attempt and admits only a fresh member after a grant', () => {
    const input = choice();
    expect(pickSpecialist(input)).toMatchObject({ action: 'capacity', shortfall: 'total' });
    expect(input.chain).toMatchObject({ used: 2, stage: 'specialist', state: 'ready' });
    expect(pickSpecialist({ ...input, granted: { ...input.granted, total: 1 } })).toMatchObject({
      action: 'recruit', config: { name: 'two' }, retire: 'm1', shortfall: null,
    });
    expect(pickSpecialist(choice({ configs: [] }))).toMatchObject({ action: 'none' });
    expect(pickSpecialist(choice({
      members: [member('m1'), member('reporter'), member('m2')], workers: ['m1', 'm2'], configs: [],
    }))).toMatchObject({ action: 'none' });
  });

  it('preserves an unavailable original owner, allows a single replacement and leaves an unknown owner null', () => {
    const members = [member('m1', { status: 'retired' }), member('m2'), member('m3')];
    expect(authorise({ chain: chain(), members, memberId: 'm2' })).toEqual({ ok: true, reason: null, replaces: 'm1' });
    const replaced = chain({
      used: 1, stage: 'redesign', attempts: [attempt(1, 'repair', 'm2', 'failed', 'verify:first', 'm1')],
    });
    expect(authorise({ chain: replaced, members, memberId: 'm3' }).ok).toBe(false);
    expect(authorise({ chain: replaced, members, memberId: 'm2' }).ok).toBe(true);
    const unknown = chain({ originalOwner: null });
    expect(authorise({ chain: unknown, members, memberId: 'm2' })).toEqual({ ok: true, reason: null, replaces: null });
    expect(unknown.originalOwner).toBeNull();
  });

  it('hands an open attempt on whenever its holder is gone, however often, without another attempt', () => {
    const held = replaces => chain({ used: 1, state: 'active', attempts: [attempt(1, 'repair', 'm2', null, null, replaces)] });
    const members = [member('m1', { status: 'failed' }), member('m2', { status: 'failed' }), member('m3')];
    expect(authorise({ chain: held('m1'), members, memberId: 'm3' })).toEqual({ ok: true, reason: null, replaces: 'm2' });
    expect(authorise({ chain: held('m1'), members: [members[0], member('m2'), members[2]], memberId: 'm3' }).ok).toBe(false);
    const next = chain({ used: 1, stage: 'redesign', attempts: [attempt(1, 'repair', 'm2', 'failed', 'verify:1', 'm1')] });
    expect(authorise({ chain: next, members, memberId: 'm3' })).toEqual({ ok: true, reason: null, replaces: 'm2' });
    const take = (seq, assignee, replaces) => record(seq, 'repair_attempt', { n: 1, stage: 'repair', assignee, replaces, pieces: ['P1'] });
    const folded = foldChains([initial(), take(2, 'm1', null), take(3, 'm2', 'm1'), take(4, 'm3', 'm2')]).get('R1');
    expect(folded).toMatchObject({ used: 1, attempts: [{ n: 1, assignee: 'm3', replaces: 'm2' }] });
  });

  it('chooses another specialist when the start of the first one failed', () => {
    const started = chain({ used: 3, stage: 'specialist', state: 'active', attempts: [attempt(3, 'specialist', 'm2', null)] });
    const input = choice({ chain: started, members: [member('m1'), member('m2', { status: 'failed' }), member('m3')], workers: ['m1', 'm2'], limits: { active: 3, total: 3 } });
    expect(pickSpecialist(input)).toMatchObject({ action: 'wake', memberId: 'm3' });
    expect(pickSpecialist({ ...input, members: [member('m1'), member('m2'), member('m3')] })).toMatchObject({ action: 'none' });
  });

  it('keeps a case as failing once it failed', () => {
    const example = (seq, result) => record(seq, 'repair_example', { name: 'one item', outcome: result, evidence: `verify:${seq}` });
    expect(foldChains([initial(), example(2, 'pass'), example(3, 'fail'), example(4, 'pass')]).get('R1').cases).toEqual([fail('one item')]);
  });

  it('requires a changed diagnosis and a regression for every recorded case including the control', () => {
    const retry = chain({ priorFailed: [{ stage: 'repair', approach: 'guard at read' }] });
    const diagnosis = {
      digest: 'diagnosis-1', missed: 'write after read', approach: 'guard at write', why: 'checks current revision',
      callers: ['save'], regressions: retry.cases.map(({ name }) => ({ case: name, test: `test ${name}` })),
    };
    expect(diagnosisProblem({ chain: retry, diagnosis })).toBeNull();
    expect(diagnosisProblem({ chain: retry, diagnosis: { ...diagnosis, approach: ' GUARD at  Read ' } })).toBeTypeOf('string');
    expect(diagnosisProblem({ chain: retry, diagnosis: { ...diagnosis, regressions: diagnosis.regressions.slice(0, 2) } }))
      .toBeTypeOf('string');
  });

  it('holds a dependency diamond through both edge types and keeps independent work free', () => {
    const piece = (id, depends_on, merge_after, status = 'open') => ({ id, depends_on, merge_after, status });
    const pieces = [
      piece('D', ['B'], ['C']), piece('C', [], ['A']), piece('B', ['A'], []), piece('A', [], []),
      piece('E', [], []), piece('F', ['A'], [], 'merged'), piece('G', [], [], 'dropped'),
    ];
    const scope = holdScope({ pieces, heldIds: ['A'] });
    expect(scope.held).toEqual(['A']);
    expect(new Set(scope.dependants)).toEqual(new Set(['B', 'C', 'D']));
    expect(scope.free).toEqual(['E']);
  });

  it('folds grants without charging, retains journal identity and opens episode two only after closure', () => {
    const start = record(2, 'repair_attempt', { n: 1, stage: 'repair', assignee: 'm1', replaces: null, pieces: ['P1'] });
    const result = record(3, 'repair_outcome', { n: 1, result: 'verified', evidence: 'verify:green', reason: null });
    const second = initial(4, 'R2', { episode: 2, reopens: 'R1' });
    expect(() => foldChains([initial(), start, second])).toThrow(/verified|resolved/);
    const ledger = foldChains([initial(), start, result, second]);
    expect(ledger.get('R1')).toMatchObject({ originalOwner: 'm1', state: 'resolved', risk: 'wrong recipient' });
    expect(ledger.get('R2')).toMatchObject({ episode: 2, reopens: 'R1', used: 0, stage: 'repair', state: 'ready' });

    const carried = initial(1, 'R1', { used: 2 });
    const pending = record(2, 'repair_pending', { stage: 'specialist', shortfall: 'total', questionId: 'Q1' });
    expect(foldChains([carried, pending]).get('R1')).toMatchObject({
      used: 2, stage: 'specialist', state: 'ready', attempts: [],
    });
  });

  it('preserves evidence across repeated examples, replacement and uncertain reconciliation', () => {
    const first = record(2, 'repair_attempt', { n: 1, stage: 'repair', assignee: 'm1', replaces: null, pieces: ['P1'] });
    const replacement = record(3, 'repair_attempt', { n: 1, stage: 'repair', assignee: 'm2', replaces: 'm1', pieces: ['P1'] });
    const alias = initial(4, 'R2', { key: 'new title', risk: 'risk phrased differently' });
    const example = (seq, name, evidence) => record(seq, 'repair_example', { name, outcome: 'fail', evidence }, 'R2');
    const records = [
      initial(), first, replacement, alias, example(5, 'late read', 'verify:1'), example(6, 'LateRead', 'verify:2'),
      record(7, 'repair_example', { ...pass('late read'), evidence: 'verify:passing-example' }, 'R2'),
      record(8, 'repair_uncertain', { candidates: ['R1'] }, 'R2'),
      record(9, 'repair_reconciled', { sameAs: 'R1', reason: 'Same rule at the final read' }, 'R2'),
    ];
    const [primary, reconciled] = [...foldChains(records).values()];
    expect(primary).toMatchObject({
      originalOwner: 'm1', risk: 'wrong recipient', used: 1, aliases: ['new title'], cases: [fail('late read')],
      evidenceIds: ['verify:1', 'verify:2', 'verify:passing-example'], attempts: [attempt(1, 'repair', 'm2', null, null, 'm1')],
    });
    expect(reconciled.state).toBe('resolved');
    expect(matchRule({ given: { key: 'new title', checkIds: [], cases: [] }, chains: [primary, reconciled] }))
      .toEqual({ match: 'same', ruleId: 'R1' });
  });

  it('renews an unanswered question within its generation and folds one answer into an owner attempt', () => {
    const hold = (seq, questionId) => record(seq, 'repair_hold', {
      generation: 1, reason: 'no_specialist', questionId, question: 'What should we attempt?',
      options: [], remaining: ['late read'], attempts: 2,
    });
    const answer = record(4, 'repair_answer', {
      questionId: 'Q2', generation: 1, operationId: null, answer: 'Guard on write', via: 'terminal',
    });
    const owner = record(5, 'repair_attempt', { n: 3, stage: 'owner', assignee: 'm2', replaces: null, pieces: ['P1'] });
    const journal = [initial(1, 'R1', { used: 2 }), hold(2, 'Q1'), hold(3, 'Q2'), answer];
    expect(foldChains([...journal, owner]).get('R1'))
      .toMatchObject({ stage: 'owner', state: 'active', used: 2, hold: { generation: 1, questionId: 'Q2', answered: true } });
    const skipped = { ...owner, body: { ...owner.body, n: 5 } };
    expect(() => foldChains([...journal, skipped])).toThrow(/attempt number/);
  });

  it('does not let a specialist use a stage whose attempt was already spent in a linked run', () => {
    const ledger = foldChains([initial(1, 'R1', { used: 3 })]);
    const carried = ledger.get('R1');
    expect(carried).toMatchObject({ used: 3, stage: 'specialist', state: 'held' });
    expect(authorise({ chain: carried, members: [member('m2')], memberId: 'm2' }).ok).toBe(false);
    expect(advance(carried, outcome('verify:late'))).toMatchObject({ changed: false, state: 'held' });
  });

  it('guards attempt and evidence history at the decision edge', () => {
    expect(() => advance(chain({ evidenceIds: null }), outcome('verify:first'))).toThrow(/evidenceIds/);
    expect(() => advance(chain({ outcomeEvidenceIds: null }), outcome('verify:first'))).toThrow(/outcomeEvidenceIds/);
    expect(() => advance(chain({ reconciledTo: undefined }), outcome('verify:first'))).toThrow(/reconciledTo/);
  });

  it('declines a late specialist outcome after its hold and applies independent closure only from the journal', () => {
    const started = record(2, 'repair_attempt', { n: 3, stage: 'specialist', assignee: 'm2', replaces: null, pieces: ['P1'] });
    const failed = record(3, 'repair_outcome', { n: 3, result: 'failed', evidence: 'verify:failed', reason: null });
    const held = record(4, 'repair_hold', {
      generation: 1, reason: 'specialist_failed', questionId: 'Q1', question: 'What should we attempt?',
      options: [], remaining: ['late read'], attempts: 2,
    });
    const journal = [initial(1, 'R1', { used: 2 }), started, failed, held];
    const late = record(5, 'repair_outcome', { n: 3, result: 'merged', evidence: 'merge:late', reason: null });
    expect(advance(foldChains(journal).get('R1'), outcome('verify:late', 'verified'))).toMatchObject({ changed: false });
    expect(() => foldChains([...journal, late])).toThrow(/unresolved attempt/);
    const verified = record(5, 'repair_outcome', { n: 3, result: 'verified', evidence: 'verify:independent', reason: null });
    expect(foldChains([...journal, verified]).get('R1')).toMatchObject({ state: 'resolved', hold: null, used: 3 });
  });

  it('accepts independently verified carried work without inventing a local attempt', () => {
    const verify = record(2, 'repair_outcome', { n: 3, result: 'verified', evidence: 'verify:green', reason: null });
    expect(foldChains([initial(1, 'R1', { used: 2 }), verify]).get('R1'))
      .toMatchObject({ state: 'resolved', used: 2, attempts: [] });
    const badLink = initial();
    badLink.body.link = { ...badLink.body.link, attempt: 0 };
    expect(() => foldChains([badLink])).toThrow(/link.attempt/);
  });

  it('rejects a missing edge field and out-of-order journal rows', () => {
    expect(() => matchRule({ given: { key: 'a', cases: [] }, chains: [] })).toThrow(/checkIds/);
    expect(() => holdScope({ pieces: [{ id: 'A', status: 'open', depends_on: [] }], heldIds: [] })).toThrow(/merge_after/);
    expect(() => foldChains([initial(2), initial(1, 'R2')])).toThrow(/seq/);
  });
});
