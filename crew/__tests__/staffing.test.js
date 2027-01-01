/** `fixed` staffing (Spec §9.4) and what follows a turn (§9.5), as pure decisions. */
import { describe, expect, it } from 'vitest';
import { parallelWork, claimableOf, configFor, newMemberWanted, slotsOf, turnsToGive, takeoverAt } from '../src/staffing.js';

const member = (id, status = 'idle') => ({ id, status });
const piece = (id, more = {}) => ({ id, status: 'open', depends_on: [], paths: [`src/${id}/`], claimed_by: null, ...more });
const limits = { active: 3, total: 4 };
const slots = [{ name: 'builder', provider: 'claude' }, { name: 'builder', provider: 'claude' }, { name: 'second', provider: 'codex' }];
const wanted = given => newMemberWanted({ members: [], pieces: [], sharedPaths: [], limits, slots, remaining: true, ...given });

describe('slots', () => {
  it('are the members of the profile in order, each as often as its count', () => {
    const builder = { name: 'builder', count: 2 };
    const second = { name: 'second', count: 1 };
    expect(slotsOf({ members: [builder, second] })).toEqual([builder, builder, second]);
  });
});

describe('claimable pieces', () => {
  it('are open, with merged dependencies and paths no held piece overlaps', () => {
    const pieces = [
      piece('P1', { status: 'claimed', claimed_by: 'm1', paths: ['src/a/'] }),
      piece('P2', { paths: ['src/a/x.js'] }),
      piece('P3', { depends_on: ['P1'] }),
      piece('P4', { depends_on: ['P5'] }),
      piece('P5', { status: 'merged' }),
      piece('P6', { paths: ['package.json', 'src/b/'] }),
      piece('P7', { status: 'stuck' }),
    ];
    expect(claimableOf(pieces, ['package.json']).map(one => one.id)).toEqual(['P4', 'P6']);
  });
});

describe('fixed staffing', () => {
  it('starts with one member', () => {
    expect(wanted({ pieces: [piece('P0', { paths: ['./'] })] })).toBe(slots[0]);
    expect(wanted({ members: [member('m1')], pieces: [piece('P0', { paths: ['./'] })] })).toBeNull();
  });

  it('adds the next when more pieces are claimable than there are members without a piece', () => {
    const pieces = [piece('P1'), piece('P2')];
    expect(wanted({ members: [member('m1')], pieces })).toBe(slots[1]);
    expect(wanted({ members: [member('m1'), member('m2')], pieces })).toBeNull();
    const held = [piece('P1', { status: 'claimed', claimed_by: 'm1' }), piece('P2')];
    expect(wanted({ members: [member('m1', 'working')], pieces: held })).toBe(slots[1]);
  });

  it('does not count pieces that can only be built one after another', () => {
    expect(wanted({ members: [member('m1')], pieces: [piece('P1', { paths: ['src/'] }), piece('P2', { paths: ['src/a/'] })] })).toBeNull();
  });

  it('stays at one for a split of one piece', () => {
    expect(wanted({ members: [member('m1')], pieces: [piece('P1')] })).toBeNull();
    expect(wanted({ members: [member('m1')], pieces: [piece('P1', { status: 'claimed', claimed_by: 'm1' })] })).toBeNull();
  });

  it('keeps to the limit of active members, the total and the profile', () => {
    const pieces = [1, 2, 3, 4, 5].map(n => piece(`P${n}`));
    const two = [member('m1'), member('m2')];
    expect(wanted({ members: two, pieces })).toBe(slots[2]);
    expect(wanted({ members: two, pieces, limits: { active: 2, total: 4 } })).toBeNull();
    expect(wanted({ members: [...two, member('m3')], pieces, limits: { active: 4, total: 4 } })).toBeNull();
    expect(wanted({ members: two, pieces, limits: { active: 2, total: 2 } })).toBeNull();
  });

  it('replaces a failed member with the next one, and counts it towards the total', () => {
    const pieces = [piece('P1')];
    expect(wanted({ members: [member('m1', 'failed')], pieces })).toBe(slots[1]);
    expect(wanted({ members: [member('m1', 'failed')], pieces, limits: { active: 1, total: 1 } })).toBeNull();
  });

  it('starts someone for work left when nobody is active', () => {
    expect(wanted({ members: [member('m1', 'failed')], pieces: [] })).toBe(slots[1]);
    expect(wanted({ members: [member('m1', 'failed')], pieces: [], remaining: false })).toBeNull();
  });

  it('adds nobody of a provider that has reached its usage limit, and counts no resting member as free', () => {
    const pieces = [piece('P1')];
    expect(wanted({ members: [member('m1')], pieces, resting: new Set(['m1']), restingProviders: new Set(['claude']) })).toBeNull();
    expect(wanted({ members: [member('m1'), member('m2')], pieces: [piece('P1'), piece('P2'), piece('P3')], resting: new Set(['m1']) })).toBe(slots[2]);
  });
});

