/** How reliably an agent takes workflow prompts: the backend counts and decides, this checks and words it. */

import { isUuid } from '../../../shared/pipeline-definitions.mjs';
import { RELIABILITY_VERDICTS } from '../../../shared/agent-reliability.mjs';

const count = value => Number.isSafeInteger(value) && value >= 0;

export function parseAgentReliability(row, index) {
  const guard = (condition, field) => {
    if (!condition) throw new Error(`Invalid agent reliability index ${index} field ${field}`);
  };
  guard(row !== null && typeof row === 'object' && !Array.isArray(row), 'row');
  guard(isUuid(row.agentId), 'agentId');
  guard(typeof row.agentName === 'string' && row.agentName.trim() !== '', 'agentName');
  guard(Number.isSafeInteger(row.agentRevision) && row.agentRevision >= 1, 'agentRevision');
  guard(Number.isSafeInteger(row.windowDays) && row.windowDays >= 1 && row.windowDays <= 90, 'windowDays');
  guard(count(row.passes), 'passes');
  guard(count(row.lostPrompts) && row.lostPrompts <= row.passes, 'lostPrompts');
  guard(row.passes === 0 ? row.lostPromptRate === null
    : typeof row.lostPromptRate === 'number' && row.lostPromptRate >= 0 && row.lostPromptRate <= 1, 'lostPromptRate');
  guard(count(row.unsentDrafts), 'unsentDrafts');
  guard(count(row.restarts), 'restarts');
  guard(count(row.runs), 'runs');
  guard(row.lastActiveAt === null || (typeof row.lastActiveAt === 'string' && Number.isFinite(Date.parse(row.lastActiveAt))), 'lastActiveAt');
  guard(RELIABILITY_VERDICTS.includes(row.verdict), 'verdict');
  return row;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** `{ text, warning, title }` for one agent's row. */
export function agentReliabilityWords(row) {
  const window = `${row.windowDays}d`;
  let head;
  if (row.verdict === 'no_runs') head = 'No runs';
  else if (row.verdict === 'too_few_prompts') head = plural(row.passes, 'prompt', 'prompts');
  else if (row.lostPrompts === 0) head = `Took all ${row.passes} prompts`;
  else head = `Lost ${Math.round(row.lostPromptRate * 100)}% of prompts (${row.lostPrompts} of ${row.passes})`;
  const parts = [head, window];
  if (row.unsentDrafts > 0) parts.push(`${row.unsentDrafts} left unsent`);
  if (row.restarts > 0) parts.push(plural(row.restarts, 'restart', 'restarts'));
  return {
    text: parts.join(' · '),
    warning: row.verdict === 'unreliable',
    title: `Workflow passes in the last ${row.windowDays} days at this agent's current settings. `
      + 'A lost prompt needed a resend or a restart; an unsent one was sent by pressing Enter.',
  };
}
