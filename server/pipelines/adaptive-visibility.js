/**
 * Pure projection, filtering, snapshot paging and stop-lag helpers for adaptive run visibility.
 * Contains no I/O or database calls so callers and tests exercise deterministic behaviour directly.
 */

export const RECORD_KINDS = ['decision', 'work', 'hold', 'hypothesis', 'measurement', 'proof', 'progress'];

export const RECORD_STATES = {
  decision: [
    'accepted', 'withdrawn', 'repair', 'redesign', 'specialist', 'owner',
    'merged', 'failed', 'unable', 'verified',
    'recruit', 'wake', 'attach', 'keep', 'released', 'cancelled', 'start_failed',
    'stop_requested', 'stop_confirmed', 'stop_unconfirmed',
  ],
  work: ['open', 'claimed', 'merged', 'dropped', 'blocked'],
  hold: ['blocked', 'answered', 'applied', 'superseded'],
  hypothesis: ['open', 'confirmed', 'refuted', 'cancelled', 'contradicted', 'inconclusive', 'redundant'],
  measurement: ['opened', 'closed'],
  proof: ['verified', 'deferred', 'blocked', 'failed'],
  progress: ['intake', 'continuation', 'scope'],
};

const nonBlank = value => typeof value === 'string' && value.trim() !== '';
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const isoStamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export const recordState = record => record.state ?? record.decision ?? record.phase ?? record.status ?? record.relation;

/** Checks the required identity fields of a projected record. */
export function validateRecordIdentity(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, field: 'record', message: 'Record must be an object' };
  }
  if (!nonBlank(record.id)) return { ok: false, field: 'id', message: 'Record id must be a non-blank string' };
  if (!positiveInt(record.seq)) return { ok: false, field: 'seq', message: 'Record seq must be a positive integer' };
  if (!RECORD_KINDS.includes(record.kind)) return { ok: false, field: 'kind', message: 'Unknown record kind' };
  if (!isoStamp(record.createdAt)) return { ok: false, field: 'createdAt', message: 'Record createdAt must be an ISO timestamp' };
  return { ok: true };
}

/**
 * Filters records against exact matchers pinned to `throughSeq`, sorts deterministically
 * by `(seq, id)`, and slices the requested zero-based page.
 */
export function filterAndPageRecords(records, query = {}) {
  const page = query.page ?? 0;
  const size = query.size ?? 20;
  const direction = query.direction === 'desc' ? 'desc' : 'asc';
  const throughSeq = query.throughSeq ?? records.reduce((highest, record) => Math.max(highest, record.seq), 0);
  const matching = records
    .filter(record => record.seq <= throughSeq
      && (query.kind === undefined || record.kind === query.kind)
      && (query.state === undefined || recordState(record) === query.state)
      && (query.criterionId === undefined || record.criterionId === query.criterionId
        || record.targets?.includes(query.criterionId) || record.dependants?.includes(query.criterionId))
      && (query.memberId === undefined || (record.memberId ?? record.assignee) === query.memberId)
      && (query.round === undefined || record.round === query.round))
    .sort((a, b) => (direction === 'desc' ? b.seq - a.seq : a.seq - b.seq) || a.id.localeCompare(b.id));
  return {
    data: matching.slice(page * size, (page + 1) * size),
    page: {
      currentPage: page,
      size,
      totalElements: matching.length,
      totalPages: Math.ceil(matching.length / size),
      hasNextPage: (page + 1) * size < matching.length,
    },
    throughSeq,
  };
}

/** Maps member-board staffing rows (decided and observed) into adaptive `decision` records. */
export function projectStaffingRecords(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.map(row => ({
    id: `staffing:${row.boardId}:${row.seq}`,
    seq: row.seq,
    kind: 'decision',
    createdAt: row.at,
    state: row.phase === 'observed' ? row.result : row.action,
    decisionId: row.decisionId,
    round: row.round,
    requester: row.requester,
    action: row.action,
    code: row.code,
    pieceId: row.pieceId ?? null,
    memberId: row.memberId ?? null,
    withoutMs: row.withoutMs ?? null,
    withMs: row.withMs ?? null,
    gainMs: row.gainMs ?? null,
    addedAgentMs: row.addedAgentMs ?? null,
    estimate: row.estimate ?? null,
    result: row.result ?? null,
    elapsedMs: row.elapsedMs ?? null,
  }));
}

