/** Pure staffing decisions over the current board and a caller-supplied estimate. */
import { overlap } from './board/paths.js';
import { reservationCheck } from './staffing.js';
import { demand, isObject, integer } from './guard.js';

const DAY_MS = 86_400_000;
const OVERHEAD = ['startupMs', 'briefingMs', 'integrationMs', 'verificationMs'];
const pieceId = value => typeof value === 'string' && /^P(?:0|[1-9]\d*)$/.test(value);
const isHeld = piece => piece.status === 'claimed' || piece.status === 'merging';
const unfinished = piece => piece.kind !== 'split' && !['merged', 'dropped'].includes(piece.status);
const prerequisites = piece => [...piece.depends_on, ...piece.merge_after];
const byMemberNumber = (left, right) => left.id.length - right.id.length || left.id.localeCompare(right.id);

function fields(value, keys, at) {
  demand(isObject(value), `${at} must be an object`);
  for (const key of keys) demand(Object.hasOwn(value, key), `${at}.${key} is required`);
  for (const key of Object.keys(value)) demand(keys.includes(key), `${at}.${key} is not allowed`);
}

function line(value, limit, at) {
  demand(typeof value === 'string' && value.trim().length > 0 && value.length <= limit
    && value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value),
    `${at} must be one well-formed line of 1 to ${limit} characters`);
}

function list(value, least, most, at) {
  demand(Array.isArray(value), `${at} must be a list`);
  integer(value.length, `${at}.length`, least, most);
}

function sumMs(...durations) {
  return integer(durations.reduce((total, ms) => total + ms, 0), 'projected finish sum (ms)', 0, Number.MAX_SAFE_INTEGER);
}

export function validateEstimate(value, at = 'estimate') {
  fields(value, ['basis', 'work', ...OVERHEAD, 'exclusive', 'output', 'stop'], at);
  const { basis, work, exclusive, output, stop } = value;
  fields(basis, ['kind', 'evidence'], `${at}.basis`);
  demand(['comparable', 'judgement', 'unknown'].includes(basis.kind), `${at}.basis.kind is invalid`);
  if (basis.kind === 'unknown') {
    demand(basis.evidence === null, `${at}.basis.evidence must be null for an unknown basis`);
  } else {
    line(basis.evidence, 300, `${at}.basis.evidence`);
  }

  list(work, 1, 30, `${at}.work`);
  const ids = new Set();
  for (const [index, row] of work.entries()) {
    const here = `${at}.work[${index}]`;
    fields(row, ['piece', 'ms'], here);
    demand(pieceId(row.piece) && !ids.has(row.piece), `${here}.piece must be a distinct piece ID`);
    ids.add(row.piece);
    integer(row.ms, `${here}.ms`, 1, DAY_MS);
  }
  for (const key of OVERHEAD) integer(value[key], `${at}.${key}`, 0, DAY_MS);
  sumMs(...work.map(row => row.ms), ...OVERHEAD.map(key => value[key]));

  list(exclusive, 0, 10, `${at}.exclusive`);
  for (const [index, row] of exclusive.entries()) {
    const here = `${at}.exclusive[${index}]`;
    fields(row, ['resource', 'pieces'], here);
    line(row.resource, 40, `${here}.resource`);
    list(row.pieces, 2, 30, `${here}.pieces`);
    demand(new Set(row.pieces).size === row.pieces.length, `${here}.pieces must be distinct`);
    for (const [entry, id] of row.pieces.entries()) {
      demand(pieceId(id), `${here}.pieces[${entry}] must be a piece ID`);
    }
  }
  line(output, 200, `${at}.output`);
  line(stop, 200, `${at}.stop`);
  return value;
}

function cyclic(pieces) {
  const links = new Map(pieces.map(piece => [piece.id, prerequisites(piece)]));
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) return true;
    if (visited.has(id) || !links.has(id)) return false;
    visiting.add(id);
    const cycle = links.get(id).some(visit);
    visiting.delete(id);
    visited.add(id);
    return cycle;
  }
  return pieces.some(piece => visit(piece.id));
}

