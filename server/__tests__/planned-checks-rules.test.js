import { describe, expect, it } from 'vitest';
import { checkAtStart, checkResult, reopenedBy } from '../pipelines/planned-checks.js';

const id = n => ({ position: n, number: n, title: `Part ${n}` });
/** A plan of phases: `x` finished, `-` open, with two tasks each. */
const plan = marks => [...marks].map((mark, i) => ({ ...id(i + 1), tasksDone: mark === 'x' ? 2 : 1, tasksTotal: 2 }));
const ids = (...numbers) => numbers.map(id);
const turn = (n, builtPhases, finishedBefore, endReason = 'finished') => ({ turn: n, builtPhases, finishedBefore, endReason });
const by = (n, turnNumber) => ({ ...id(n), turn: turnNumber });
const check = (result, covered, reopened = []) => ({ kind: 'planned', result, covered, reopened });
const three = [turn(1, ids(1), []), turn(2, ids(2), ids(1)), turn(3, ids(3), ids(1, 2), 'check')];

describe('what a check covers', () => {
  it('covers the phases built since the start, with the turn that built each, while a phase is open', () => {
    expect(checkAtStart({ turns: three, checks: [], phases: plan('xxx--') })).toEqual({
      kind: 'planned', covered: [by(1, 1), by(2, 2), by(3, 3)], finished: [by(1, 1), by(2, 2), by(3, 3)] });
  });

  it('covers only what was built since the last passed check', () => {
    const turns = [...three, turn(4, ids(4), ids(1, 2, 3), 'check')];
    expect(checkAtStart({ turns, checks: [check('passed', [by(1, 1), by(2, 2), by(3, 3)])], phases: plan('xxxx-') }).covered).toEqual([by(4, 4)]);
  });

  it('keeps everything a failed check covered, and holds a repaired phase against the turn that repaired it', () => {
    const failed = check('repairs', [by(1, 1), by(2, 2), by(3, 3)], [{ ...by(2, 2), tasks: 1 }]);
    const turns = [...three, turn(4, ids(4), ids(1, 3), 'check')];
    expect(checkAtStart({ turns, checks: [failed], phases: plan('xxxx-') }).covered).toEqual([by(1, 1), by(2, 4), by(3, 3), by(4, 4)]);
  });

  it('keeps the last turn that finished a phase answerable when its next repair leaves it open', () => {
    const checks = [check('repairs', [by(1, 1)], [{ ...by(1, 1), tasks: 1 }]), check('repairs', [by(1, 2)], [{ ...by(1, 2), tasks: 1 }])];
    const turns = [turn(1, ids(1), [], 'check'), turn(2, [], [], 'check'), turn(3, [], [], 'check')];
    expect(checkAtStart({ turns, checks, phases: plan('--') })).toEqual({ kind: 'planned', covered: [by(1, 2)], finished: [] });
  });

  it('covers a phase of an earlier passed check again once a later check reopened it', () => {
    const checks = [check('passed', [by(1, 1), by(2, 2), by(3, 3)]), check('repairs', [by(4, 4)], [{ ...by(1, 1), tasks: 1 }])];
    const turns = [...three, turn(4, ids(4), ids(1, 2, 3), 'check'), turn(5, [], ids(2, 3, 4), 'check')];
    expect(checkAtStart({ turns, checks, phases: plan('xxxx-') }).covered).toEqual([by(1, 5), by(4, 4)]);
  });

  it('covers nothing when no phase was finished', () => {
    expect(checkAtStart({ turns: [turn(1, [], [], 'check')], checks: [], phases: plan('--') })).toEqual({ kind: 'planned', covered: [], finished: [] });
  });

  it('is final once every task is ticked: the whole plan, with no turn for what was finished before the run', () => {
    const turns = [turn(1, ids(2), ids(1)), turn(2, ids(3), ids(1, 2), 'check')];
    expect(checkAtStart({ turns, checks: [check('passed', [by(2, 1)])], phases: plan('xxx') })).toEqual({
      kind: 'final', covered: [by(1, null), by(2, 1), by(3, 2)], finished: [by(1, null), by(2, 1), by(3, 2)] });
  });

  it.each([null, []])('is final and covers no phase without a phased plan (%j)', phases => {
    expect(checkAtStart({ turns: [turn(1, [], null, 'check')], checks: [], phases })).toEqual({ kind: 'final', covered: [], finished: [] });
  });

  it.each([['turns', null], ['checks', {}], ['phases', 'all']])('refuses %s of %j', (field, value) => {
    expect(() => checkAtStart({ turns: [], checks: [], phases: null, [field]: value })).toThrow(new RegExp(`checkAtStart: ${field}`));
  });
});

describe('what a check reopened', () => {
  const held = { kind: 'planned', covered: [by(2, 2)], finished: [by(1, null), by(2, 2)] };
  it('names each phase that was finished at the start and has open tasks now', () => {
    expect(reopenedBy(held, plan('---'))).toEqual([{ ...by(1, null), tasks: 1 }, { ...by(2, 2), tasks: 1 }]);
    expect(reopenedBy(held, plan('xx-'))).toEqual([]);
    expect(reopenedBy(held, null)).toEqual([]);
  });
});

