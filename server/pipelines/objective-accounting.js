import { isDeepStrictEqual } from 'node:util';

const dayMs = 86_400_000;
const roles = ['implementation', 'verification', 'diagnosis', 'coordination', 'setup'];
const unsuccessfulStates = ['failed', 'stopped', 'refused'];
const counters = ['input', 'output', 'cacheRead', 'reasoning'];
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => integer(value) && value > 0;
const money = (value) => Number.isFinite(value) && value >= 0;
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const oneOf = (...values) => (value) => values.includes(value);
const nullable = (guard) => (value) => value === null || guard(value);
const timestamp = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value.slice(0, 19));
};

const purpose = oneOf('work', 'eval');
const factsFields = {
  objectiveId: text, project: text, purpose, workflowId: text, registeredAt: timestamp,
  state: oneOf('open', 'complete', ...unsuccessfulStates), finishedAt: nullable(timestamp),
  criteria: Array.isArray, verification: record, owner: record, reopenings: Array.isArray,
  ownerWait: Array.isArray, runIds: Array.isArray, receipts: Array.isArray,
};
const receiptFields = {
  version: oneOf(1), objectiveId: text, sourceId: text, sourceSeq: integer, source: oneOf('host', 'member'),
  phase: oneOf('opened', 'closed'), container: oneOf(true, false), role: oneOf(...roles),
  stepIndex: integer, attempt: positive, boardId: nullable(text), round: nullable(positive),
  memberId: nullable(text), turn: nullable(positive), sessionKey: nullable(digest),
  startedAt: nullable(timestamp), endedAt: nullable(timestamp), outcome: nullable(text),
  usage: nullable(record), cost: nullable(record), missing: Array.isArray, supersedes: nullable(text),
};
const usageFields = {
  basis: oneOf('delta', 'cumulative'), shared: oneOf(true, false),
  input: nullable(integer), output: nullable(integer), cacheRead: nullable(integer), reasoning: nullable(integer),
};
const optionsFields = { asOf: timestamp, windowDays: (value) => integer(value) && value <= 365 };

function requireFact(condition, identity, field, expectation) {
  if (!condition) throw new TypeError(`${identity}: ${field} ${expectation}`);
}

function validateFields(value, fields, identity, optional = {}) {
  requireFact(record(value), identity, 'record', 'must be an object');
  for (const [field, guard] of Object.entries(fields)) {
    requireFact(Object.hasOwn(value, field) && guard(value[field]), identity, field, 'is required and must meet its domain');
  }
  for (const field of Object.keys(value)) {
    if (Object.hasOwn(fields, field)) continue;
    requireFact(Object.hasOwn(optional, field), identity, 'record', 'has an unexpected field');
    requireFact(optional[field](value[field]), identity, field, 'must meet its domain');
  }
}

function validateReceipt(receipt, facts, index) {
  const identity = text(receipt?.sourceId) ? `receipt ${receipt.sourceId}` : `objective ${facts.objectiveId} receipt ${index}`;
  validateFields(receipt, receiptFields, identity, { runId: text });
  requireFact(receipt.objectiveId === facts.objectiveId, identity, 'objectiveId', 'must refer to this objective');
  if (Object.hasOwn(receipt, 'runId')) {
    requireFact(facts.runIds.includes(receipt.runId), identity, 'runId', 'must refer to a linked run');
  } else {
    requireFact(facts.runIds.length === 1, identity, 'runId', 'is required unless the objective has one linked run');
  }
  requireFact(receipt.phase !== 'opened' || receipt.endedAt === null, identity, 'endedAt', 'must be null for an opened receipt');
  requireFact(receipt.startedAt === null || receipt.endedAt === null || Date.parse(receipt.endedAt) >= Date.parse(receipt.startedAt),
    identity, 'endedAt', 'must follow startedAt');
  requireFact(!receipt.container || receipt.source === 'host', identity, 'container', 'requires a host receipt');
  requireFact(receipt.source !== 'member' || receipt.memberId !== null, identity, 'memberId', 'is required for member receipts');
  if (receipt.usage !== null) {
    validateFields(receipt.usage, usageFields, `${identity} usage`);
    for (const [subset, total] of [['cacheRead', 'input'], ['reasoning', 'output']]) {
      const usage = receipt.usage;
      requireFact(usage[subset] === null || usage[total] === null || usage[subset] <= usage[total], identity,
        `usage.${subset}`, `must be at most usage.${total}`);
    }
  }
  if (receipt.cost !== null) {
    validateFields(receipt.cost, { amount: money, currency: (value) => typeof value === 'string' && /^[A-Z]{3}$/.test(value) }, `${identity} cost`);
  }
  for (const [index, missing] of receipt.missing.entries()) {
    validateFields(missing, { field: text, reason: text }, `${identity} missing ${index}`);
  }
}

