import { describe, expect, it } from 'vitest';
import {
  builtSinceCheck, finishedPhases, handoverAfterPass, newlyBuiltPhases, nextTurn, reopenedPhases, settlePass, unbuiltPhases,
} from '../pipelines/developer-turns.js';

const phase = (position, done, total = 2) => ({ position, number: position, title: `Part ${position}`, tasksDone: done, tasksTotal: total });
const id = position => ({ position, number: position, title: `Part ${position}` });
/** Seven phases of two tasks, of which these are finished. */
const plan = (finished, count = 7) => Array.from({ length: count }, (_, index) => phase(index + 1, finished.includes(index + 1) ? 2 : 0));
const turn = (over = {}) => ({ turn: 1, kind: 'build', phase: id(1), finishedBefore: [], builtPhases: [], endReason: null, ...over });

describe('phases', () => {
  it('counts a phase as finished only with a task and none open', () => {
    expect(finishedPhases([phase(1, 2), phase(2, 1), phase(3, 0, 0), phase(4, 1, 1)])).toEqual([id(1), id(4)]);
  });

  it('names a phase by position, number and title together', () => {
    const before = [id(1), { ...id(2), title: 'Other' }];
    expect(newlyBuiltPhases(plan([1, 2]), [turn({ finishedBefore: before })])).toEqual([id(2)]);
  });

  it('builds a phase once: not one finished before the start, nor one reopened and ticked again', () => {
    const turns = [turn({ finishedBefore: [id(1)], builtPhases: [id(2)], endReason: 'check' }), turn({ turn: 2, phase: id(2), finishedBefore: [] })];
    expect(newlyBuiltPhases(plan([1, 2, 3]), turns)).toEqual([id(3)]);
  });

  it('calls a phase reopened when it was finished and now has an open task', () => {
    expect(reopenedPhases([id(1), id(2), id(3)], [phase(1, 2), phase(2, 1), phase(4, 0)])).toEqual([{ ...id(2), tasks: 1 }]);
  });

  it('counts what was built since the last check, whatever came of it', () => {
    const turns = [turn({ builtPhases: [id(1)], endReason: 'finished' }), turn({ turn: 2, builtPhases: [id(2)], endReason: 'check' }),
      turn({ turn: 3, builtPhases: [id(3), id(4)], endReason: 'finished' }), turn({ turn: 4 })];
    expect(builtSinceCheck(turns)).toBe(2);
    expect(builtSinceCheck(turns.slice(0, 2))).toBe(0);
    expect(builtSinceCheck([])).toBe(0);
  });
});

describe('handoverAfterPass', () => {
  const decide = over => handoverAfterPass({ shape: 'paced', everyPhases: 3, kind: 'build', phase: id(1), phases: plan([1]), built: 1, signal: 'CONTINUE', ...over });

  it.each([
    ['1: a repair round hands over on CONTINUE', { kind: 'repair', phase: null, phases: plan([1, 2]) }, { action: 'hand_over', check: 'planned' }],
    ['1: a repair round hands over on COMPLETE', { kind: 'repair', phase: null, phases: plan([1, 2]), signal: 'COMPLETE' }, { action: 'hand_over', check: 'planned' }],
    ['1: a repair round that ticked the last task', { kind: 'repair', phase: null, phases: plan([1, 2, 3, 4, 5, 6, 7]) }, { action: 'hand_over', check: 'final' }],
    ['2: no phase is open', { phases: plan([1, 2, 3, 4, 5, 6, 7]) }, { action: 'hand_over', check: 'final' }],
    ['3: the phase of the turn is open', { phases: plan([]), built: 0 }, { action: 'same_turn' }],
    ['3 before 4: also when enough others were built', { phases: plan([2, 3, 4]), built: 3 }, { action: 'same_turn' }],
    ['4: as many phases as set', { phases: plan([1, 2, 3]), phase: id(3), built: 3 }, { action: 'hand_over', check: 'planned' }],
    ['4: more phases than set, finished in one pass', { phases: plan([1, 2, 3, 4, 5]), phase: id(3), built: 5 }, { action: 'hand_over', check: 'planned' }],
    ['4: after every phase', { everyPhases: 1 }, { action: 'hand_over', check: 'planned' }],
    ['5: fewer phases than set', { phases: plan([1, 2]), phase: id(2), built: 2 }, { action: 'next_turn' }],
    ['COMPLETE while phases are open still ends the step', { signal: 'COMPLETE' }, { action: 'hand_over', check: 'planned' }],
    ['COMPLETE while the phase of the turn is open', { signal: 'COMPLETE', phases: plan([]), built: 0 }, { action: 'hand_over', check: 'planned' }],
    ['a phase that left the plan does not hold the turn', { phase: { ...id(1), title: 'Gone' }, phases: plan([1, 2]), built: 1 }, { action: 'next_turn' }],
    ['no phased plan: CONTINUE goes on', { phases: null, phase: null, built: 0 }, { action: 'same_turn' }],
    ['no phased plan: COMPLETE is checked once', { phases: null, phase: null, built: 0, signal: 'COMPLETE' }, { action: 'hand_over', check: 'final' }],
    ['a plan without phases', { phases: [], phase: null, built: 0 }, { action: 'same_turn' }],
    ['a Develop that runs once hands over after every pass', { shape: 'each_phase', everyPhases: 1, phases: plan([]), built: 0, signal: 'COMPLETE' }, { action: 'hand_over', check: 'planned' }],
  ])('row %s', (_label, over, expected) => expect(decide(over)).toEqual(expected));

  it.each([
    ['shape', { shape: 'other' }], ['everyPhases', { everyPhases: 0 }], ['kind', { kind: 'check' }], ['signal', { signal: 'FAILED' }],
    ['built', { built: -1 }], ['phases', { phases: 'x' }], ['phase', { phase: { position: 1 } }],
  ])('refuses a bad %s by name', (field, over) => expect(() => decide(over)).toThrow(new RegExp(`handoverAfterPass: ${field} `)));
});