describe('the result line of a planned check', () => {
  const held = { kind: 'planned', covered: [by(1, 1), by(2, 2)], finished: [by(1, 1), by(2, 2)] };
  const repair = 'REPAIR 2 P1.save | src/store.js:4 | the value is lost';
  const read = (content, { phases = plan('xx-'), attempt = 2, check: one = held } = {}) => checkResult({ content, attempt, check: one, phases });

  it('accepts a passed check and one with repairs', () => {
    expect(read('Notes\nCHECK 2 PASSED\n')).toEqual({ ok: true, result: 'passed' });
    expect(read(`  CHECK 2 PASSED  \r\nmore`)).toEqual({ ok: true, result: 'passed' });
    expect(read(`CHECK 2 REPAIRS\n${repair}\n`)).toEqual({ ok: true, result: 'repairs' });
    expect(read('CHECK 2 REPAIRS', { phases: plan('x--') })).toEqual({ ok: true, result: 'repairs' });
  });

  it.each([
    ['missing', 'All good', /no line CHECK 2 PASSED or CHECK 2 REPAIRS/],
    ['empty', '', /no line CHECK 2/],
    ['only in a code sample', '```\nCHECK 2 PASSED\n```', /no line CHECK 2/],
    ['doubled', 'CHECK 2 PASSED\nCHECK 2 PASSED', /2 CHECK lines/],
    ['contradicted by a second one', 'CHECK 2 PASSED\nCHECK 2 REPAIRS', /2 CHECK lines/],
    ['for another attempt', 'CHECK 1 PASSED', /names attempt 1.*attempt 2/],
    ['in other words', 'CHECK 2 OK', /must read/],
    ['lower case', 'CHECK 2 passed', /must read/],
    ['followed by more', 'CHECK 2 PASSED mostly', /must read/],
    ['passed with an open repair', `CHECK 2 PASSED\n${repair}`, /PASSED.*P1\.save/],
    ['repairs without one', 'CHECK 2 REPAIRS', /REPAIRS.*names no repair/],
  ])('refuses a line that is %s', (_, content, problem) => {
    const answer = read(content);
    expect(answer.ok).toBe(false);
    expect(answer.missing).toMatch(problem);
  });

  it('refuses PASSED while a covered phase has an unticked task, and names the phase', () => {
    expect(read('CHECK 2 PASSED', { phases: plan('x--') }).missing).toMatch(/Phase 2: Part 2/);
  });

  it('refuses PASSED when the check reopened a phase it does not cover, and REPAIRS too until a repair is named', () => {
    const wider = { ...held, covered: [by(2, 2)] };
    const phases = plan('-x-');
    expect(read('CHECK 2 PASSED', { check: wider, phases }).missing).toMatch(/Phase 1: Part 1/);
    expect(read('CHECK 2 REPAIRS', { check: wider, phases }).missing).toMatch(/names no repair.*no phase this check covers has an unticked task/);
    expect(read(`CHECK 2 REPAIRS\n${repair}`, { check: wider, phases })).toEqual({ ok: true, result: 'repairs' });
    expect(read('CHECK 2 REPAIRS', { check: wider, phases: plan('---') })).toEqual({ ok: true, result: 'repairs' });
    // What it reopened elsewhere stays in the history of the check.
    expect(reopenedBy(wider, phases)).toEqual([{ ...by(1, 1), tasks: 1 }]);
  });

  it('keeps a refusal short, however many phases are unfinished', () => {
    const phases = (n, number) => Array.from({ length: n }, (_, i) => ({ position: i + 1, number: number(i), title: `Part ${i + 1}`, tasksDone: 1, tasksTotal: 2 }));
    const open = (n, number) => read('CHECK 2 PASSED', { check: { kind: 'planned', covered: phases(n, number).map(({ position, number: no, title }) => ({ position, number: no, title, turn: 1 })), finished: [] }, phases: phases(n, number) }).missing;
    expect(open(400, i => i + 1)).toMatch(/: Phases 1 to 400$/);
    expect(open(4000, i => i * 2)).toMatch(/: 4000 phases, the first of them Phase 0: Part 1$/);
  });

  it('does not hold an open phase it did not cover against a passed check', () => {
    expect(read('CHECK 2 PASSED', { phases: plan('xx--') }).ok).toBe(true);
  });

  it('refuses a result while the plan cannot be read or a covered phase is gone from it', () => {
    expect(read('CHECK 2 PASSED', { phases: null }).missing).toMatch(/cannot be read/);
    expect(read('CHECK 2 PASSED', { phases: plan('x') }).missing).toMatch(/Phase 2: Part 2/);
  });

  // A covered phase that is not found again is no proof of an unticked task: only the same phase with an open one is.
  const changed = edit => { const phases = plan('xx-'); edit(phases); return phases; };
  it.each([
    ['covered title renamed', changed(phases => { phases[0].title = 'Renamed'; })],
    ['covered phase omitted', changed(phases => { phases.splice(0, 1); })],
    ['covered number changed', changed(phases => { phases[0].number = 11; })],
  ])('takes no REPAIRS without a named repair, and no PASSED: %s', (_, phases) => {
    expect(read('CHECK 2 REPAIRS', { phases }).missing).toMatch(/REPAIRS.*names no repair/);
    expect(read('CHECK 2 PASSED', { phases }).missing).toMatch(/Phase 1: Part 1/);
    expect(read(`CHECK 2 REPAIRS\n${repair}`, { phases })).toEqual({ ok: true, result: 'repairs' });
  });

  it('takes REPAIRS without a named repair for a phase that lost a task, beside one that was renamed', () => {
    const phases = changed(list => { list[0].title = 'Renamed'; list[1].tasksDone = 1; });
    expect(read('CHECK 2 REPAIRS', { phases })).toEqual({ ok: true, result: 'repairs' });
  });

  it('refuses to read a line for a final check or a bad attempt', () => {
    expect(() => read('CHECK 2 PASSED', { check: { ...held, kind: 'final' } })).toThrow(/planned/);
    expect(() => read('CHECK 2 PASSED', { attempt: 0 })).toThrow(/attempt/);
  });
});
