/**
 * Who starts a run: the agents of a profile take turns, in random order. Everyone starts once in a
 * rotation before anyone starts again. Rules only; the board records each turn.
 */
import { demand, isObject } from './guard.js';

/** An agent is a CLI, a model and an effort. A profile entry given another of them is another agent, whatever it is called. */
export const agentKey = ({ provider, model, effort }) => JSON.stringify([provider, model, effort]);

/**
 * Those one of whom starts next, and in which rotation. `turns` are the earlier ones, oldest first.
 * Once everyone has had a turn the next rotation begins, and whoever started last is not first in it.
 */
export function nextStarters({ members, turns }) {
  demand(Array.isArray(members) && members.length > 0 && members.every(isObject), 'nextStarters: members must list at least one agent');
  demand(Array.isArray(turns), 'nextStarters: turns must be a list');
  const agents = [...new Map(members.toReversed().map(member => [agentKey(member), member])).values()].toReversed();
  if (turns.length === 0) return { rotation: 1, agents };
  const { rotation, agent: last } = turns.at(-1);
  const had = new Set(turns.filter(turn => turn.rotation === rotation).map(turn => agentKey(turn.agent)));
  const left = agents.filter(agent => !had.has(agentKey(agent)));
  if (left.length > 0) return { rotation, agents: left };
  const others = agents.filter(agent => agentKey(agent) !== agentKey(last));
  return { rotation: rotation + 1, agents: others.length > 0 ? others : agents };
}

/** One of them, drawn. `random` gives a number from 0 up to, not including, 1. */
export function drawStarter({ members, turns, random }) {
  demand(typeof random === 'function', 'drawStarter: random must be a function');
  const { rotation, agents } = nextStarters({ members, turns });
  const number = random();
  demand(typeof number === 'number' && number >= 0 && number < 1, 'drawStarter: random must give a number from 0 up to 1');
  return { rotation, agent: agents[Math.floor(number * agents.length)] };
}

/**
 * The profile as one run uses it: whoever starts comes first, the others follow in the saved order,
 * going round. Everything that staffs a run goes by that list. An agent that was renamed is still
 * that agent, and one given another effort under the same name goes on in its place.
 */
export function startingWith(profile, agent) {
  demand(isObject(profile) && Array.isArray(profile.members), 'startingWith: profile must list its members');
  demand(isObject(agent), 'startingWith: agent must be an entry of a profile');
  const place = matches => profile.members.findIndex(matches);
  const at = [place(member => agentKey(member) === agentKey(agent)), place(member => member.name === agent.name), 0].find(index => index >= 0);
  return { ...profile, members: [...profile.members.slice(at), ...profile.members.slice(0, at)] };
}
