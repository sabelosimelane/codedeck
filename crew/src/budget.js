/** What a round has of its limits, with what the owner granted again, and what it has used (Spec §4.2, §10.5). */
import { readRows } from './board/rows.js';
import { demand, integer, isObject, text } from './guard.js';
import { spentOf } from './report.js';
import { asksFor, grants, LIMIT_REACHED } from './service-questions.js';

const positive = (value, what) => integer(value, what, 1, Number.MAX_SAFE_INTEGER);

/**
 * `limits` are the profile's, `answered` the round's answered questions. A token limit of null is no
 * limit; `unknownTurns` counts the ended turns that did not report their tokens, so `used` is at least that.
 */
export function roundBudget({ db, runId, round, limits, answered, now }) {
  demand(typeof db?.prepare === 'function', 'roundBudget: db must be a database');
  text(runId, 'roundBudget: runId');
  positive(round, 'roundBudget: round');
  demand(isObject(limits), 'roundBudget: limits must be an object');
  positive(limits.minutes, 'roundBudget: limits.minutes');
  if (limits.total !== undefined) positive(limits.total, 'roundBudget: limits.total');
  if (limits.tokens !== null) positive(limits.tokens, 'roundBudget: limits.tokens');
  demand(Array.isArray(answered), 'roundBudget: answered must be a list');
  demand(now instanceof Date && !Number.isNaN(now.getTime()), 'roundBudget: now must be a time');

  // Each yes to the crew's own question about a limit grants that limit again.
  const grantsOf = unit => answered.filter(one =>
    asksFor(one, LIMIT_REACHED) && one.question.includes(` ${unit} `) && grants(one.answer)).length;
  const granted = (amount, unit) => amount * (1 + grantsOf(unit));
  const minutes = granted(limits.minutes, 'minutes of work');
  const tokens = limits.tokens === null ? null : granted(limits.tokens, 'tokens');
  const spent = spentOf(db, runId, round, now);
  const unknownTurns = readRows(db, 'turns', { run_id: runId, round })
    .filter(turn => turn.ended_at !== null && (turn.input_tokens === null || turn.output_tokens === null)).length;
  return {
    // A yes for members adds one place, not the whole ceiling again.
    ...(limits.total !== undefined && { members: { limit: limits.total + grantsOf('members') } }),
    minutes: { limit: minutes, used: spent.workingMs / 60_000 },
    tokens: { limit: tokens, used: spent.tokens, unknownTurns },
  };
}
