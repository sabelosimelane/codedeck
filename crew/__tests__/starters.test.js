/** Whose turn it is to start a run: everyone once per rotation, in random order. Agents are invented. */
import { describe, expect, it } from 'vitest';
import { agentKey, drawStarter, nextStarters, startingWith } from '../src/starters.js';

const agent = (name, provider = 'claude', model = `model-${name}`, effort = 'medium') => ({ name, provider, model, effort, count: 1 });
const three = [agent('ash'), agent('birch', 'codex'), agent('cedar', 'opencode')];

/** The same numbers for the same seed, spread over 0 to 1. */
function seeded(seed) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}
/** Draws `count` starts in a row, each from what the ones before it left. */
function drawn(members, count, random, turns = []) {
  const all = [...turns];
  for (let i = 0; i < count; i += 1) {
    const { rotation, agent: chosen } = drawStarter({ members, turns: all, random });
    all.push({ rotation, agent: chosen });
  }
  return all.slice(turns.length);
}
const names = starts => starts.map(start => start.agent.name);

describe('who starts', () => {
  it.each([[0, 'ash'], [0.34, 'birch'], [0.999, 'cedar']])('is drawn from everyone the first time (%s)', (number, name) => {
    expect(drawStarter({ members: three, turns: [], random: () => number })).toEqual({ rotation: 1, agent: three.find(one => one.name === name) });
  });

  it('starts everyone once before anyone starts again, whatever is drawn', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const starts = drawn(three, 30, seeded(seed));
      for (let rotation = 1; rotation <= 10; rotation += 1) {
        const led = starts.filter(start => start.rotation === rotation);
        expect(names(led).sort()).toEqual(['ash', 'birch', 'cedar']);
      }
      expect(starts.map(start => start.rotation)).toEqual([...starts].map((_, index) => Math.floor(index / 3) + 1));
    }
  });

  it('never has the same agent start twice in a row while there is another', () => {
    for (const members of [three, three.slice(0, 2)]) {
      for (let seed = 1; seed <= 200; seed += 1) {
        const starts = names(drawn(members, 24, seeded(seed)));
        expect(starts.filter((name, index) => name === starts[index - 1])).toEqual([]);
      }
    }
  });

  it('gives no place in the list an advantage', () => {
    const first = { ash: 0, birch: 0, cedar: 0 };
    const random = seeded(7);
    for (let i = 0; i < 3_000; i += 1) first[drawStarter({ members: three, turns: [], random }).agent.name] += 1;
    for (const count of Object.values(first)) expect(count).toBeGreaterThan(900);
  });

  it('mixes the order anew in each rotation', () => {
    const starts = drawn(three, 60, seeded(3));
    const orders = new Set(Array.from({ length: 20 }, (_, index) => names(starts.slice(index * 3, index * 3 + 3)).join()));
    expect(orders.size).toBeGreaterThan(3);
  });

  it('goes on with the only agent, counting its rotations', () => {
    expect(drawn([three[0]], 3, () => 0.5)).toEqual([1, 2, 3].map(rotation => ({ rotation, agent: three[0] })));
  });

  it('gives an agent that takes the place of another its turn in the same rotation, under any name', () => {
    const turns = [{ rotation: 4, agent: three[0] }, { rotation: 4, agent: three[1] }, { rotation: 4, agent: three[2] }];
    const replaced = [{ ...three[0], model: 'model-new' }, three[1], three[2]];
    expect(drawStarter({ members: replaced, turns, random: () => 0.9 })).toEqual({ rotation: 4, agent: replaced[0] });
    // More effort makes it another agent as well: what it did before says little about it now.
    const raised = [three[0], { ...three[1], effort: 'high' }, three[2]];
    expect(drawStarter({ members: raised, turns, random: () => 0.9 })).toEqual({ rotation: 4, agent: raised[1] });
    // A new name for the same agent changes nothing.
    const renamed = [{ ...three[0], name: 'elm' }, three[1], three[2]];
    expect(drawStarter({ members: renamed, turns, random: () => 0 })).toEqual({ rotation: 5, agent: renamed[0] });
  });

  it('passes over the turns of an agent that is no longer listed', () => {
    const turns = [{ rotation: 2, agent: three[0] }, { rotation: 2, agent: agent('gone') }];
    expect(names(drawn([three[0], three[1]], 1, () => 0, turns))).toEqual(['birch']);
  });

  it('counts an agent listed twice once', () => {
    const twice = [three[0], { ...three[0], name: 'ash-two' }, three[1]];
    expect(names(drawn(twice, 4, () => 0))).toEqual(['ash', 'birch', 'ash', 'birch']);
  });

  it('says who can start next, and in which rotation', () => {
    expect(nextStarters({ members: three, turns: [] })).toEqual({ rotation: 1, agents: three });
    expect(nextStarters({ members: three, turns: [{ rotation: 1, agent: three[1] }] })).toEqual({ rotation: 1, agents: [three[0], three[2]] });
    const all = [2, 0, 1].map(index => ({ rotation: 1, agent: three[index] }));
    expect(nextStarters({ members: three, turns: all })).toEqual({ rotation: 2, agents: [three[0], three[2]] });
  });

  it('tells agents apart by CLI, model and effort', () => {
    expect(agentKey(three[0])).toBe(agentKey({ ...three[0], name: 'elm', count: 3 }));
    for (const change of [{ provider: 'codex' }, { model: 'model-other' }, { effort: 'high' }, { effort: null }]) {
      expect(agentKey({ ...three[0], ...change })).not.toBe(agentKey(three[0]));
    }
  });

  it.each([
    ['members', { members: [] }], ['members', { members: null }], ['turns', { turns: null }], ['random', { random: 0.5 }],
    ['random', { random: () => 1 }], ['random', { random: () => -0.1 }], ['random', { random: () => Number.NaN }], ['random', { random: () => '0' }],
  ])('refuses invalid %s (%j)', (field, change) => {
    expect(() => drawStarter({ members: three, turns: [], random: () => 0, ...change })).toThrow(new RegExp(`drawStarter: ${field}|nextStarters: ${field}`));
  });
});