function validateFacts(facts) {
  const identity = text(facts?.objectiveId) ? `objective ${facts.objectiveId}` : 'objective';
  validateFields(facts, factsFields, identity);
  const registeredAt = Date.parse(facts.registeredAt);
  requireFact(facts.finishedAt === null || Date.parse(facts.finishedAt) >= registeredAt, identity, 'finishedAt', 'must follow intake');
  requireFact(!unsuccessfulStates.includes(facts.state) || facts.finishedAt !== null, identity, 'finishedAt', 'is required for an unsuccessful objective');
  const reservationOnly = facts.runIds.length === 0 && unsuccessfulStates.includes(facts.state);
  requireFact(facts.criteria.length > 0 || reservationOnly, identity, 'criteria', 'must include original criteria');

  const criterionIds = new Set();
  for (const [index, item] of facts.criteria.entries()) {
    validateFields(item, { id: text, outcome: oneOf('met', 'missed', 'unverified') }, `${identity} criterion ${index}`);
    requireFact(!criterionIds.has(item.id), identity, 'criteria.id', 'must be unique');
    criterionIds.add(item.id);
  }
  validateFields(facts.verification, {
    id: nullable(text), status: oneOf('verified', 'deferred', 'blocked', 'none'),
    at: nullable(timestamp), candidateDigest: nullable(digest),
  }, `${identity} verification`);
  if (facts.verification.status === 'verified') {
    for (const field of ['id', 'at', 'candidateDigest']) {
      requireFact(facts.verification[field] !== null, identity, `verification.${field}`, 'is required for verified completion');
    }
  }
  requireFact(facts.verification.at === null || Date.parse(facts.verification.at) >= registeredAt, identity, 'verification.at', 'must follow intake');
  validateFields(facts.owner, {
    decision: oneOf('accepted', 'withdrawn', 'unknown'), at: nullable(timestamp), reason: nullable(text),
  }, `${identity} owner`);
  requireFact(facts.owner.decision === 'unknown' || facts.owner.at !== null, identity, 'owner.at', 'is required for a decision');
  requireFact(facts.owner.decision !== 'withdrawn' || facts.owner.reason !== null, identity, 'owner.reason', 'is required for withdrawal');

  const reopeningIds = new Set();
  for (const [index, reopening] of facts.reopenings.entries()) {
    validateFields(reopening, { id: text, sourceRun: text, at: timestamp, severity: text }, `${identity} reopening ${index}`);
    requireFact(!reopeningIds.has(reopening.id), identity, 'reopenings.id', 'must be unique');
    reopeningIds.add(reopening.id);
  }
  for (const [index, wait] of facts.ownerWait.entries()) {
    validateFields(wait, { startedAt: timestamp, endedAt: nullable(timestamp) }, `${identity} ownerWait ${index}`);
    requireFact(wait.endedAt === null || Date.parse(wait.endedAt) >= Date.parse(wait.startedAt), identity, 'ownerWait.endedAt', 'must follow startedAt');
  }
  const runIds = new Set();
  for (const runId of facts.runIds) {
    requireFact(text(runId) && !runIds.has(runId), identity, 'runIds', 'must contain unique run identities');
    runIds.add(runId);
  }
  for (const [index, receipt] of facts.receipts.entries()) validateReceipt(receipt, facts, index);
}

function addGap(gaps, sourceId, field, reason) {
  const key = JSON.stringify([sourceId, field]);
  if (!gaps.has(key)) gaps.set(key, { sourceId, field, reason });
}

const receiptRun = (receipt, facts) => receipt.runId ?? facts.runIds[0];
const logicalTurn = (receipt, facts, sourceId = receipt.sourceId) => JSON.stringify([
  receiptRun(receipt, facts), receipt.source, sourceId,
]);
const attemptKey = (receipt, facts) => JSON.stringify([receiptRun(receipt, facts), receipt.stepIndex, receipt.attempt]);