/** Maps member-board reuse rows into `hypothesis`, `decision` (stop events) and `proof` records. */
export function projectReuseRecords(rows = [], previous = []) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const stopStarts = new Map(previous.filter(record => record.state === 'stop_requested')
    .map(record => {
      const [,boardId] = record.id.split(':');
      return [boardId + ':' + record.subject, {at:Date.parse(record.createdAt),memberId:record.memberId}];
    }));
  const records = [];
  for (const row of rows) {
    const base = {
      id: `reuse:${row.boardId}:${row.seq}`,
      seq: row.seq,
      createdAt: row.at,
      round: row.round ?? null,
      subject: row.subject,
    };
    const body = row.body ?? {};
    const stopKey = row.boardId + ':' + row.subject;
    if (row.kind === 'hypothesis') {
      records.push({
        ...base,
        kind: 'hypothesis',
        state: 'open',
        memberId: row.actor ?? null,
        symptoms: body.hypothesis?.symptoms ?? [],
        predictedCause: body.hypothesis?.cause?.claim ?? body.hypothesis?.predictedCause ?? null,
      });
    } else if (row.kind === 'hypothesis_state') {
      records.push({ ...base, kind: 'hypothesis', state: body.state ?? 'open', memberId: row.actor ?? null });
    } else if (row.kind === 'evidence') {
      records.push({
        ...base,
        kind: 'hypothesis',
        state: 'open',
        memberId: row.actor ?? null,
        reason: body.reason ?? null,
      });
    } else if (row.kind === 'stop_requested') {
      stopStarts.set(stopKey, {at:Date.parse(row.at),memberId:body.memberId});
      records.push({
        ...base,
        kind: 'decision',
        state: 'stop_requested',
        memberId: body.memberId ?? null,
        reason: body.reason ?? null,
      });
    } else if (row.kind === 'stop_confirmed' || row.kind === 'stop_unconfirmed') {
      const request = stopStarts.get(stopKey);
      const started = request?.at;
      const ended = Date.parse(row.at);
      const stopLagMs = Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : null;
      records.push({
        ...base,
        kind: 'decision',
        state: row.kind,
        memberId: request?.memberId ?? body.memberId ?? null,
        stopLagMs: body.elapsedMs ?? stopLagMs,
        reason: body.reason ?? null,
      });
    } else if (row.kind === 'check_use') {
      records.push({...base,kind:'proof',state:body.how === 'reused' ? 'verified' : 'blocked',reused:body.how === 'reused'});
    } else if (row.kind === 'check_result') {
      records.push({
        ...base,
        kind: 'proof',
        state: (body.result ?? body.status) === 'pass' ? 'verified' : (body.result ?? body.status) === 'fail' ? 'failed' : 'blocked',
        reused: Boolean(body.reused),
      });
    }
  }
  return records;
}

/** Summarizes stop request acknowledgement lag across a set of member-board reuse rows. */
export function summarizeStopLag(rows = []) {
  const starts = new Map();
  const confirmed = new Set();
  let maxLagMs = 0;
  let totalLagMs = 0;
  for (const row of rows) {
    if (row.kind === 'stop_requested') {
      const t = Date.parse(row.at);
      if (Number.isFinite(t)) starts.set(row.subject, t);
    } else if (row.kind === 'stop_confirmed') {
      confirmed.add(row.subject);
      const start = starts.get(row.subject);
      const end = Date.parse(row.at);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        const lag = end - start;
        totalLagMs += lag;
        if (lag > maxLagMs) maxLagMs = lag;
      }
    }
  }
  const requested = starts.size;
  const confirmedCount = [...starts.keys()].filter(id => confirmed.has(id)).length;
  return {
    requested,
    confirmed: confirmedCount,
    unconfirmed: requested - confirmedCount,
    maxLagMs,
    totalLagMs,
  };
}