const give = given => turnsToGive({
  members: [], pieces: [], sharedPaths: [], unread: new Set(), asking: new Set(), uncovered: 0, running: new Set(), resting: new Set(), ...given,
});

describe('what follows a turn', () => {
  const held = [piece('P1', { status: 'claimed', claimed_by: 'm1' })];

  it('holds a piece: another turn', () => {
    expect(give({ members: [member('m1')], pieces: held })).toEqual(['m1']);
  });

  it('holds nothing and a piece is claimable: another turn', () => {
    expect(give({ members: [member('m1')], pieces: [piece('P1')] })).toEqual(['m1']);
  });

  it('holds nothing and nothing is claimable: waits', () => {
    expect(give({ members: [member('m1'), member('m2')], pieces: held })).toEqual(['m1']);
    expect(give({ members: [member('m1')], pieces: [piece('P1', { depends_on: ['P2'] }), piece('P2', { status: 'stuck' })] })).toEqual([]);
  });

  it('every unit done and no piece open: everyone waits', () => {
    expect(give({ members: [member('m1'), member('m2')], pieces: [piece('P1', { status: 'merged' })] })).toEqual([]);
  });

  it('a message wakes a waiting member', () => {
    expect(give({ members: [member('m1'), member('m2', 'waiting')], pieces: held, unread: new Set(['m2']) })).toEqual(['m1', 'm2']);
  });

  it('a piece that becomes claimable wakes as many waiting members as there are such pieces', () => {
    const members = [member('m1', 'waiting'), member('m2', 'waiting'), member('m3', 'waiting')];
    expect(give({ members, pieces: [piece('P1'), piece('P2')] })).toEqual(['m1', 'm2']);
  });

  it('leaves a piece to a member whose turn is running and holds none', () => {
    const members = [member('m1', 'working'), member('m2', 'waiting')];
    expect(give({ members, pieces: [piece('P1')], running: new Set(['m1']) })).toEqual([]);
    expect(give({ members, pieces: [piece('P1'), piece('P2')], running: new Set(['m1']) })).toEqual(['m2']);
  });

  it('gives one member a turn for a unit no piece covers', () => {
    const members = [member('m1', 'waiting'), member('m2', 'waiting')];
    expect(give({ members, uncovered: 1 })).toEqual(['m1']);
  });

  it('gives no turn to a failed or resting member, nor to a holder that waits for the owner', () => {
    expect(give({ members: [member('m1', 'failed')], pieces: [piece('P1')] })).toEqual([]);
    expect(give({ members: [member('m1')], pieces: held, resting: new Set(['m1']) })).toEqual([]);
    expect(give({ members: [member('m1')], pieces: held, asking: new Set(['m1']) })).toEqual([]);
    expect(give({ members: [member('m1')], pieces: [piece('P1')], asking: new Set(['m1']) })).toEqual(['m1']);
  });
});

describe('who is started under self staffing', () => {
  const profile = { staffing: 'self', members: [{ name: 'lead', provider: 'claude', count: 3 }, { name: 'other', provider: 'codex', count: 1 }] };
  const wanted = (more = {}) => newMemberWanted({
    staffing: 'self', members: [], pieces: [], sharedPaths: [], limits: { active: 2, total: 3 }, slots: slotsOf(profile), started: 0, remaining: true, ...more,
  });

  it('starts one member of the first configuration, whatever its count', () => {
    expect(slotsOf(profile)).toEqual([profile.members[0]]);
    expect(wanted()).toBe(profile.members[0]);
  });

  it('adds none while a member is active: members decide', () => {
    const pieces = [{ id: 'P1', status: 'open', depends_on: [], paths: ['a/'] }, { id: 'P2', status: 'open', depends_on: [], paths: ['b/'] }];
    expect(wanted({ members: [{ id: 'm1', status: 'waiting' }], pieces, started: 1 })).toBeNull();
  });

  it('replaces the last member while the limits allow, and not beyond them', () => {
    const members = [{ id: 'm1', status: 'failed' }];
    expect(wanted({ members, started: 1 })).toBe(profile.members[0]);
    expect(wanted({ members, started: 3 })).toBeNull();
    expect(wanted({ members, started: 1, remaining: false })).toBeNull();
    expect(wanted({ members, started: 1, restingProviders: new Set(['claude']) })).toBeNull();
  });
});

