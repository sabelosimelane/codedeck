import { qualityDimensions } from '../../shared/crew-quality.mjs';

const key = p => p.crewRunId + '/' + p.pieceId;
const unknown = ['unknown', 'Unattributed'];

function groupOf(dimension, p) {
  if (!p) return unknown;
  const board = p.crewRunId?.slice(0, 8);
  if (dimension === 'crew') return board ? [p.crewRunId, board] : unknown;
  if (dimension === 'team' && p.assignmentSource === 'override')
    return ['override', 'Individual override'];
  if (dimension === 'team' || dimension === 'agent') {
    const id = p[dimension + 'Id'];
    const revision = p[dimension + 'Revision'];
    if (!id || !revision) return unknown;
    return [[id, revision], (p[dimension + 'Name'] ?? id.slice(0, 8)) + ' r' + revision];
  }
  const model = [p.provider, p.model].filter(Boolean).join(' ');
  if (dimension === 'member')
    return board && p.memberId
      ? [[p.crewRunId, p.memberId, p.provider, p.model], [board + '/' + p.memberId, model].filter(Boolean).join(' · ')]
      : unknown;
  return model ? [[p.provider, p.model], model] : unknown;
}

// A piece can answer several findings and also be an internal Crew repair.
// Collect every cited source before deciding whether this is repeat work.
function distinctRepairs(rows, board) {
  const repairs = new Map();
  for (const row of rows) {
    const links = row.followUps?.length ? row.followUps : [{ piece: row.repair, effortMs: row.effortMs }];
    for (const { piece, effortMs, activity } of links) {
      if (!piece || (board && piece.crewRunId !== board)) continue;
      const id = key(piece);
      if (!repairs.has(id))
        repairs.set(id, { piece, effortMs, implementation: false, confirmed: true, partial: false, origins: new Map() });
      const job = repairs.get(id);
      if (job.effortMs !== effortMs) throw new Error('Conflicting repair duration for ' + id);
      if (activity === 'implementation') job.implementation = true;
      if (!row.original || row.confidence !== 'confirmed') job.confirmed = false;
      if (row.attribution?.coverage === 'partial') job.partial = true;
      if (row.original) {
        for (const p of [row.original, ...row.additionalOriginals]) job.origins.set(key(p), p);
      }
    }
  }
  return repairs.values();
}

function counters(crewMs) {
  return { crewMs, repairMs: 0, implementationMs: 0, repeatMs: 0, linkedRepairMs: 0, linkedRepeatMs: 0 };
}

function preventionCounters() {
  return { firstRepairs: 0, reopened: 0, executions: 0, testMs: 0, repeatMs: 0, untimed: 0 };
}

function groupFor(dimension, people) {
  const owners = people.map(p => groupOf(dimension, p));
  if (!owners.length || owners.includes(unknown)) return unknown;
  const identities = new Set(owners.map(([id]) => JSON.stringify(id)));
  return identities.size > 1 ? ['shared', 'Shared'] : owners[0];
}

// The denominator is the first accepted fix per rule and workflow. A second
// report that was already open at acceptance cannot be a reopening.
function measureProofs(events, board, add, charged) {
  const first = new Map(), reopened = new Set(), jobs = new Map();
  const local = people => !board || (people.length && people.every(p => p.crewRunId === board));
  for (const event of events.sort((a, b) => Date.parse(a.closed) - Date.parse(b.closed))) {
    const id = JSON.stringify([event.scope, event.ruleId]);
    const initial = first.get(id);
    const repeat = initial && Date.parse(event.opened) > Date.parse(initial.closed);
    if (!initial) {
      first.set(id, event);
      if (local(event.people)) add(event.people, 'firstRepairs', 1);
    } else if (repeat && !reopened.has(id)) {
      reopened.add(id);
      if (local(initial.people)) add(initial.people, 'reopened', 1);
    }
    if (local(event.people)) {
      add(event.people, 'executions', 1);
      add(event.people, 'testMs', event.testMs);
    }
    for (const job of event.jobs) {
      if (charged.has(job.id) || !local([job.person])) continue;
      if (!jobs.has(job.id)) jobs.set(job.id, { ...job, repeat: false, first: false });
      const total = jobs.get(job.id);
      if (repeat) total.repeat = true;
      else total.first = true;
    }
  }
  for (const { person, first, repeat, mixed, effortMs } of jobs.values()) {
    if (!repeat) continue;
    if (first || mixed || effortMs === null) add([person], 'untimed', 1);
    else add([person], 'repeatMs', effortMs);
  }
}

export function qualityMetrics({ records, work, rows, dimension, describeTiming, proofs = [] }) {
  const grouped = qualityDimensions.includes(dimension);
  const groups = new Map();
  // A board query also carries whole-workflow records solely for tracing evidence.
  const board = records.find(r => r.board)?.board;
  const local = records.filter(r => !r.board);
  const measured = local.every(r => r.source.timing !== undefined);
  const metrics = counters(measured ? 0 : null);
  const prevention = preventionCounters();
  const charged = new Set();
  function add(people, field, amount) {
    prevention[field] += amount;
    if (grouped) group(groupFor(dimension, people)).prevention[field] += amount;
  }
  function group([identity, label]) {
    const id = dimension + ':' + JSON.stringify(identity);
    if (!groups.has(id))
      groups.set(id, { source: dimension, id, label, createdAt: null, originals: 0, firstPass: 0, metrics: counters(null), prevention: preventionCounters() });
    return groups.get(id);
  }
  const byOwner = p => group(groupOf(dimension, p));
  if (grouped) {
    for (const { original, internal, verifier } of work) {
      const row = byOwner(original);
      row.originals++;
      if (!internal && !verifier) row.firstPass++;
    }
  }
  if (measured) {
    for (const { source } of local) {
      for (const t of source.timing) {
        metrics.crewMs += t.effortMs;
        if (grouped) {
          const m = byOwner(describeTiming(t)).metrics;
          m.crewMs = (m.crewMs ?? 0) + t.effortMs;
        }
      }
    }
  }
  const prior = new Set();
  for (const { source } of records)
    for (const p of source.pieces) if (p.internal || p.followUp) prior.add(key(p));
  for (const job of distinctRepairs(rows, board)) {
    const { piece, effortMs, implementation, confirmed, partial, origins } = job;
    if (effortMs === null) continue;
    const repeat = implementation && confirmed && !partial && origins.size > 0 && [...origins.keys()].every(id => prior.has(id));
    if (repeat) {
      charged.add(key(piece));
      add([piece], 'repeatMs', effortMs);
    }
    const performed = [metrics], linked = [metrics];
    if (grouped) {
      performed.push(byOwner(piece).metrics);
      // Partial findings can still name confirmed source assignments (P39).
      // They never establish that every cause was itself a repair.
      const target = confirmed ? groupFor(dimension, [...origins.values()]) : unknown;
      linked.push(group(target).metrics);
    }
    for (const m of performed) {
      m.repairMs += effortMs;
      if (implementation) m.implementationMs += effortMs;
      if (repeat) m.repeatMs += effortMs;
    }
    for (const m of linked) {
      m.linkedRepairMs += effortMs;
      if (repeat) m.linkedRepeatMs += effortMs;
    }
  }
  measureProofs(proofs, board, add, charged);
  return { metrics, groups: [...groups.values()], prevention };
}
