/**
 * The agents of a crew profile take turns to start a run. This is what each has to show for the
 * runs it started, and when one is not holding its place. The advice changes nothing by itself:
 * the owner does, in Settings.
 */
import { checkedPage } from './crew-performance.mjs';
import { isDevelopmentProfileName, isUuid } from './pipeline-definitions.mjs';

/** How far back an agent is judged. */
export const STARTER_ROTATIONS = 10;
/** Checked runs needed of the agent, and of the others together, before anything is said about it. */
export const STARTER_MIN_RUNS = 5;
/** Its work is sent back this many times as often as that of the others... */
export const STARTER_TIMES = 2;
/** ...and at least this many times more in a run, so that twice almost nothing is not held against it. */
export const STARTER_MORE = 1;

const ADVICE = ['raise_effort', 'replace'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const counts = value => Array.isArray(value) && value.every(count);
const word = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
const effortOrNull = value => value === null || word(value);
const modelName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const sum = values => values.reduce((total, value) => total + value, 0);

/**
 * What to do about an agent whose work is sent back more than that of the others: give it more
 * effort, or, where the same model already started with less, put another in its place.
 * `sentBack` and `others` hold, for each checked run, how often it was sent back.
 */
export function starterAdvice({ sentBack, others, effort, efforts, startedWith }) {
  const check = (condition, field) => { if (!condition) throw new TypeError(`starter ${field} is invalid`); };
  check(counts(sentBack), 'sentBack');
  check(counts(others), 'others');
  check(Array.isArray(efforts) && efforts.every(word), 'efforts');
  check(effort === null || efforts.includes(effort), 'effort');
  check(Array.isArray(startedWith) && startedWith.every(effortOrNull), 'startedWith');

  const none = { advice: null, nextEffort: null };
  if (sentBack.length < STARTER_MIN_RUNS || others.length < STARTER_MIN_RUNS) return none;
  // Both averages times both numbers of runs, so that nothing is rounded.
  const own = sum(sentBack) * others.length;
  const theirs = sum(others) * sentBack.length;
  if (own < STARTER_TIMES * theirs || own - theirs < STARTER_MORE * sentBack.length * others.length) return none;

  // Null is the effort its CLI takes by itself, and counts as less than any that was chosen.
  const rank = value => efforts.indexOf(value);
  const triedLess = startedWith.some(one => (one === null || efforts.includes(one)) && rank(one) < rank(effort));
  if (triedLess || rank(effort) === efforts.length - 1) return { advice: 'replace', nextEffort: null };
  return { advice: 'raise_effort', nextEffort: effort === null ? null : efforts[rank(effort) + 1] };
}

/** What `codedeck-crew starters` answers for this request. */
export function validateCrewStarters(value, request) {
  const check = (condition, field) => { if (!condition) throw new Error(`Invalid crew starters ${field}`); };
  check(object(value), 'answer');
  const { asOf, profile, rotation } = value;
  check(timestamp(asOf), 'asOf');
  check(profile === request.profile, 'profile');
  check(count(rotation) && rotation >= 1, 'rotation');

  check(Array.isArray(value.agents) && value.agents.length > 0, 'agents');
  const agents = value.agents.map((agent, index) => {
    const at = `agents[${index}]`;
    check(object(agent), at);
    const { name, provider, model, effort, efforts, startedWith, waiting } = agent;
    check(isDevelopmentProfileName(name), `${at}.name`);
    check(word(provider), `${at}.provider`);
    check(modelName(model), `${at}.model`);
    check(Array.isArray(efforts) && efforts.every(word) && new Set(efforts).size === efforts.length, `${at}.efforts`);
    check(effort === null || efforts.includes(effort), `${at}.effort`);
    check(Array.isArray(startedWith) && startedWith.every(effortOrNull), `${at}.startedWith`);
    check(typeof waiting === 'boolean', `${at}.waiting`);
    return { name, provider, model, effort, efforts: [...efforts], startedWith: [...startedWith], waiting };
  });
  const names = new Set(agents.map(agent => agent.name));
  check(names.size === agents.length && agents.some(agent => agent.waiting), 'agents');

  check(Array.isArray(value.runs), 'runs');
  const runs = value.runs.map((run, index) => {
    const at = `runs[${index}]`;
    check(object(run), at);
    const { workflowRunId, agent, agentMs } = run;
    check(workflowRunId === null || isUuid(workflowRunId), `${at}.workflowRunId`);
    check(timestamp(run.at), `${at}.at`);
    check(count(run.rotation) && run.rotation >= 1 && run.rotation <= rotation, `${at}.rotation`);
    check(names.has(agent), `${at}.agent`);
    check(workflowRunId === null ? agentMs === null : count(agentMs), `${at}.agentMs`);
    return { workflowRunId, at: run.at, rotation: run.rotation, agent, agentMs };
  });
  const known = runs.map(run => run.workflowRunId).filter(id => id !== null);
  check(new Set(known).size === known.length, 'runs');
  return { asOf, profile, rotation, agents, runs };
}

function checkedRow(row, requireField) {
  const { name, provider, model, effort, waiting, started, sentBack, completed, agentMs, othersAverage, advice, nextEffort } = row;
  requireField(isDevelopmentProfileName(name), 'name');
  requireField(word(provider), 'provider');
  requireField(modelName(model), 'model');
  requireField(effortOrNull(effort), 'effort');
  requireField(typeof waiting === 'boolean', 'waiting');
  requireField(counts(sentBack), 'sentBack');
  requireField(count(started) && started >= sentBack.length, 'started');
  requireField(count(completed) && completed <= sentBack.length, 'completed');
  requireField(count(agentMs), 'agentMs');
  requireField(othersAverage === null || (Number.isFinite(othersAverage) && othersAverage >= 0), 'othersAverage');
  requireField(advice === null || ADVICE.includes(advice), 'advice');
  requireField(nextEffort === null || (advice === 'raise_effort' && word(nextEffort)), 'nextEffort');
  return { name, provider, model, effort, waiting, started, sentBack: [...sentBack], completed, agentMs, othersAverage, advice, nextEffort };
}

/** What `GET /api/crew-settings/starters` answers. */
export function validateStarterPage(value) {
  const { asOf, data, page } = checkedPage(value, checkedRow, row => row.name);
  const { profile, rotation } = value;
  if (!isDevelopmentProfileName(profile)) throw new Error('Invalid crew starters profile');
  if (!count(rotation) || rotation < 1) throw new Error('Invalid crew starters rotation');
  return { asOf, profile, rotation, data, page };
}
