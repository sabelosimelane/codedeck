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
