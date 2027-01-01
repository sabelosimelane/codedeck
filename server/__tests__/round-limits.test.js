import { it, expect } from 'vitest';
import {
  DEFAULT_ROUND_LIMITS as defaults,
  resolveRoundLimits,
  roundLimitErrors,
  roundOverrideErrors,
  passLimitFor,
} from '../../shared/round-limits.mjs';
import { loopLimitReached, phaseBudgetProblem, restartPhaseBudget, settlePhaseBudget } from '../../shared/pipeline-definitions.mjs';
const phased = { mode: 'loop_back', max: 6, roundsPerPhase: 2 };
it('inherits phased loops, retains unphased ceilings and clears individual overrides', () => {
  expect(defaults).toEqual({ max: 40, roundsPerPhase: 3, noProgressRounds: 2 });
  expect(resolveRoundLimits(phased, defaults)).toEqual(defaults);
  expect(resolveRoundLimits({ mode: 'loop_back', max: 1 }, defaults)).toEqual({ max: 1, noProgressRounds: 2 });
  expect(resolveRoundLimits({ ...phased, roundOverrides: { max: 9, noProgressRounds: 4 } }, defaults)).toEqual({
    ...defaults,
    max: 9,
    noProgressRounds: 4,
  });
  expect(resolveRoundLimits({ mode: 'loop_back', max: 8, roundOverrides: {} }, defaults)).toEqual({
    max: 40,
    noProgressRounds: 2,
  });
});
it.each([
  ['max', 0],
  ['max', 101],
  ['max', null],
  ['roundsPerPhase', 0],
  ['roundsPerPhase', 11],
  ['noProgressRounds', 1],
  ['noProgressRounds', 101],
  ['noProgressRounds', '2'],
  ['extra', 1],
])('rejects bad %s %s', (key, x) => {
  expect(roundLimitErrors({ ...defaults, [key]: x })).not.toHaveLength(0);
  expect(roundOverrideErrors({ [key]: x }, 'override')).not.toHaveLength(0);
});
it.each(['max', 'roundsPerPhase', 'noProgressRounds'])('requires global %s', (key) => {
  const settings = { ...defaults };
  delete settings[key];
  expect(roundLimitErrors(settings)[0].field).toBe('roundLimits.' + key);
});
it('rejects malformed settings and incompatible overrides', () => {
  for (const bad of [null, [], 42]) expect(roundOverrideErrors(bad, 'o')).not.toHaveLength(0);
  expect(() => resolveRoundLimits({ ...phased, roundOverrides: { max: 2 } }, defaults)).toThrow(/max/);
  expect(() => resolveRoundLimits({ ...phased, roundOverrides: null }, defaults)).toThrow(/roundOverrides/);
  expect(roundLimitErrors({ ...defaults, max: 2 })).not.toHaveLength(0);
});
it('counts final checks toward overall only, preserving phase limits', () => {
  const repeat = { ...phased, ...defaults };
  const step = { roundsCompleted: 2, phaseBudget: { position: 0, startRound: 0, granted: 0 } };
  expect(loopLimitReached(repeat, step)).toBeNull();
  expect(loopLimitReached(repeat, { ...step, roundsCompleted: 39 })).toBe('overall');
  expect(loopLimitReached(repeat, { ...step, phaseBudget: { ...step.phaseBudget, position: 1 } })).toBe('phase');
});
it('leaves passed checks out of the overall ceiling, not out of the rounds of a phase', () => {
  const repeat = { ...phased, max: 4, roundsPerPhase: 2 };
  const step = { roundsCompleted: 23, checksPassed: 20, extraRounds: 0, phaseBudget: null };
  expect(loopLimitReached(repeat, step)).toBe('overall');
  expect(loopLimitReached(repeat, { ...step, checksPassed: 21 })).toBeNull();
  expect(loopLimitReached(repeat, { ...step, extraRounds: 1 })).toBeNull();
  const phaseBudget = { position: 1, number: 1, title: 'Build', startRound: 22, granted: 0 };
  expect(loopLimitReached(repeat, { ...step, checksPassed: 21, phaseBudget })).toBe('phase');
  expect(loopLimitReached(repeat, { ...step, checksPassed: 21, phaseBudget: { ...phaseBudget, startRound: 23 } })).toBeNull();
});
it('starts the rounds of a phase again, without its grants, from the round after the passed check', () => {
  const phase = { position: 2, number: 3, title: 'Build' };
  const restarted = restartPhaseBudget(phase, 5);
  expect(restarted).toEqual({ ...phase, startRound: 6, granted: 0 });
  expect(phaseBudgetProblem(restarted)).toBeNull();
  // The next round is in the same phase, so it keeps the new budget.
  expect(settlePhaseBudget(restarted, phase, 6)).toBe(restarted);
  expect(restartPhaseBudget(null, 5)).toEqual({ position: 0, number: 0, title: 'Final checks', startRound: 6, granted: 0 });
});

// One pass builds one phase, so the limit follows the phases still open, not a saved number.
it.each([
  // max, granted, passesRun, openPhases, expected
  [8, 0, 0, 9, 18],   // nine phases: two passes each
  [8, 0, 0, 1, 8],    // the saved limit is the least a step gets
  [3, 0, 0, 1, 3],
  [3, 0, 0, 2, 4],
  [3, 0, 0, 4, 8],
  [1, 0, 0, 1, 3],    // the margin is never less than two passes
  [8, 0, 0, 0, 8],    // nothing open: the saved limit stands
  [8, 1, 8, 4, 15],   // counted on from the passes run; the owner's granted pass is part of the total
  [8, 0, 0, 80, 100], // no step runs more than 100 passes
  [8, 2, 90, 30, 98], // nor does it with the passes the owner granted
])('gives a step with max %i, %i granted and %i passes run %i open phases a limit of %i', (max, granted, passesRun, openPhases, expected) => {
  expect(passLimitFor({ max, granted, passesRun, openPhases })).toBe(expected);
});
it.each([
  ['max', 0], ['max', 101], ['max', '8'], ['granted', -1], ['granted', 1.5], ['passesRun', -1], ['passesRun', null],
  ['openPhases', -1], ['openPhases', undefined],
])('refuses a pass limit for a bad %s %s', (key, value) => {
  expect(() => passLimitFor({ max: 8, granted: 0, passesRun: 0, openPhases: 9, [key]: value })).toThrow(new RegExp('passLimitFor: ' + key));
});
