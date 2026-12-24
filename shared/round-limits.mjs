// Global settings are complete. A workflow records only the fields it overrides.
export const DEFAULT_ROUND_LIMITS = Object.freeze({ max: 40, roundsPerPhase: 3, noProgressRounds: 2 });
const ranges = { max: [1, 100], roundsPerPhase: [1, 10], noProgressRounds: [2, 100] };

function validate(value, prefix, partial) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [{ field: prefix, message: 'Expected a round settings object' }];
  }
  const errors = [];
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(ranges, key)) errors.push({ field: prefix + '.' + key, message: 'Unknown round setting' });
  }
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (partial && !Object.hasOwn(value, key)) continue;
    if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) {
      errors.push({ field: prefix + '.' + key, message: 'Use a whole number from ' + min + ' to ' + max });
    }
  }
  if (!errors.length && value.max < value.roundsPerPhase) {
    errors.push({ field: prefix + '.max', message: 'Maximum rounds must cover at least one phase' });
  }
  return errors;
}

export const roundLimitErrors = (value, prefix = 'roundLimits') => validate(value, prefix, false);
export const roundOverrideErrors = (value, prefix = 'roundOverrides') => validate(value, prefix, true);

// Old phased definitions inherit. Old unphased ones keep their explicit maximum.
// Keeping this conversion at resolution time preserves saved revisions and template provenance.
export function resolveRoundLimits(repeat, defaults) {
  const phased = Object.hasOwn(repeat, 'roundsPerPhase');
  const overrides = Object.hasOwn(repeat, 'roundOverrides') ? repeat.roundOverrides : phased ? {} : { max: repeat.max };
  const errors = [...roundLimitErrors(defaults), ...roundOverrideErrors(overrides)];
  if (errors.length) throw new Error(errors[0].field + ': ' + errors[0].message);
  const effective = { ...defaults, ...overrides };
  if (!phased) delete effective.roundsPerPhase;
  const [problem] = roundOverrideErrors(effective, 'repeat');
  if (problem) throw new Error(problem.field + ': ' + problem.message);
  return effective;
}

// No step runs more passes than this, whatever its plan needs or the owner grants.
export const PASS_CEILING = 100;

/**
 * The pass limit of a step that works through a phased todo, one phase per pass: two passes for
 * each phase still open (never fewer than two beyond one each), so that a pass that is lost or
 * leaves its phase unfinished does not pause the step, counted on from the passes already run.
 * Passes that tick nothing are stopped by the engine's own check, not by this number. A saved number cannot know how many
 * phases a todo has, so it is only the least a step gets. `granted` passes are the owner's and count
 * towards the total, which never passes PASS_CEILING.
 */
export function passLimitFor({ max, granted, passesRun, openPhases }) {
  const whole = (name, value, least) => {
    if (!Number.isInteger(value) || value < least) throw new TypeError(`passLimitFor: ${name} must be a whole number of at least ${least}`);
  };
  whole('max', max, 1);
  if (max > PASS_CEILING) throw new TypeError(`passLimitFor: max must be at most ${PASS_CEILING}`);
  whole('granted', granted, 0);
  whole('passesRun', passesRun, 0);
  whole('openPhases', openPhases, 0);
  if (openPhases === 0) return max;
  const needed = Math.max(2 * openPhases, openPhases + 2);
  return Math.max(max, Math.min(PASS_CEILING, passesRun + needed) - granted);
}