describe('nextTurn', () => {
  it('starts with the first open phase and what was finished before it', () => {
    expect(nextTurn(plan([1]), [])).toEqual({ kind: 'build', reason: 'start', phase: id(2), finishedBefore: [id(1)] });
  });
  it('goes on with the next open phase', () => {
    expect(nextTurn(plan([1, 2]), [turn({ endReason: 'finished' })])).toMatchObject({ kind: 'build', reason: 'next_phase', phase: id(3) });
  });
  it('is one turn without a phase where the plan has none', () => {
    expect(nextTurn(null, [])).toEqual({ kind: 'build', reason: 'start', phase: null, finishedBefore: [] });
  });
  it('is a repair round when a check sent back a plan with every task ticked', () => {
    expect(nextTurn(plan([1, 2], 2), [turn({ endReason: 'check' })])).toMatchObject({ kind: 'repair', reason: 'repair', phase: null });
  });
  it('takes over what the last agent was at', () => {
    expect(nextTurn(plan([1]), [turn({ phase: id(2), endReason: 'reassigned' })])).toMatchObject({ kind: 'build', reason: 'reassigned', phase: id(2) });
    expect(nextTurn(plan([1]), [turn({ kind: 'repair', phase: null, endReason: 'reassigned' })])).toMatchObject({ kind: 'repair', reason: 'reassigned', phase: null });
  });
});

describe('settlePass', () => {
  const checks = { everyPhases: 3, verifyRepairs: true };
  it('credits the open turn with every phase its pass finished', () => {
    const turns = [turn({ builtPhases: [id(1)], endReason: 'finished' }), turn({ turn: 2, phase: id(2) })];
    expect(settlePass({ shape: 'paced', checks, turns, phases: plan([1, 2, 3]), signal: 'CONTINUE' }))
      .toEqual({ action: 'hand_over', check: 'planned', builtPhases: [id(2), id(3)], builtSinceCheck: 3 });
  });
  it('keeps what earlier passes of the same turn built', () => {
    expect(settlePass({ shape: 'paced', checks, turns: [turn({ phase: id(2), builtPhases: [id(1)] })], phases: plan([1]), signal: 'CONTINUE' }))
      .toEqual({ action: 'same_turn', builtPhases: [id(1)], builtSinceCheck: 1 });
  });
  it('credits nothing before it is known what was finished, and starts a turn that knows', () => {
    const phases = [1, 2, 3, 4, 5].map(position => ({ position, number: position, title: `Part ${position}`, tasksDone: position < 5 ? 1 : 0, tasksTotal: 1 }));
    const first = { kind: 'build', phase: null, builtPhases: [], endReason: null, finishedBefore: null };
    expect(newlyBuiltPhases(phases, [first])).toEqual([]);
    const settled = settlePass({ shape: 'paced', checks: { everyPhases: 3, verifyRepairs: true }, turns: [first], phases, signal: 'CONTINUE' });
    expect(settled).toMatchObject({ action: 'next_turn', builtPhases: [], builtSinceCheck: 0 });
    const ended = { ...first, endReason: 'finished' };
    const next = { ...nextTurn(phases, [ended]), builtPhases: [], endReason: null };
    expect(next.finishedBefore).toHaveLength(4);
    const done = phases.map(phase => ({ ...phase, tasksDone: 1 }));
    expect(newlyBuiltPhases(done, [ended, next]).map(phase => phase.position)).toEqual([5]);
  });

  it('leaves out of the phases still to build those that were finished once', () => {
    const phases = [1, 2, 3].map(position => ({ position, number: position, title: `Part ${position}`, tasksDone: 0, tasksTotal: 1 }));
    const id = ({ position, number, title }) => ({ position, number, title });
    expect(unbuiltPhases(phases, [{ builtPhases: [id(phases[1])], endReason: 'check', finishedBefore: [id(phases[0])] }]).map(phase => phase.position)).toEqual([3]);
    expect(unbuiltPhases(null, [])).toEqual([]);
  });

  it('refuses a run without an open turn', () => {
    expect(() => settlePass({ shape: 'paced', checks, turns: [turn({ endReason: 'check' })], phases: plan([1]), signal: 'CONTINUE' })).toThrow(/open turn/);
  });
});
