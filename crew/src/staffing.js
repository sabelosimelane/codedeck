/** Who is started and who gets a turn (Spec §9.4, §9.5): decisions only, over what the board holds. */
import { overlap } from './board/paths.js';
import { reporterConfigOf } from './profiles.js';

const GONE = ['retired', 'failed'];
const HELD = ['claimed', 'merging'];
const REPORTER = 'reporter';

/** The members of a profile in the order they are started, each as often as its count. */
// Manual `self` runs start one member and allow recruitment (§13).
export const slotsOf = profile => (profile.staffing === 'self' ? [profile.members[0]] : profile.members.flatMap(member => Array(member.count).fill(member)));

/** What a member of an earlier round is now: under `fixed` the entry of its place, so that every count holds; under `self` the one of its name. */
export function configFor(member, profile, place = Number(member.id.slice(1)) - 1) {
  const named = name => profile.members.find(one => one.name === name);
  if (member.id === REPORTER) return reporterConfigOf(profile);
  if (profile.staffing === 'self') return named(member.config.name) ?? profile.members[0];
  return slotsOf(profile)[place] ?? named(member.config.name) ?? profile.members[0];
}

/** Who sits at a place when a crew run is staffed anew: the line-up in its order, going round. */
export function standingAt(profile, place) {
  const line = profile.staffing === 'self' ? profile.members : slotsOf(profile);
  return line[place % line.length];
}

export const pendingMerges = ({ merge_after = [] }, pieces) =>
  merge_after.filter(id => !pieces.some(other => other.id === id && other.status === 'merged'));

/** A developer keeps their files until merge. Simulate freeing those reservations in
 * dependency order. One free developer can run the remaining prerequisites serially,
 * but a cycle of file locks (even through a later integration task) cannot clear. */
export function reservationCheck(pieces, sharedPaths, capacity) {
  const byId = new Map(pieces.map(piece => [piece.id, piece]));
  const waiting = pieces.filter(piece => HELD.includes(piece.status) && pendingMerges(piece, pieces).length);
  const ancestors = new Map();
  function needs(piece) {
    if (!ancestors.has(piece)) {
      const required = new Set();
      function visit(id) {
        const task = byId.get(id);
        if (task.status === 'merged' || required.has(task)) return;
        required.add(task);
        task.depends_on.forEach(visit);
        task.merge_after?.forEach(visit);
      }
      piece.merge_after.forEach(visit);
      ancestors.set(piece, [...required]);
    }
    return ancestors.get(piece);
  }
  return extra => {
    const held = waiting.concat(extra);
    if (held.length >= capacity) return false;
    while (held.length) {
      const free = held.findIndex(piece => !needs(piece).some(task =>
        held.some(other => other === task || overlap(task.paths, other.paths, sharedPaths))));
      if (free < 0) return false;
      held.splice(free, 1);
    }
    return true;
  };
}

/** Open, with every development dependency merged, and on no path a held piece is on: what a claim would accept.
 * A piece whose repair is blocked, or whose next attempt the crew assigns itself, is nobody's to claim. */
export function claimableOf(pieces, sharedPaths) {
  const held = pieces.filter(piece => !piece.investigation && HELD.includes(piece.status));
  return pieces.filter(piece => piece.status === 'open' && !piece.held && !piece.reserved
    && piece.depends_on.every(id => pieces.find(other => other.id === id)?.status === 'merged')
    && (piece.investigation || !held.some(other => overlap(piece.paths, other.paths, sharedPaths))));
}

/** Choose the largest compatible set up to capacity, preferring earlier tasks on ties.
 * A greedy prefix can lock a directory that several independent tasks need. The board
 * limits a plan to 30 pieces and the profile bounds search depth to 8 developers. */
