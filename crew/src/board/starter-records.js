/**
 * The journal of who started: one event for each workflow run a crew took up, under the profile whose
 * agents take turns. Every field is checked when it is written and when it is read.
 */
import { demand, isObject } from '../guard.js';
import { eventData } from './accountability.js';
import { PATTERNS } from './rows.js';

export const STARTER = 'starter';
export const PROFILE_NAME = /^[a-z0-9-]{1,32}$/;

const VERSION = 1;
// `turn`: it was drawn, which uses its turn. `kept`: it went on with work it had already started.
const REASONS = ['turn', 'kept'];
const FIELDS = ['version', 'workflowRunId', 'rotation', 'reason', 'agent'];
const WORD = /^[a-z][a-z0-9-]{0,31}$/;
const AGENT = {
  name: value => PROFILE_NAME.test(value),
  // Only their form: the CLIs and efforts Crew knows change, and a past start stays what it was.
  provider: value => WORD.test(value),
  model: value => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value),
  effort: value => value === null || WORD.test(value),
};

function checkedStart(value, label) {
  const check = (condition, field) => demand(condition, `${label} ${field} is invalid`);
  check(isObject(value), 'detail');
  const { version, workflowRunId, rotation, reason, agent } = value;
  check(version === VERSION, 'version');
  check(workflowRunId === null || (typeof workflowRunId === 'string' && PATTERNS.uuid.test(workflowRunId)), 'workflowRunId');
  check(Number.isSafeInteger(rotation) && rotation >= 1, 'rotation');
  check(REASONS.includes(reason), 'reason');
  check(isObject(agent), 'agent');
  for (const [field, test] of Object.entries(AGENT)) check((typeof agent[field] === 'string' || agent[field] === null) && test(agent[field]), `agent.${field}`);
  demand(Object.keys(value).length === FIELDS.length && Object.keys(agent).length === Object.keys(AGENT).length, `${label} must have no other fields`);
  return { workflowRunId, rotation, reason, agent };
}

/** The detail of the event, for a profile entry as the agent. */
export function starterDetail({ workflowRunId, rotation, reason, agent: { name, provider, model, effort } }) {
  const value = { version: VERSION, workflowRunId, rotation, reason, agent: { name, provider, model, effort } };
  checkedStart(value, STARTER);
  return JSON.stringify(value);
}

export function checkedStarter(event) {
  const label = `events row ${event.id}: ${STARTER}`;
  demand(event.actor === 'service', `${label} actor is invalid`);
  demand(PROFILE_NAME.test(event.subject), `${label} subject is invalid`);
  return { id: event.id, runId: event.run_id, at: event.at, profile: event.subject, ...checkedStart(eventData(event), label) };
}
