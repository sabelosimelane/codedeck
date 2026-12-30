/**
 * The agents of a profile as they take turns to start, and the runs each of them started: what
 * CodeDeck judges them by. Read only.
 */
import { adapterOf } from './adapters/index.js';
import { readRows } from './board/rows.js';
import { checkedStarter, PROFILE_NAME, STARTER } from './board/starter-records.js';
import { turnsByRun } from './effort.js';
import { absolute, demand, integer, isObject } from './guard.js';
import { readStore, turnMetrics } from './performance.js';
import { profileSettings } from './profiles.js';
import { agentKey, nextStarters } from './starters.js';

function checkQuery(home, query) {
  absolute(home, 'starters home');
  demand(isObject(query), 'starters query must be an object');
  const { profile, rotations } = query;
  demand(typeof profile === 'string' && PROFILE_NAME.test(profile), 'starters profile must be the name of a profile');
  integer(rotations, 'starters rotations', 1, 100);
  demand(Object.keys(query).length === 2, 'starters query must have no other fields');
}

/** The time all members together spent on a workflow run. */
function agentTime(db, workflowRunId) {
  const turns = [...turnsByRun(db, { crewRunId: null, workflowRunId })].flatMap(crew => crew.turns)
    .filter(({ origin }) => origin.workflowRunId === workflowRunId);
  return turnMetrics(turns.map(({ turn }) => turn)).effortMs;
}

/** One row for each run that one agent of the profile started. What two of them started says nothing about either. */
function runsOf(db, starts, agents, rotations) {
  const last = starts.at(-1)?.rotation ?? 0;
  const byRun = Map.groupBy(starts, start => start.workflowRunId ?? start.id);
  const rows = [];
  for (const [first, ...more] of byRun.values()) {
    if (first.rotation <= last - rotations || more.some(one => agentKey(one.agent) !== agentKey(first.agent))) continue;
    const agent = agents.find(one => agentKey(one) === agentKey(first.agent));
    if (!agent) continue;
    const { workflowRunId, at, rotation } = first;
    rows.push({ workflowRunId, at, rotation, agent: agent.name, agentMs: workflowRunId === null ? null : agentTime(db, workflowRunId) });
  }
  return rows;
}

export function startersPage(home, query) {
  checkQuery(home, query);
  const { profile: name, rotations } = query;
  const profiles = profileSettings(home)?.profiles ?? {};
  if (!Object.hasOwn(profiles, name)) return { refused: 'unknown', problems: [`There is no crew profile ${name}.`] };
  const { members } = profiles[name];
  return readStore(home, db => {
    const starts = db === null ? [] : readRows(db, 'events', { kind: STARTER, subject: name }).map(checkedStarter);
    const turns = starts.filter(start => start.reason === 'turn');
    const next = nextStarters({ members, turns });
    const agents = members.filter((member, index) => members.findIndex(one => agentKey(one) === agentKey(member)) === index);
    return {
      asOf: new Date().toISOString(), profile: name, rotation: next.rotation,
      agents: agents.map(({ name: called, provider, model, effort }) => ({
        name: called, provider, model, effort, efforts: [...adapterOf(provider).efforts],
        startedWith: [...new Set(starts.filter(({ agent }) => agent.provider === provider && agent.model === model).map(({ agent }) => agent.effort))],
        waiting: next.agents.some(one => agentKey(one) === agentKey({ provider, model, effort })),
      })),
      runs: runsOf(db, starts, agents, rotations),
    };
  });
}