export function parallelWork(pieces, sharedPaths, capacity, turnsPerPiece = Infinity) {
  const ready = claimableOf(pieces, sharedPaths);
  const deferred = new Set(ready.filter(piece => pendingMerges(piece, pieces).length));
  // Break ties in favour of work that can unblock other developers.
  ready.sort((a, b) => Number(deferred.has(a)) - Number(deferred.has(b)));
  const safe = reservationCheck(pieces, sharedPaths, capacity);
  const waiting = pieces.filter(piece => HELD.includes(piece.status) && pendingMerges(piece, pieces).length).length;
  const earlySlots = turnsPerPiece === 1 ? 0 : Math.max(0, capacity - waiting - 1);
  const target = Math.min(capacity, ready.length - deferred.size + earlySlots);
  const reserved = [];
  const conflicts = new Map();
  const selected = [];
  let best = [];
  function visit(candidates) {
    for (let i = 0; i < candidates.length; i++) {
      if (best.length === target || selected.length + candidates.length - i <= best.length) return;
      const piece = candidates[i];
      if (deferred.has(piece)) {
        if (reserved.length >= earlySlots) return;
        if (!safe([...reserved, piece])) continue;
        reserved.push(piece);
      }
      selected.push(piece);
      if (selected.length > best.length) best = [...selected];
      if (best.length < target) {
        if (!conflicts.has(piece)) {
          conflicts.set(piece, new Set(ready.filter(other => overlap(piece.paths, other.paths, sharedPaths))));
        }
        visit(candidates.slice(i + 1).filter(other => !conflicts.get(piece).has(other)));
      }
      selected.pop();
      if (deferred.has(piece)) reserved.pop();
    }
  }
  visit(ready);
  return best;
}

/** How many of the claimable pieces can be built at the same time: the work there is for members. */
const separate = (pieces, sharedPaths) => apart(claimableOf(pieces, sharedPaths).filter(one => !one.takers), sharedPaths);
function apart(claimable, sharedPaths) {
  const taken = [];
  for (const piece of claimable) if (!taken.some(other => overlap(piece.paths, other.paths, sharedPaths))) taken.push(piece);
  return taken.length;
}

const builders = members => members.filter(member => member.id !== REPORTER);
const holds = (pieces, id) => pieces.some(piece => piece.claimed_by === id);

/**
 * The slot to start next, or null: when more pieces are claimable than there are members without a
 * piece, or the minimum is unmet, subject to both limits. Manual self staffing
 * leaves additional recruitment to the members.
 */
export function newMemberWanted({
  staffing = 'fixed', started, members, pieces, sharedPaths, limits, slots, remaining, resting = new Set(), restingProviders = new Set(),
  paired = false, ready,
}) {
  // One retired under `self` in an earlier round leaves its place to another.
  const all = builders(members).filter(member => staffing === 'self' || member.status !== 'retired');
  const active = all.filter(member => !GONE.includes(member.status));
  const self = staffing === 'self';
  // Automatic self staffing cycles the configured models, skipping providers on cooldown.
  const pool = self && paired ? slots.filter(slot => !restingProviders.has(slot.provider)) : slots;
  const next = self ? pool[paired && pool.length ? active.length % pool.length : 0] : slots[all.length];
  const count = self ? started : all.length;
  if (!next || count >= limits.total || active.length >= limits.active || restingProviders.has(next.provider)) return null;
  if (active.length < (paired ? 2 : 1)) return remaining ? next : null;
  if (self && !paired) return null;
  const free = active.filter(member => !resting.has(member.id) && !holds(pieces, member.id));
  const demand = paired ? (ready ?? parallelWork(pieces, sharedPaths, limits.active, limits.turnsPerPiece)).length : separate(pieces, sharedPaths);
  return demand > free.length ? next : null;
}

/**
 * Who relieves a builder when nobody of an adaptive crew has a turn to take and some wait at a usage
 * limit (Spec §11.4). `leaves` waits longest. `config` is the first agent whose provider has no limit,
 * or null when a colleague can go on. Null when nobody can take over: then the crew waits.
 */