function selectTurns(facts) {
  const turns = new Map();
  for (const receipt of facts.receipts) {
    const key = logicalTurn(receipt, facts);
    const turn = turns.get(key) ?? {};
    const prior = turn[receipt.phase];
    if (prior) {
      requireFact(isDeepStrictEqual(prior, receipt), `receipt ${receipt.sourceId}`, 'replay', 'must match the original receipt');
    } else {
      turn[receipt.phase] = receipt;
      turns.set(key, turn);
    }
  }

  const replaced = new Map();
  for (const [key, { opened, closed }] of turns) {
    const receipt = closed ?? opened;
    if (receipt.supersedes === null) continue;
    const target = logicalTurn(receipt, facts, receipt.supersedes);
    requireFact(turns.has(target), `receipt ${receipt.sourceId}`, 'supersedes', 'must reference a prior turn');
    replaced.set(key, target);
  }
  for (const key of replaced.keys()) {
    const chain = new Set();
    for (let next = key; replaced.has(next); next = replaced.get(next)) {
      requireFact(!chain.has(next), `objective ${facts.objectiveId}`, 'supersedes', 'must be acyclic');
      chain.add(next);
    }
  }

  const retired = new Set(replaced.values());
  return [...turns.entries()]
    .filter(([key]) => !retired.has(key))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, turn]) => turn);
}

function intervalMs(intervals, breakdown) {
  let end = -Infinity;
  let duration = 0;
  for (const { start, stop, role } of intervals.sort((a, b) => a.start - b.start || a.stop - b.stop)) {
    // Attribute any overlap for one agent to the first interval covering it.
    const addition = Math.max(0, stop - Math.max(start, end));
    duration += addition;
    if (breakdown) breakdown[role] += addition;
    end = Math.max(end, stop);
  }
  return duration;
}

function accountTiming(facts, turns, gaps) {
  const memberAttempts = new Set(turns
    .map(({ opened, closed }) => closed ?? opened)
    .filter((receipt) => receipt.source === 'member')
    .map((receipt) => attemptKey(receipt, facts)));
  const intervals = [];
  const perAgent = new Map();
  const billable = [];
  const coverage = { observed: 0, eligible: 0 };
  for (const turn of turns) {
    const { opened, closed } = turn;
    const receipt = closed ?? opened;
    if (receipt.container) {
      if (!memberAttempts.has(attemptKey(receipt, facts))) {
        coverage.eligible++;
        addGap(gaps, receipt.sourceId, 'memberActivity', 'No member receipt for the container attempt');
      }
      continue;
    }

    coverage.eligible++;
    billable.push(turn);
    for (const { field, reason } of receipt.missing) addGap(gaps, receipt.sourceId, field, reason);
    if (!closed || closed.startedAt === null || closed.endedAt === null) {
      if (receipt.startedAt === null) addGap(gaps, receipt.sourceId, 'startedAt', 'No observed start');
      if (receipt.endedAt === null) addGap(gaps, receipt.sourceId, 'endedAt', 'No terminal timing receipt');
      continue;
    }

    coverage.observed++;
    const interval = { start: Date.parse(closed.startedAt), stop: Date.parse(closed.endedAt), role: closed.role };
    const agent = closed.source === 'member' ?
      JSON.stringify(['member', closed.boardId, closed.memberId]) :
      JSON.stringify(['host', receiptRun(closed, facts)]);
    intervals.push(interval);
    const agentIntervals = perAgent.get(agent) ?? [];
    agentIntervals.push(interval);
    perAgent.set(agent, agentIntervals);
  }
  const breakdown = Object.fromEntries(roles.map((role) => [role, 0]));
  let agentMs = 0;
  for (const intervals of perAgent.values()) agentMs += intervalMs(intervals, breakdown);
  return { billable, agentMs, activeMs: intervalMs(intervals), roles: breakdown, timingCoverage: coverage };
}

function accountCosts(turns, gaps) {
  const costs = new Map();
  const coverage = { observed: 0, eligible: turns.length };
  for (const { opened, closed } of turns) {
    if (!closed || closed.cost === null) {
      addGap(gaps, (closed ?? opened).sourceId, 'cost', 'No observed cost');
      continue;
    }
    coverage.observed++;
    const { currency, amount } = closed.cost;
    costs.set(currency, (costs.get(currency) ?? 0) + amount);
  }
  return {
    costs: [...costs.keys()].sort().map((currency) => ({ currency, amount: costs.get(currency) })),
    costCoverage: coverage,
  };
}

function orderReadings(a, b) {
  return a.time - b.time || a.receipt.sourceSeq - b.receipt.sourceSeq || a.receipt.sourceId.localeCompare(b.receipt.sourceId);
}