/** Simulate completions at event times. Return null when the board cannot finish. */
function scheduleFinish({ pieces, workers, estimate, sharedPaths, newcomer, barrier = false }) {
  const remaining = pieces.filter(unfinished);
  const queue = new Map(remaining.map(piece => [piece.id, piece]));
  const completed = new Set(pieces.filter(piece => piece.status === 'merged').map(piece => piece.id));
  const duration = new Map(estimate.work.map(row => [row.piece, row.ms]));
  const resources = new Map();
  for (const { resource, pieces: ids } of estimate.exclusive) {
    for (const id of ids) {
      if (!resources.has(id)) resources.set(id, new Set());
      resources.get(id).add(resource);
    }
  }

  const slots = workers.toSorted(byMemberNumber).map(({ pieceId: held }) => ({ held, running: null }));
  const reserved = newcomer && { held: null, running: null };
  if (reserved) slots.push(reserved);
  let reservedId = newcomer?.pieceId ?? null;
  let now = 0;
  function start(slot, piece) {
    slot.running = { piece, end: sumMs(now, duration.get(piece.id)) };
    queue.delete(piece.id);
  }

  for (const slot of slots) {
    if (!slot.held) continue;
    const piece = queue.get(slot.held);
    demand(piece && slot.held !== reservedId, 'projection worker must hold a distinct unfinished piece');
    start(slot, piece);
  }

  function ready(piece) {
    // Only the peer receiving this reservation may begin ahead of a merge.
    // Ordinary claims take the first merge-ready piece in plan order.
    const startPrereqs = barrier && piece.id === reservedId ? piece.depends_on : prerequisites(piece);
    return piece.status === 'open'
      && startPrereqs.every(id => completed.has(id))
      && slots.every(({ running }) => {
        if (!running) return true;
        const other = running.piece;
        return overlap(piece.paths, other.paths, sharedPaths) === null
          && ![...resources.get(piece.id) ?? []].some(resource => resources.get(other.id)?.has(resource));
      });
  }

  while (queue.size || slots.some(slot => slot.running)) {
    // Resolve all merges at this instant, including chains in reverse slot order.
    let merged;
    do {
      merged = false;
      for (const slot of slots) {
        if (!slot.running || slot.running.end > now) continue;
        if (barrier && slot.running.piece.merge_after.some(id => !completed.has(id))) continue;
        completed.add(slot.running.piece.id);
        slot.running = null;
        merged = true;
      }
    } while (barrier && merged);
    for (const slot of slots) {
      if (slot.running) continue;
      if (slot === reserved && reservedId !== null) {
        const target = queue.get(reservedId);
        if (now >= newcomer.readyMs && ready(target)) {
          start(slot, target);
          reservedId = null;
        }
      } else {
        const next = [...queue.values()].find(piece => piece.id !== reservedId && ready(piece));
        if (next) start(slot, next);
      }
    }

    const events = slots.flatMap(slot => slot.running && slot.running.end > now ? [slot.running.end] : []);
    if (reservedId !== null && newcomer.readyMs > now) events.push(newcomer.readyMs);
    if (!events.length) {
      return queue.size === 0 && !slots.some(slot => slot.running) ? now : null;
    }
    now = Math.min(...events);
  }
  return now;
}

/** Workers are member IDs paired with their held piece ID, or null when free. */
export function projectFinish({ pieces, workers, estimate, sharedPaths, newcomer, barrier = false }) {
  validateEstimate(estimate);
  if (newcomer !== null) {
    integer(newcomer.readyMs, 'newcomer.readyMs', 0, Number.MAX_SAFE_INTEGER);
    demand(pieces.some(piece => piece.id === newcomer.pieceId && piece.status === 'open' && unfinished(piece)),
      'newcomer.pieceId must name an open work piece');
  }
  const finish = scheduleFinish({ pieces, workers, estimate, sharedPaths, newcomer, barrier });
  demand(finish !== null, 'projection cannot finish the remaining work');
  return finish;
}

function decision(code, { action = 'keep', memberId = null, withoutMs = null, withMs = null, gainMs = null, addedAgentMs = null } = {}) {
  return { action, code, memberId, withoutMs, withMs, gainMs, addedAgentMs };
}

function projectableEstimate(estimate, remaining, pieces) {
  const remainingIds = new Set(remaining.map(piece => piece.id));
  const finishedIds = new Set(pieces.filter(piece => ['merged', 'dropped'].includes(piece.status)).map(piece => piece.id));
  const workIds = new Set(estimate.work.map(row => row.piece));
  // Every currently unfinished piece must be covered; already-merged/dropped pieces may be pruned.
  if (!remaining.every(piece => workIds.has(piece.id))) return null;
  if (!estimate.work.every(row => remainingIds.has(row.piece) || finishedIds.has(row.piece))) return null;
  if (!estimate.exclusive.every(row => row.pieces.every(id => remainingIds.has(id) || finishedIds.has(id)))) return null;
  return {
    ...estimate,
    work: estimate.work.filter(row => remainingIds.has(row.piece)),
    exclusive: estimate.exclusive
      .map(row => ({ ...row, pieces: row.pieces.filter(id => remainingIds.has(id)) }))
      .filter(row => row.pieces.length >= 2),
  };
}

