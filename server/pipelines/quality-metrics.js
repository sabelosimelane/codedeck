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

export function qualityMetrics({ records, work, rows, dimension, describeTiming }) {
  const grouped = qualityDimensions.includes(dimension);
  const groups = new Map();
  // A board query also carries whole-workflow records solely for tracing evidence.
  const board = records.find(r => r.board)?.board;
  const local = records.filter(r => !r.board);
  const measured = local.every(r => r.source.timing !== undefined);
  const metrics = counters(measured ? 0 : null);
  function group([identity, label]) {
    const id = dimension + ':' + JSON.stringify(identity);
    if (!groups.has(id))
      groups.set(id, { source: dimension, id, label, createdAt: null, originals: 0, firstPass: 0, metrics: counters(null) });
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
    const performed = [metrics], linked = [metrics];
    if (grouped) {
      performed.push(byOwner(piece).metrics);
      const owners = [...origins.values()].map(p => groupOf(dimension, p));
      const identities = new Set(owners.map(([id]) => JSON.stringify(id)));
      // Partial findings can still name confirmed source assignments (P39).
      // They never establish that every cause was itself a repair.
      const target = !confirmed || !owners.length || owners.includes(unknown)
        ? unknown : identities.size > 1 ? ['shared', 'Shared'] : owners[0];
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
  return { metrics, groups: [...groups.values()] };
}
