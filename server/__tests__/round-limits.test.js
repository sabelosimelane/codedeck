import { it, expect } from 'vitest';
import {
  DEFAULT_ROUND_LIMITS as defaults,
  resolveRoundLimits,
  roundLimitErrors,
  roundOverrideErrors,
} from '../../shared/round-limits.mjs';
import { loopLimitReached } from '../../shared/pipeline-definitions.mjs';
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