function readingTime(receipt) {
  const at = receipt.endedAt ?? receipt.startedAt;
  return at === null ? Infinity : Date.parse(at);
}

function readCumulative(receipt, session, baseline, gaps) {
  const deltas = {};
  for (const counter of counters) {
    const current = receipt.usage[counter];
    const prior = session[counter];
    deltas[counter] = null;
    if (current === null) continue;
    if (prior !== undefined && current < prior) {
      addGap(gaps, receipt.sourceId, `usage.${counter}`, 'Cumulative counter decreased');
      continue;
    }
    session[counter] = current;
    if (baseline) continue;
    if (prior === undefined) {
      addGap(gaps, receipt.sourceId, `usage.${counter}`, 'No earlier session baseline');
      continue;
    }
    deltas[counter] = current - prior;
  }
  return deltas;
}

function accountUsage(turns, gaps) {
  const readings = [];
  for (const { opened, closed } of turns) {
    if (opened?.usage?.basis === 'cumulative') {
      readings.push({ receipt: opened, time: readingTime(opened), baseline: true });
    }
    const receipt = closed ?? opened;
    readings.push({ receipt, time: readingTime(receipt), baseline: false });
  }

  const sessions = new Map();
  const seen = new Map();
  const coverage = { observed: 0, eligible: 0 };
  let totalTokens = null;
  for (const { receipt, baseline } of readings.sort(orderReadings)) {
    const { usage, sessionKey, sourceId, turn } = receipt;
    if (baseline && sessionKey === null) continue;
    if (!baseline) {
      const usageKey = sessionKey !== null && turn !== null && usage?.basis !== 'cumulative' ?
        JSON.stringify([sessionKey, turn]) : null;
      if (usageKey !== null && usage !== null) {
        if (seen.has(usageKey)) {
          if (!isDeepStrictEqual(seen.get(usageKey), usage)) addGap(gaps, sourceId, 'usage', 'Conflicting counters for the same session turn');
          continue;
        }
        seen.set(usageKey, usage);
      }
      coverage.eligible++;
      if (receipt.phase !== 'closed' || usage === null) {
        addGap(gaps, sourceId, 'usage', 'No terminal usage counters');
        continue;
      }
    }

    let delta = usage;
    if (usage.basis === 'cumulative') {
      if (sessionKey === null) {
        addGap(gaps, sourceId, 'sessionKey', 'Cumulative usage requires a session identity');
        continue;
      }
      const session = sessions.get(sessionKey) ?? {};
      delta = readCumulative(receipt, session, baseline, gaps);
      sessions.set(sessionKey, session);
    }
    if (baseline) continue;
    for (const counter of counters) {
      if (usage[counter] === null) addGap(gaps, sourceId, `usage.${counter}`, 'No observed counter');
    }
    if (counters.every((counter) => delta[counter] !== null)) coverage.observed++;
    if (delta.input !== null || delta.output !== null) totalTokens = (totalTokens ?? 0) + (delta.input ?? 0) + (delta.output ?? 0);
  }
  return { totalTokens, tokenCoverage: coverage };
}

function measureObjective(facts, { asOf, windowDays }) {
  const { objectiveId, project, purpose, workflowId, registeredAt, state, runIds, verification, owner } = facts;
  const asOfMs = Date.parse(asOf);
  const verifiedAt = verification.at === null ? null : Date.parse(verification.at);
  const windowEnd = verifiedAt === null ? null : verifiedAt + windowDays * dayMs;
  const reopenings = facts.reopenings
    .filter(({ at }) => Date.parse(at) <= asOfMs)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  const reopenedDuringWindow = reopenings.some(({ at }) => verifiedAt !== null && Date.parse(at) >= verifiedAt && Date.parse(at) < windowEnd);
  const items = { met: 0, missed: 0, unverified: 0 };
  for (const { outcome } of facts.criteria) items[outcome]++;
  const verified = verification.status === 'verified' && verifiedAt <= asOfMs;
  const qualifying = verified && facts.criteria.length > 0 && items.met === facts.criteria.length &&
    !reopenedDuringWindow && owner.decision !== 'withdrawn';
  const mature = unsuccessfulStates.includes(state) ? Date.parse(facts.finishedAt) <= asOfMs :
    state !== 'open' && verified && windowEnd <= asOfMs;

  const gaps = new Map();
  const { billable, timingCoverage, ...timing } = accountTiming(facts, selectTurns(facts), gaps);
  const usage = accountUsage(billable, gaps);
  const costs = accountCosts(billable, gaps);
  const waits = facts.ownerWait.map(({ startedAt, endedAt }) => ({
    start: Date.parse(startedAt), stop: endedAt === null ? asOfMs : Date.parse(endedAt),
  }));
  return {
    objectiveId, project, purpose, workflowId, registeredAt, state, runIds: [...runIds], asOf,
    required: facts.criteria.length, verified: items.met, missed: items.missed, unverified: items.unverified,
    ready: null, held: null,
    ...timing, timingCoverage, ...usage, ...costs,
    wallMs: verifiedAt === null ? null : verifiedAt - Date.parse(registeredAt),
    ownerWaitMs: intervalMs(waits),
    complete: timingCoverage.eligible === timingCoverage.observed,
    qualifying, mature, gaps: [...gaps.values()],
    outcome: { verification: { ...verification }, owner: { ...owner }, reopenings: reopenings.map((link) => ({ ...link })) },
  };
}