export function takeoverAt({ members, agents, limits, started, resting }) {
  const active = builders(members).filter(member => !GONE.includes(member.status));
  const waiting = active.filter(member => resting.has(member.id));
  if (waiting.length === 0) return null;
  const leaves = waiting.reduce((longest, member) => (resting.get(member.id).until > resting.get(longest.id).until ? member : longest)).id;
  if (waiting.length < active.length) return { leaves, config: null };
  const providers = new Set([...resting.values()].map(rest => rest.provider));
  const config = agents.find(agent => !providers.has(agent.provider));
  return config && started < limits.total ? { leaves, config } : null;
}

/**
 * The members to start a turn for now. A holder waits for the owner or integration. A member
 * with a message is woken. Of the others without a piece, as many are woken as there are claimable
 * pieces that a running member without one will not take. One whose worktree is still to be made gets
 * no turn yet, but the piece it will take is counted.
 */
export function turnsToGive({ members, pieces, sharedPaths, unread, asking, uncovered, running, resting, ready }) {
  const active = builders(members).filter(member => !GONE.includes(member.status));
  // Give a merge-only dependent one development turn. Its existing worktree and
  // claim survive a restart. Wake it for update and checks once all merges land.
  // A submission outlives its turn. Keep the worktree reserved, even on a
  // wake message, until the queue releases the claim or returns it for repair.
  const parked = new Set(pieces.filter(piece => piece.claimed_by && (piece.status === 'merging'
    || (piece.turns_used > 0 && pendingMerges(piece, pieces).length))).map(piece => piece.claimed_by));
  const preparing = member => member.status === 'preparing';
  const idle = active.filter(member => !preparing(member) && !running.has(member.id) && !resting.has(member.id) && !parked.has(member.id));
  const chosen = new Set(idle.filter(member => (holds(pieces, member.id) ? !asking.has(member.id) : unread.has(member.id))).map(member => member.id));
  // The next attempt at a repair goes to those its rule names, and wakes nobody else.
  for (const { takers } of claimableOf(pieces, sharedPaths).filter(piece => piece.takers)) {
    const free = id => takers.includes(id) && !holds(pieces, id);
    if ([...running.keys()].some(free) || [...chosen].some(free)) continue;
    const taker = idle.find(member => free(member.id));
    if (taker) chosen.add(taker.id);
  }
  const taking = active.filter(member => !resting.has(member.id)
    && (preparing(member) || running.has(member.id) || chosen.has(member.id)) && !holds(pieces, member.id)).length;
  let wanted = (ready ? ready.length : separate(pieces, sharedPaths)) - taking;
  for (const member of idle) {
    if (wanted <= 0) break;
    if (chosen.has(member.id) || holds(pieces, member.id)) continue;
    chosen.add(member.id);
    wanted -= 1;
  }
  // A unit a new brief added has no piece yet: one member is asked to add it.
  if (uncovered > 0 && chosen.size === 0 && running.size === 0) {
    const free = idle.find(member => !holds(pieces, member.id));
    if (free) chosen.add(free.id);
  }
  return idle.filter(member => chosen.has(member.id)).map(member => member.id);
}

/**
 * The member whose held claim is to be opened, or null: its piece waits for the owner, its turn is over, and there is
 * more to build than members free to build it. A piece that keeps others off its files frees them this way as well.
 */
export function claimToSuspend({ pieces, members, sharedPaths, uncovered, running, resting }) {
  const parked = pieces.filter(piece => piece.status === 'claimed' && piece.waits_for?.length > 0 && !running.has(piece.claimed_by) && !resting.has(piece.claimed_by));
  if (parked.length === 0) return null;
  const free = builders(members).filter(member => !GONE.includes(member.status) && !resting.has(member.id) && !holds(pieces, member.id)).length;
  const mine = parked.find(piece => {
    const opened = pieces.map(one => (one === piece ? { ...one, status: 'open', claimed_by: null } : one));
    const work = claimableOf(opened, sharedPaths)
      .filter(one => pendingMerges(one, opened).length === 0 && (!one.takers || one.takers.includes(piece.claimed_by)));
    return apart(work, sharedPaths) + (uncovered > 0 ? 1 : 0) > free;
  });
  return mine?.claimed_by ?? null;
}