export function admit({ request, estimate, units, pieces, members, sharedPaths, limits, started, budget, barrier = false }) {
  const target = pieces.find(piece => piece.id === request.pieceId);
  if (target?.status !== 'open' || target.kind === 'split'
    || pieces.some(piece => piece.kind === 'split' && piece.status !== 'merged')) return decision('not_open');

  const remaining = pieces.filter(unfinished);
  const covered = new Set(remaining.flatMap(piece => piece.covers));
  if (units.some(unit => !covered.has(unit))) return decision('uncovered');
  if (cyclic(remaining)) return decision('cycle');
  const merged = new Set(pieces.filter(piece => piece.status === 'merged').map(piece => piece.id));
  const startPrereqs = barrier ? target.depends_on : prerequisites(target);
  if (startPrereqs.some(id => !merged.has(id))) return decision('dependency');

  const held = new Map(remaining.filter(isHeld).map(piece => [piece.claimed_by, piece]));
  if ([...held.values()].some(piece => overlap(target.paths, piece.paths, sharedPaths) !== null)) return decision('path_conflict');
  if (target.turns_used >= limits.turnsPerPiece) return decision('turn_limit');
  if (!held.has(request.requester)) return decision('requester_free');
  if (estimate === null || validateEstimate(estimate).basis.kind === 'unknown') return decision('no_basis');
  const projectedEstimate = projectableEstimate(estimate, remaining, pieces);
  if (!projectedEstimate) return decision('stale_estimate');
  if (budget.minutes.used >= budget.minutes.limit) return decision('minutes_limit');
  if (budget.tokens.limit !== null) {
    if (budget.tokens.unknownTurns > 0) return decision('token_usage_unknown');
    if (budget.tokens.used >= budget.tokens.limit) return decision('token_limit');
  }

  const peer = members.toSorted(byMemberNumber).find(member => member.id !== request.requester
    && ['idle', 'waiting'].includes(member.status) && !member.resting && !held.has(member.id));
  if (!peer) {
    if (members.length >= limits.active) return decision('active_limit');
    if (started >= limits.total) return decision('total_limit');
  }
  if (barrier && target.merge_after.some(id => !merged.has(id))) {
    if (target.turns_used + 2 > limits.turnsPerPiece) return decision('turn_limit');
    if (!reservationCheck(pieces, sharedPaths, limits.active)([target])) return decision('dependency');
  }

  const workers = members.filter(member => held.has(member.id) || member.id === request.requester
    || (member.status === 'working' && !member.resting))
    .map(member => ({ id: member.id, pieceId: held.get(member.id)?.id ?? null }));
  const context = { pieces, workers, estimate: projectedEstimate, sharedPaths, barrier };
  const readyMs = sumMs(peer ? 0 : projectedEstimate.startupMs, projectedEstimate.briefingMs);
  const withoutMs = scheduleFinish({ ...context, newcomer: null });
  const projected = scheduleFinish({ ...context, newcomer: { pieceId: target.id, readyMs } });
  if (withoutMs === null || projected === null) return decision('no_gain');
  const withMs = sumMs(projected, projectedEstimate.integrationMs, projectedEstimate.verificationMs);
  const gainMs = withoutMs - withMs;
  const addedAgentMs = sumMs(readyMs, projectedEstimate.integrationMs, projectedEstimate.verificationMs);
  const figures = { withoutMs, withMs, gainMs, addedAgentMs };
  if (gainMs <= 0) return decision('no_gain', figures);
  if (peer) return decision('idle_peer', { ...figures, action: 'wake', memberId: peer.id });
  return decision('gain', { ...figures, action: 'recruit' });
}

export function relatedPiece({ given, pieces, sharedPaths }) {
  const paths = new Set(given.paths);
  return pieces.find(piece => piece.kind === 'work' && ['open', 'claimed'].includes(piece.status)
    && !piece.investigation
    && overlap(given.paths, piece.paths, sharedPaths) !== null
    && (piece.covers.some(unit => given.covers.includes(unit))
      || (new Set(piece.paths).size === paths.size && piece.paths.every(path => paths.has(path))))) ?? null;
}
