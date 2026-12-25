/** The rules a plan is held to, whole (Spec §9.3). Pure. */
import { demand } from '../guard.js';
import { Refused } from './errors.js';
import { overlap } from './paths.js';
import { briefUnit } from './units.js';

export const MOST_PIECES = 30;

/** Find any pair, even when the first piece would lock every other piece out. */
export function independentPair(ready, sharedPaths) {
  for (const [index, left] of ready.entries()) {
    const right = ready.slice(index + 1).find(other => !overlap(left.paths, other.paths, sharedPaths));
    if (right) return [left, right];
  }
  return null;
}

// An explicit review assignment is outside Develop. A feature like a review page is valid.
export const reviewOnly = piece => /^(?:(?:independent|peer|code|read[ -]only) )*review(?:er)?(?: only)?$/i.test(piece.title.trim())
  || /^(?:read[ -]only\b|(?:independently )?(?:review|verify|audit)\b)/i.test(piece.goal.trim());

/** The scheduler visits pieces in id order. Put two ready, independent writes at its head. */
export function pairedPlan(pieces, sharedPaths) {
  const pair = independentPair(pieces.filter(piece => piece.depends_on.length === 0), sharedPaths);
  if (!pair || pieces.some(reviewOnly)) {
    throw new Refused('Resplit the plan into at least two independent development pieces with no initial dependencies and non-overlapping paths. Name specific files instead of entire directories. Both pieces may cover the same unit. Leave reviews to Verify.');
  }
  return [...pair, ...pieces.filter(piece => !pair.includes(piece))];
}

/** `follow_up` means something else comes first, so the plan's open tasks are not this round's. */
export function scopeUnits({ scope, units }) {
  demand(['phase', 'follow_up'].includes(scope), 'scope must be phase or follow_up');
  demand(Array.isArray(units) && units.length > 0, 'scopeUnits: units must be a list with at least one');
  return scope === 'phase' ? units : [briefUnit()];
}

// Both kinds constrain merge order, even when development can start immediately.
function dependencies({ depends_on, merge_after = [] }) {
  return [...depends_on, ...merge_after];
}

function cycleIn(pieces) {
  const after = new Map(pieces.map(piece => [piece.ref, dependencies(piece)]));
  const done = new Set();
  const visit = (ref, trail) => {
    if (trail.includes(ref)) return [...trail.slice(trail.indexOf(ref)), ref];
    if (done.has(ref)) return null;
    for (const next of after.get(ref) ?? []) {
      const found = visit(next, [...trail, ref]);
      if (found) return found;
    }
    done.add(ref);
    return null;
  };
  for (const piece of pieces) {
    const found = visit(piece.ref, []);
    if (found) return found;
  }
  return null;
}

/**
 * `pieces` are `{ ref, covers, depends_on, merge_after }` of every piece that would count (a `repair` piece
 * covers no unit); `known` are pieces
 * that exist and are not in the list but may be depended on. `most` limits a split.
 */
export function planProblems({ pieces, units, known = [], least = 0, most = Infinity }) {
  demand([pieces, units, known].every(Array.isArray), 'planProblems: pieces, units and known must be lists');
  const problems = [];
  if (pieces.length < least || pieces.length > most) problems.push(`a plan has ${least} to ${most} pieces, not ${pieces.length}`);
  const refs = pieces.map(piece => piece.ref);
  refs.forEach((ref, index) => { if (refs.indexOf(ref) !== index) problems.push(`the name ${ref} is used twice`); });
  for (const piece of pieces) {
    if (piece.covers.length === 0 && piece.kind !== 'repair') problems.push(`${piece.ref} covers no unit`);
    for (const unit of piece.covers) if (!units.includes(unit)) problems.push(`${piece.ref} covers ${unit}, which is not a unit of this round (${units.join(', ')})`);
    const seen = new Set();
    for (const other of dependencies(piece)) {
      if (!refs.includes(other) && !known.includes(other)) problems.push(`${piece.ref} depends on ${other}, which is not a piece`);
      if (seen.has(other)) problems.push(`${piece.ref} depends on ${other} twice`);
      seen.add(other);
    }
  }
  const covered = new Set(pieces.flatMap(piece => piece.covers));
  const uncovered = units.filter(unit => !covered.has(unit));
  if (uncovered.length > 0) problems.push(`no piece covers ${uncovered.join(', ')}: every unit must be covered`);
  const cycle = cycleIn(pieces);
  if (cycle) problems.push(`the dependencies form a cycle: ${cycle.join(' → ')}`);
  return problems;
}
