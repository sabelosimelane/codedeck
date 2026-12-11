/**
 * How reliably an agent takes the prompts a workflow step sends it, counted per pass.
 * Pure: the backend counts, this decides what the counts mean.
 */

/** The run engine's observation for a prompt left unsent in the agent's input box. */
export const UNSENT_DRAFT_OBSERVATION = 'Unsent draft';
export const RELIABILITY_MIN_PASSES = 10;
export const UNRELIABLE_LOST_RATE = 0.1;
export const RELIABILITY_VERDICTS = ['no_runs', 'too_few_prompts', 'unreliable', 'reliable'];

function checkCounts(passes, lostPrompts) {
  if (!Number.isSafeInteger(passes) || passes < 0) {
    throw new TypeError(`agent reliability: passes must be a whole number from 0, got ${passes}`);
  }
  if (!Number.isSafeInteger(lostPrompts) || lostPrompts < 0 || lostPrompts > passes) {
    throw new TypeError(`agent reliability: lostPrompts must be a whole number from 0 to passes (${passes}), got ${lostPrompts}`);
  }
}

/** The share of passes whose prompt was lost, rounded to three places; null without passes. */
export function lostPromptRate(passes, lostPrompts) {
  checkCounts(passes, lostPrompts);
  return passes === 0 ? null : Math.round((lostPrompts / passes) * 1000) / 1000;
}

export function reliabilityVerdict({ passes, lostPrompts }) {
  checkCounts(passes, lostPrompts);
  if (passes === 0) return 'no_runs';
  if (passes < RELIABILITY_MIN_PASSES) return 'too_few_prompts';
  return lostPrompts / passes >= UNRELIABLE_LOST_RATE ? 'unreliable' : 'reliable';
}
