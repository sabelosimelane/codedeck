/** The questions the crew itself puts to the owner (Spec §10.5, §11.4), and what an answer to them grants. */
import { text } from './guard.js';

export const FINAL_CHECK = 'The final check still fails';
export const LIMIT_REACHED = 'The limit of';
export const ALL_FAILED = 'All members have failed';

/**
 * A yes at the start of the answer, after the number and the words CodeDeck puts before an accepted
 * recommendation, or the one sentence it sends when every recommendation is accepted.
 */
const GRANT = /^\s*(?:(?:\d+\.\s*)?(?:as you recommend:\s*)?yes\b|proceed with your recommendations\b)/i;

/** Whether the crew asked this itself, with this opening: a member may word a question the same way. */
export function asksFor(question, opening) {
  text(question?.asked_by, 'asksFor: asked_by');
  text(question.question, 'asksFor: question');
  text(opening, 'asksFor: opening');
  return question.asked_by === 'service' && question.question.startsWith(opening);
}

export const grants = answer => GRANT.test(text(answer, 'grants: answer'));
