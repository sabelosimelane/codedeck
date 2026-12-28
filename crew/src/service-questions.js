/** The questions the crew itself puts to the owner (Spec §10.5, §11.4), and what an answer to them grants. */
import { integer, text } from './guard.js';

export const FINAL_CHECK = 'The final check still fails';
export const LIMIT_REACHED = 'The limit of';
export const ALL_FAILED = 'All members have failed';
export const RECOVERY = 'Repair blocked';

/** The words of an answer that only accepts: none of them says how a blocked repair should go on. */
const BARE = /^(?:yes|ok|okay|as you recommend|proceed with your recommendations)$/;
const worded = value => value.toLowerCase().replace(/[\s.!]+$/, '').trim();

/** A recovery question is not answered by accepting it, however the acceptance is put. */
export function isBareAcceptance(answer, recommended) {
  const given = worded(text(answer, 'isBareAcceptance: answer')).replace(/^\d+\.\s*/, '');
  const echoed = given.replace(/^as you recommend:\s*/, '');
  if (BARE.test(echoed)) return true;
  return echoed !== given && echoed === worded(text(recommended, 'isBareAcceptance: recommended'));
}

/** The grant question for one more member; `roundBudget` counts its yes by the word `members`. */
export function placesQuestion(total) {
  integer(total, 'placesQuestion: total', 1, Number.MAX_SAFE_INTEGER);
  return `${LIMIT_REACHED} ${total} members has been reached. Grant one more place in this round? Answer yes to go on.`;
}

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