export function accountObjective(facts, options) {
  validateFields(options, optionsFields, 'objective accounting options');
  validateFacts(facts);
  return measureObjective(facts, options);
}

export function accountCohort(facts, options) {
  validateFields(options, { ...optionsFields, from: timestamp, to: timestamp, purpose }, 'cohort options', { project: text });
  requireFact(Array.isArray(facts), 'cohort', 'facts', 'must be an array');
  const { from, to, project, purpose: cohortPurpose } = options;
  const start = Date.parse(from);
  const end = Date.parse(to);
  requireFact(end > start, 'cohort options', 'to', 'must follow from');

  const data = [];
  const identity = new Set();
  for (const objective of facts) {
    validateFacts(objective);
    requireFact(!identity.has(objective.objectiveId), 'cohort', 'objectiveId', 'must be unique');
    identity.add(objective.objectiveId);
    const registeredAt = Date.parse(objective.registeredAt);
    if (objective.purpose === cohortPurpose && (project === undefined || objective.project === project) &&
        registeredAt >= start && registeredAt < end) data.push(measureObjective(objective, options));
  }
  data.sort((a, b) => Date.parse(a.registeredAt) - Date.parse(b.registeredAt) || a.objectiveId.localeCompare(b.objectiveId));

  const summary = {
    eligible: data.length, verified: 0, ownerAccepted: 0, ownerWithdrawn: 0, ownerUnknown: 0,
    reopened: 0, unfinished: 0, unsuccessful: 0, items: { met: 0, missed: 0, unverified: 0 },
    agentMs: 0, activeMs: 0, timingCoverage: { observed: 0, eligible: 0 },
    tokenCoverage: { observed: 0, eligible: 0 }, totalTokens: null,
  };
  let denominator = 0;
  let mature = 0;
  for (const result of data) {
    const { verification, owner, reopenings } = result.outcome;
    if (verification.status === 'verified') summary.verified++;
    if (owner.decision === 'accepted') summary.ownerAccepted++;
    if (owner.decision === 'withdrawn') summary.ownerWithdrawn++;
    if (owner.decision === 'unknown') summary.ownerUnknown++;
    if (reopenings.length > 0) summary.reopened++;
    if (result.state === 'open') summary.unfinished++;
    if (unsuccessfulStates.includes(result.state)) summary.unsuccessful++;
    summary.items.met += result.verified;
    summary.items.missed += result.missed;
    summary.items.unverified += result.unverified;
    summary.agentMs += result.agentMs;
    summary.activeMs += result.activeMs;
    for (const field of ['timingCoverage', 'tokenCoverage']) {
      summary[field].observed += result[field].observed;
      summary[field].eligible += result[field].eligible;
    }
    if (result.totalTokens !== null) summary.totalTokens = (summary.totalTokens ?? 0) + result.totalTokens;
    if (result.qualifying) denominator++;
    if (result.mature) mature++;
  }

  let status = 'complete';
  if (summary.timingCoverage.observed < summary.timingCoverage.eligible) status = 'incomplete';
  else if (mature < summary.eligible) status = 'immature';
  else if (denominator === 0) status = 'undefined';
  summary.ratio = {
    status, agentMsPerAccepted: status === 'complete' ? summary.agentMs / denominator : null,
    numeratorMs: summary.agentMs, denominator, eligible: summary.eligible, mature,
  };
  return { summary, data };
}