describe('a member in a new round', () => {
  const builder = { name: 'builder', count: 1, model: 'sonnet' };
  const second = { name: 'second', count: 1, model: 'haiku' };
  const profile = { staffing: 'fixed', members: [builder, second], reporter: 'second' };

  it('takes under fixed the entry of its place, so that every count holds', () => {
    expect(configFor({ id: 'm1', config: { name: 'second' } }, profile)).toBe(builder);
    expect(configFor({ id: 'm2', config: { name: 'gone' } }, profile)).toBe(second);
    expect(configFor({ id: 'm9', config: { name: 'second' } }, profile)).toBe(second);
    expect(configFor({ id: 'm9', config: { name: 'gone' } }, profile)).toBe(builder);
    expect(configFor({ id: 'reporter', config: { name: 'builder' } }, profile)).toBe(second);
  });

  it('takes under self the entry of its name, or else the first', () => {
    const self = { ...profile, staffing: 'self' };
    expect(configFor({ id: 'm1', config: { name: 'second' } }, self)).toBe(second);
    expect(configFor({ id: 'm2', config: { name: 'gone' } }, self)).toBe(builder);
  });
});

describe('automatic Develop with agents planning the split', () => {
  const pool = [slots[0], slots[2]];
  const limits = { active: 6, total: 6 };
  const team = n => Array.from({ length: n }, (_, index) => member('m' + (index + 1)));
  const ready = n => Array.from({ length: n }, (_, index) => piece('P' + (index + 1)));
  const auto = (n, pieces, more = {}) => wanted({
    paired: true, staffing: 'self', slots: pool, started: n, members: team(n), limits, pieces, ...more,
  });

  it('fills the third ready assignment while two developers hold their own files', () => {
    const pieces = [
      piece('P12', { status: 'claimed', claimed_by: 'm2' }),
      piece('P13', { status: 'claimed', claimed_by: 'm1' }),
      piece('P14'), piece('P15', { depends_on: ['P12', 'P13', 'P14'] }),
    ];
    expect(auto(2, pieces)).toBe(pool[0]);
    expect(auto(3, pieces)).toBeNull();
    expect(auto(2, pieces.slice(0, 2).concat(pieces[3]))).toBeNull();
    expect(auto(2, pieces, { restingProviders: new Set(['claude']) })).toBe(pool[1]);
    expect(auto(2, pieces, { restingProviders: new Set(['claude', 'codex']) })).toBeNull();
  });

  it('rotates the configured models, reuses free members, and respects both limits', () => {
    for (let n = 0; n < 6; n++) expect(auto(n, ready(7))).toBe(pool[n % 2]);
    expect(auto(6, ready(7))).toBeNull();
    expect(auto(3, ready(7), { started: 6 })).toBeNull();
    expect(auto(3, ready(7), { limits: { active: 3, total: 6 } })).toBeNull();
    expect(auto(2, ready(2))).toBeNull();
    expect(auto(2, ready(3), { members: [...team(2), member('m3', 'preparing')] })).toBeNull();
    expect(auto(2, ready(3), { members: [...team(2), member('reporter')] })).toBe(pool[0]);
  });

  it('selects the largest ready group even when a broad first assignment would serialize it', () => {
    const pieces = [piece('wide', { paths: ['src/'] }), ...ready(3), piece('blocked', { depends_on: ['P1'] })];
    expect(auto(2, pieces)).toBe(pool[0]);
    expect(parallelWork(pieces, [], 6).map(one => one.id)).toEqual(['P1', 'P2', 'P3']);
    expect(parallelWork(ready(7), [], 6)).toEqual(ready(6));
    const merging = piece('held', { paths: ['src/P2/x'], status: 'merging', claimed_by: 'm1' });
    expect(parallelWork([...pieces, merging], [], 6).map(one => one.id)).toEqual(['P1', 'P3']);
  });
});