describe('the list of a run', () => {
  const profile = { staffing: 'self', members: three, reporter: 'ash' };

  it('begins with whoever starts, and goes round from there', () => {
    expect(startingWith(profile, three[0])).toEqual(profile);
    expect(startingWith(profile, three[1])).toEqual({ ...profile, members: [three[1], three[2], three[0]] });
    expect(startingWith(profile, three[2])).toEqual({ ...profile, members: [three[2], three[0], three[1]] });
    expect(profile.members).toEqual(three);
  });

  it('finds that agent under a new name, and with another effort under the same one', () => {
    const renamed = { ...profile, members: [three[0], { ...three[1], name: 'elm' }, three[2]] };
    expect(startingWith(renamed, three[1]).members[0]).toEqual(renamed.members[1]);
    const raised = { ...profile, members: [three[0], { ...three[1], effort: 'high' }, three[2]] };
    expect(startingWith(raised, three[1]).members[0]).toEqual(raised.members[1]);
    // The name was given to another agent: the agent itself goes before the name.
    const swapped = { ...profile, members: [{ ...three[1], name: 'ash' }, { ...three[0], name: 'birch' }, three[2]] };
    expect(startingWith(swapped, three[1]).members[0]).toEqual(swapped.members[0]);
  });

  it('stays as it was saved when that agent is no longer in it', () => {
    expect(startingWith(profile, agent('gone'))).toEqual(profile);
  });

  it.each([['profile', [null, three[0]]], ['profile', [{ members: null }, three[0]]], ['agent', [profile, null]], ['agent', [profile, 'ash']]])('refuses an invalid %s', (field, given) => {
    expect(() => startingWith(...given)).toThrow(new RegExp(`startingWith: ${field}`));
  });
});
