/** Who is started and who gets a turn (Spec §9.4, §9.5): decisions only, over what the board holds. */
import { overlap } from './board/paths.js';

const GONE = ['retired', 'failed'];
const HELD = ['claimed', 'merging'];
const REPORTER = 'reporter';

/** The members of a profile in the order they are started, each as often as its count. */
// Under `self` there is one, of the first configuration: members decide the rest (§13).
export const slotsOf = profile => (profile.staffing === 'self' ? [profile.members[0]] : profile.members.flatMap(member => Array(member.count).fill(member)));

/** What a member of an earlier round is now: under `fixed` the entry of its place, so that every count holds; under `self` the one of its name. */
export function configFor(member, profile, place = Number(member.id.slice(1)) - 1) {
  const named = name => profile.members.find(one => one.name === name);
  if (member.id === REPORTER) return named(profile.reporter);
  if (profile.staffing === 'self') return named(member.config.name) ?? profile.members[0];
  return slotsOf(profile)[place] ?? named(member.config.name) ?? profile.members[0];
}

/** Open, with every dependency merged, and on no path a held piece is on: what a claim would accept. */
export function claimableOf(pieces, sharedPaths) {
  const held = pieces.filter(piece => HELD.includes(piece.status));
  return pieces.filter(piece => piece.status === 'open'
    && piece.depends_on.every(id => pieces.find(other => other.id === id)?.status === 'merged')
    && !held.some(other => overlap(piece.paths, other.paths, sharedPaths)));
}

/** How many of the claimable pieces can be built at the same time: the work there is for members. */
function separate(pieces, sharedPaths) {
  const taken = [];
  for (const piece of claimableOf(pieces, sharedPaths)) {
    if (!taken.some(other => overlap(piece.paths, other.paths, sharedPaths))) taken.push(piece);
  }
  return taken.length;
}

const builders = members => members.filter(member => member.id !== REPORTER);
const holds = (pieces, id) => pieces.some(piece => piece.claimed_by === id);

/**
 * The slot to start next, or null: when more pieces are claimable than there are members without a
 * piece, or nobody is left while work remains, and both limits allow one more. Under `self` only
 * the second: the first member, and one in the place of the last.
 */
export function newMemberWanted({
  staffing = 'fixed', started, members, pieces, sharedPaths, limits, slots, remaining, resting = new Set(), restingProviders = new Set(),
  paired = false,
}) {
  // One retired under `self` in an earlier round leaves its place to another.
  const all = builders(members).filter(member => staffing === 'self' || member.status !== 'retired');
  const active = all.filter(member => !GONE.includes(member.status));
  const self = staffing === 'self';
  const next = self ? slots[paired && active.length === 1 && slots.length > 1 ? 1 : 0] : slots[all.length];
  const count = self ? started : all.length;
  if (!next || count >= limits.total || active.length >= limits.active || restingProviders.has(next.provider)) return null;
  if (active.length < (paired ? 2 : 1)) return remaining ? next : null;
  if (self) return null;
  const free = active.filter(member => !resting.has(member.id) && !holds(pieces, member.id));
  return separate(pieces, sharedPaths) > free.length ? next : null;
}

/**
 * The members to start a turn for now. A holder goes on, unless it waits for the owner. A member
 * with a message is woken. Of the others without a piece, as many are woken as there are claimable
 * pieces that a running member without one will not take.
 */
export function turnsToGive({ members, pieces, sharedPaths, unread, asking, uncovered, running, resting }) {
  const active = builders(members).filter(member => !GONE.includes(member.status));
  const idle = active.filter(member => !running.has(member.id) && !resting.has(member.id));
  const chosen = new Set(idle.filter(member => (holds(pieces, member.id) ? !asking.has(member.id) : unread.has(member.id))).map(member => member.id));
  const taking = active.filter(member => (running.has(member.id) || chosen.has(member.id)) && !holds(pieces, member.id)).length;
  let wanted = separate(pieces, sharedPaths) - taking;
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