describe('development ahead of a merge dependency', () => {
  const browser = piece('P21', { merge_after: ['P20'] });
  const integration = piece('P20', { depends_on: ['P18', 'P19'] });
  const initial = [piece('P18'), piece('P19'), integration, browser];
  const selected = (pieces, capacity) => parallelWork(pieces, [], capacity).map(p => p.id);

  it('starts the browser test before integration, parks it after one turn, then wakes the same developer', () => {
    expect(selected(initial, 6)).toEqual(['P18', 'P19', 'P21']);
    const held = { ...browser, status: 'claimed', claimed_by: 'm3', turns_used: 0 };
    const turns = () => give({ pieces: [integration, held], members: [member('m3')] });
    expect(turns()).toEqual(['m3']);
    held.turns_used++;
    expect(turns()).toEqual([]);
    expect(give({ pieces: [{ ...integration, status: 'merged' }, held], members: [member('m3')] })).toEqual(['m3']);
  });

  it('leaves capacity for the prerequisite even when tests are listed first', () => {
    const tests = ['P1', 'P2', 'P3'].map(id => piece(id, { merge_after: ['P4'] }));
    expect(selected([...tests, piece('P4')], 2)).toEqual(['P4', 'P1']);
    expect(selected([{ ...tests[0], status: 'claimed', claimed_by: 'm1' }, ...tests.slice(1), piece('P4')], 2)).toEqual(['P4']);
    expect(selected([...tests, piece('P4')], 1)).toEqual(['P4']);
  });

  it('cannot reserve files needed by a transitive prerequisite or create a mutual lock', () => {
    expect(selected([piece('P18'), piece('P19'), integration, { ...browser, paths: ['src/P18/'] }], 6)).toEqual(['P18','P19']);
    expect(selected([piece('P18'), piece('P19'), integration, { ...browser, paths: ['src/P20/'] }], 6)).toEqual(['P18','P19']);
    const a = piece('P1', { merge_after: ['P3'], paths: ['a'] });
    const b = piece('P2', { merge_after: ['P4'], paths: ['b'] });
    const result = selected([a, b, piece('P3', { paths: ['b'], depends_on: ['P5'] }), piece('P4', { paths: ['a'], depends_on: ['P5'] }), piece('P5')], 4);
    expect(result).toEqual(['P5','P1']);
  });
});

it('parks a developer even if the plan has uncovered work', () => {
  const held = piece('P2', { status: 'claimed', claimed_by: 'm1', turns_used: 1, merge_after: ['P1'] });
  expect(give({ pieces: [piece('P1'), held], members: [member('m1')], uncovered: 1 })).toEqual([]);
});

it('respects a one-turn budget when early development would require a second turn', () => {
  const tasks = [piece('P1'), piece('P2', { merge_after: ['P1'] })];
  expect(parallelWork(tasks, [], 2, 1).map(p => p.id)).toEqual(['P1']);
  tasks[0].status = 'merged';
  expect(parallelWork(tasks, [], 2, 1).map(p => p.id)).toEqual(['P2']);
});

describe('who takes over from a builder at its usage limit', () => {
  const agents = [{ name: 'first', provider: 'agy' }, { name: 'second', provider: 'agy' }, { name: 'third', provider: 'claude' }];
  const rests = (...given) => new Map(given.map(([id, until, provider = 'agy']) => [id, { until, provider }]));
  const takes = given => takeoverAt({ members: [member('m1', 'waiting')], agents, limits: { active: 1, total: 2 }, started: 1, resting: rests(['m1', 10]), ...given });

  it('is the first agent of a provider without a limit', () => {
    expect(takes()).toEqual({ leaves: 'm1', config: agents[2] });
  });

  it('is nobody when every provider is at its limit or the round has no place left', () => {
    expect(takes({ agents: agents.slice(0, 2) })).toBeNull();
    expect(takes({ started: 2 })).toBeNull();
  });

  it('is a colleague that can go on, without a new member', () => {
    const members = [member('m1', 'waiting'), member('m2')];
    expect(takes({ members })).toEqual({ leaves: 'm1', config: null });
    expect(takes({ members, started: 2, agents: agents.slice(0, 2) })).toEqual({ leaves: 'm1', config: null });
  });

  it('relieves the one that waits longest, and only builders that are still in the crew', () => {
    const members = [member('m1', 'waiting'), member('m2', 'waiting'), member('m3', 'retired')];
    expect(takes({ members, resting: rests(['m1', 10], ['m2', 20], ['m3', 30]) })).toEqual({ leaves: 'm2', config: agents[2] });
    expect(takes({ members: [member('m1')], resting: rests(['m3', 30]) })).toBeNull();
    expect(takes({ members: [member('m1', 'failed')] })).toBeNull();
  });
});
