/** Pure, issue-scoped recovery decisions (§7). The journal is the source of attempt history. */
import { demand, integer, isObject, text } from './guard.js';
import { MEMBER_STATUS, PIECE_STATUS } from './board/rows.js';

const STAGES = ['repair', 'redesign', 'specialist', 'owner'];
const STATES = ['ready', 'active', 'awaiting', 'held', 'uncertain', 'resolved'];
const OUTCOMES = ['merged', 'failed', 'unable', 'verified'];
const REASONS = ['specialist_failed', 'no_specialist', 'owner_attempt_failed'];
const GONE = ['retired', 'failed'];
const IDLE = ['idle', 'waiting'];
const LINKS = { alias: 'aliases', check: 'checkIds', issue: 'issueIds', piece: 'pieces' };
const whole = (value, field, least = 0, most = Number.MAX_SAFE_INTEGER) => integer(value, field, least, most);
const nullableText = (value, field) => value === null ? null : text(value, field);

function object(value, field) {
  demand(isObject(value), `${field} must be an object`);
  return value;
}

function oneOf(value, field, values) {
  demand(values.includes(value), `${field} must be one of ${values.join(', ')}`);
  return value;
}

function list(value, field, check) {
  demand(Array.isArray(value), `${field} must be a list`);
  value.forEach((item, index) => check(item, `${field}[${index}]`));
  return value;
}

const texts = (value, field) => list(value, field, text);
const keyOf = value => value.normalize('NFKC').toLowerCase().replace(/\s/gu, '');
const append = (items, value) => { if (!items.includes(value)) items.push(value); };
const stageOf = used => STAGES[Math.min(used, 2)];

function example(value, field) {
  object(value, field);
  text(value.name, `${field}.name`);
  oneOf(value.outcome, `${field}.outcome`, ['fail', 'pass']);
}

function priorFailure(value, field) {
  object(value, field);
  oneOf(value.stage, `${field}.stage`, STAGES);
  text(value.approach, `${field}.approach`);
}

function diagnosisFields(value, field) {
  object(value, field);
  for (const name of ['digest', 'missed', 'approach', 'why']) text(value[name], `${field}.${name}`);
  if (Array.isArray(value.callers)) texts(value.callers, `${field}.callers`);
  else text(value.callers, `${field}.callers`);
  list(value.regressions, `${field}.regressions`, (row, label) => {
    object(row, label);
    text(row.case, `${label}.case`);
    text(row.test, `${label}.test`);
  });
}

function holdFields(value, field) {
  object(value, field);
  whole(value.generation, `${field}.generation`, 1);
  oneOf(value.reason, `${field}.reason`, REASONS);
  text(value.questionId, `${field}.questionId`);
}

function chainIdentity(value, field) {
  object(value, field);
  text(value.id, `${field}.id`);
  text(value.key, `${field}.key`);
  for (const name of ['aliases', 'checkIds']) texts(value[name], `${field}.${name}`);
  list(value.cases, `${field}.cases`, example);
}

function checkedChain(value) {
  chainIdentity(value, 'chain');
  whole(value.episode, 'chain.episode', 1);
  for (const name of ['reopens', 'risk', 'originalOwner', 'reconciledTo']) nullableText(value[name], `chain.${name}`);
  oneOf(value.source, 'chain.source', ['verify', 'crew']);
  whole(value.used, 'chain.used', 0, 3);
  for (const name of ['issueIds', 'pieces', 'evidenceIds', 'outcomeEvidenceIds']) texts(value[name], `chain.${name}`);
  oneOf(value.stage, 'chain.stage', STAGES);
  oneOf(value.state, 'chain.state', STATES);
  list(value.priorFailed, 'chain.priorFailed', priorFailure);
  list(value.diagnoses, 'chain.diagnoses', diagnosisFields);
  list(value.attempts, 'chain.attempts', (item, field) => {
    attemptFields(item, field);
    nullableText(item.replaces, `${field}.replaces`);
  });
  if (value.hold !== null) {
    holdFields(value.hold, 'chain.hold');
    demand(typeof value.hold.answered === 'boolean', 'chain.hold.answered must be boolean');
  }
}

function attemptFields(value, field) {
  object(value, field);
  whole(value.n, `${field}.n`, 1);
  oneOf(value.stage, `${field}.stage`, STAGES);
  text(value.assignee, `${field}.assignee`);
  oneOf(value.result, `${field}.result`, [null, ...OUTCOMES]);
  nullableText(value.evidence, `${field}.evidence`);
}

function newChain(id, fields, chains) {
  text(fields.key, 'repair_chain.key');
  for (const name of ['risk', 'reopens', 'originalOwner']) nullableText(fields[name], `repair_chain.${name}`);
  whole(fields.episode, 'repair_chain.episode', 1);
  whole(fields.used, 'repair_chain.used', 0, 3);
  oneOf(fields.source, 'repair_chain.source', ['verify', 'crew']);
  list(fields.priorFailed, 'repair_chain.priorFailed', priorFailure);
  if (fields.reopens !== null) {
    const prior = chains.get(fields.reopens);
    demand(prior?.state === 'resolved' && prior.reconciledTo === null && fields.episode === prior.episode + 1,
      'repair_chain.reopens requires a verified closure of the previous episode');
  }
  const { key, episode, reopens, risk, source, originalOwner, used, priorFailed } = fields;
  return {
    id, key, episode, reopens, risk, source, originalOwner, used,
    priorFailed: priorFailed.map(item => ({ ...item })),
    aliases: [], checkIds: [], issueIds: [], cases: [], pieces: [], attempts: [],
    stage: stageOf(used), state: used === 3 ? 'held' : 'ready', diagnoses: [], hold: null,
    evidenceIds: [], outcomeEvidenceIds: [], reconciledTo: null,
  };
}

function nextState(chain, result) {
  if (result === 'verified') return { stage: chain.stage, state: 'resolved', hold: null };
  if (chain.stage === 'specialist' || chain.stage === 'owner') {
    const reason = chain.stage === 'owner' ? 'owner_attempt_failed' : 'specialist_failed';
    return { stage: chain.stage, state: 'held', hold: { generation: (chain.hold?.generation ?? 0) + 1, reason } };
  }
  const stage = STAGES[STAGES.indexOf(chain.stage) + 1];
  return { stage, state: 'ready', hold: null };
}

function readOutcome(chain, body) {
  whole(body.n, 'repair_outcome.n', 1);
  oneOf(body.result, 'repair_outcome.result', OUTCOMES);
  text(body.evidence, 'repair_outcome.evidence');
  nullableText(body.reason, 'repair_outcome.reason');
  if (chain.outcomeEvidenceIds.includes(body.evidence)) return;
  const current = chain.attempts.at(-1);
  // A carried failure can be closed by proof in a new round without starting local work.
  demand(body.n === current?.n || (body.result === 'verified' && body.n === chain.used + 1 && !current),
    'repair_outcome.n must identify the current attempt or a verified closure without an attempt');
  if (body.result !== 'verified') {
    demand(current.result === null || current.result === 'merged', 'repair_outcome requires an unresolved attempt');
  }
  append(chain.evidenceIds, body.evidence);
  append(chain.outcomeEvidenceIds, body.evidence);
  if (current) {
    current.result = body.result;
    current.evidence = body.evidence;
  }
  if (body.result === 'merged') {
    chain.state = 'awaiting';
    return;
  }
  const next = nextState(chain, body.result);
  chain.stage = next.stage;
  // A hold only exists once its owner question is written. Leave the last generation in
  // place until that row arrives, so replay can distinguish an older answered hold.
  chain.state = next.state;
  if (body.result === 'verified') chain.hold = null;
}

function readAttempt(chain, body) {
  whole(body.n, 'repair_attempt.n', 1);
  oneOf(body.stage, 'repair_attempt.stage', STAGES);
  text(body.assignee, 'repair_attempt.assignee');
  nullableText(body.replaces, 'repair_attempt.replaces');
  texts(body.pieces, 'repair_attempt.pieces');
  const { n, stage, assignee, replaces } = body;
  const previous = chain.attempts.at(-1);
  if (previous?.n === n) {
    demand(chain.state === 'active' && previous.result === null && stage === previous.stage
      && replaces === previous.assignee && assignee !== replaces,
    'repair_attempt replacement must keep the existing active attempt and replace its present assignee');
    previous.assignee = assignee;
    previous.replaces = replaces;
    body.pieces.forEach(id => append(chain.pieces, id));
    return;
  }
  demand(n === (previous?.n ?? chain.used) + 1, 'repair_attempt.n must be the next attempt number');
  demand(stage === chain.stage && chain.state === 'ready', 'repair_attempt requires the ready stage');
  if (stage === 'owner') {
    demand(chain.hold?.answered, 'repair_attempt requires an owner answer');
  } else {
    demand(chain.used < 3, 'repair_attempt exceeds the automatic attempt limit');
    chain.used = n;
  }
  chain.attempts.push({ n, stage, assignee, replaces, result: null, evidence: null });
  body.pieces.forEach(id => append(chain.pieces, id));
  chain.state = 'active';
}

function readHold(chain, body) {
  holdFields(body, 'repair_hold');
  text(body.question, 'repair_hold.question');
  texts(body.options, 'repair_hold.options');
  texts(body.remaining, 'repair_hold.remaining');
  whole(body.attempts, 'repair_hold.attempts');
  if (body.generation === chain.hold?.generation) {
    demand(chain.state === 'held' && !chain.hold.answered && body.reason === chain.hold.reason,
      'repair_hold renewal requires the current unanswered hold');
    chain.hold.questionId = body.questionId;
    return;
  }
  demand(body.generation === (chain.hold?.generation ?? 0) + 1, 'repair_hold.generation must advance by one');
  chain.hold = { generation: body.generation, reason: body.reason, questionId: body.questionId, answered: false };
  chain.state = 'held';
}

function readAnswer(chain, body) {
  text(body.questionId, 'repair_answer.questionId');
  whole(body.generation, 'repair_answer.generation', 1);
  nullableText(body.operationId, 'repair_answer.operationId');
  text(body.answer, 'repair_answer.answer');
  oneOf(body.via, 'repair_answer.via', ['host', 'terminal']);
  demand(chain.state === 'held' && !chain.hold?.answered && chain.hold?.questionId === body.questionId
    && chain.hold.generation === body.generation, 'repair_answer requires the current unanswered hold');
  chain.hold.answered = true;
  chain.stage = 'owner';
  chain.state = 'ready';
}

function readReconciliation(chain, body, chains) {
  nullableText(body.sameAs, 'repair_reconciled.sameAs');
  text(body.reason, 'repair_reconciled.reason');
  demand(chain.state === 'uncertain', 'repair_reconciled requires an uncertain rule');
  if (body.sameAs === null) {
    chain.state = 'ready';
    return;
  }
  const known = chains.get(body.sameAs);
  demand(known && known !== chain && known.reconciledTo === null, 'repair_reconciled.sameAs must identify the primary rule');
  append(known.aliases, chain.key);
  for (const target of [...Object.values(LINKS), 'evidenceIds']) {
    chain[target].forEach(value => append(known[target], value));
  }
  for (const item of chain.cases) appendCase(known, item);
  chain.reconciledTo = known.id;
  chain.state = 'resolved';
}

function appendCase(chain, item) {
  const known = chain.cases.find(one => keyOf(one.name) === keyOf(item.name));
  if (!known) chain.cases.push({ name: item.name, outcome: item.outcome });
  // A control that failed once is a failure from then on.
  else if (item.outcome === 'fail') known.outcome = 'fail';
}

function applyRecord(chain, kind, body, chains) {
  switch (kind) {
    case 'repair_link': {
      const target = LINKS[oneOf(body.type, 'repair_link.type', Object.keys(LINKS))];
      append(chain[target], text(body.value, 'repair_link.value'));
      break;
    }
    case 'repair_example':
      example(body, kind);
      append(chain.evidenceIds, text(body.evidence, 'repair_example.evidence'));
      appendCase(chain, body);
      break;
    case 'repair_attempt':
      readAttempt(chain, body);
      break;
    case 'repair_diagnosis': {
      diagnosisFields(body, kind);
      const { digest, missed, approach, why, callers, regressions } = body;
      chain.diagnoses.push({ digest, missed, approach, why, callers: structuredClone(callers), regressions: structuredClone(regressions) });
      break;
    }
    case 'repair_outcome':
      readOutcome(chain, body);
      break;
    case 'repair_uncertain':
      texts(body.candidates, 'repair_uncertain.candidates');
      chain.state = 'uncertain';
      break;
    case 'repair_reconciled':
      readReconciliation(chain, body, chains);
      break;
    case 'repair_pending':
      oneOf(body.stage, 'repair_pending.stage', ['specialist']);
      oneOf(body.shortfall, 'repair_pending.shortfall', ['total', 'minutes', 'tokens']);
      nullableText(body.questionId, 'repair_pending.questionId');
      break;
    case 'repair_hold':
      readHold(chain, body);
      break;
    case 'repair_answer':
      readAnswer(chain, body);
      break;
    default:
      throw new TypeError('unknown recovery record kind');
  }
}

function validateScope(body) {
  whole(body.ready, 'recovery_scope.ready');
  whole(body.held, 'recovery_scope.held');
  list(body.holds, 'recovery_scope.holds', (scope, field) => {
    object(scope, field);
    text(scope.ruleId, `${field}.ruleId`);
    for (const name of ['pieces', 'dependants', 'free']) texts(scope[name], `${field}.${name}`);
  });
}

export function foldChains(records) {
  const chains = new Map();
  let latest = 0;
  list(records, 'records', (row, field) => {
    object(row, field);
    latest = whole(row.seq, `${field}.seq`, latest + 1);
    const kind = text(row.kind, `${field}.kind`);
    const id = text(row.subject, `${field}.subject`);
    text(row.actor, `${field}.actor`);
    const body = object(row.body, `${field}.body`);
    whole(body.version, `${field}.body.version`, 1, 1);
    if (body.link !== null) {
      object(body.link, `${field}.body.link`);
      text(body.link.workflowRunId, `${field}.body.link.workflowRunId`);
      whole(body.link.stepIndex, `${field}.body.link.stepIndex`, 0, 32);
      whole(body.link.attempt, `${field}.body.link.attempt`, 1);
    }
    whole(body.round, `${field}.body.round`, 1);
    if (kind === 'recovery_scope') {
      demand(id === 'board', 'recovery_scope.subject must be board');
      validateScope(body);
      return;
    }
    if (kind === 'repair_chain') {
      demand(!chains.has(id), 'repair_chain.subject must be a new rule id');
      const chain = newChain(id, body, chains);
      chains.set(id, chain);
      return;
    }
    const chain = chains.get(id);
    demand(chain, 'recovery record subject must identify a known rule');
    if (kind === 'repair_answer') demand(row.actor === 'owner', 'repair_answer.actor must be owner');
    applyRecord(chain, kind, body, chains);
  });
  return chains;
}

export function advance(input, transition) {
  const chain = object(input, 'chain');
  checkedChain(chain);
  object(transition, 'transition');
  const result = oneOf(transition.result, 'transition.result', ['failed', 'unable', 'verified']);
  const evidence = text(transition.evidence, 'transition.evidence');
  const seen = chain.outcomeEvidenceIds.includes(evidence) || chain.attempts.some(attempt => attempt.evidence === evidence);
  const current = chain.attempts.at(-1);
  if (seen || !['active', 'awaiting'].includes(chain.state) || current?.stage !== chain.stage
    || (current.result !== null && current.result !== 'merged')) {
    return { changed: false, stage: chain.stage, state: chain.state, hold: chain.hold };
  }
  return { changed: true, ...nextState(chain, result) };
}

function failuresOf(cases) {
  return new Set(cases.filter(one => one.outcome === 'fail').map(one => keyOf(one.name)));
}

export function matchRule(input) {
  const { given, chains } = object(input, 'matchRule');
  object(given, 'given');
  const key = keyOf(text(given.key, 'given.key'));
  const checks = texts(given.checkIds, 'given.checkIds');
  const cases = failuresOf(list(given.cases, 'given.cases', example));
  const candidates = chains instanceof Map ? [...chains.values()] : chains;
  list(candidates, 'chains', checkedChain);

  // Prefer the current episode if the same rule has already been reopened.
  const superseded = new Set(candidates.map(candidate => candidate.reopens));
  const live = candidates.filter(candidate => !superseded.has(candidate.id) && !candidate.reconciledTo);
  const same = [];
  const partial = [];
  for (const chain of live) {
    const prior = failuresOf(chain.cases);
    const overlapping = [...cases].filter(name => prior.has(name)).length;
    if ([chain.key, ...chain.aliases].some(alias => keyOf(alias) === key)
      || checks.some(id => chain.checkIds.includes(id))
      || (overlapping > 0 && overlapping === cases.size && overlapping === prior.size)) {
      same.push(chain);
    } else if (overlapping > 0) {
      partial.push(chain);
    }
  }
  if (same.length === 1) return { match: 'same', ruleId: same[0].id };
  const doubtful = same.length > 1 ? same : partial;
  if (doubtful.length) {
    const ids = doubtful.map(one => one.id);
    return { match: 'uncertain', ruleId: ids.length === 1 ? ids[0] : null, candidates: ids };
  }
  return { match: 'new', ruleId: null };
}

function configFields(value, field) {
  object(value, field);
  for (const name of ['name', 'provider', 'model']) text(value[name], `${field}.${name}`);
  nullableText(value.effort, `${field}.effort`);
  whole(value.count, `${field}.count`, 1, 8);
}

function memberFields(value, field) {
  object(value, field);
  text(value.id, `${field}.id`);
  oneOf(value.status, `${field}.status`, MEMBER_STATUS);
  demand(typeof value.resting === 'boolean', `${field}.resting must be boolean`);
  nullableText(value.pieceId, `${field}.pieceId`);
  configFields(value.config, `${field}.config`);
}

const available = member => member && member.id !== 'reporter' && !GONE.includes(member.status) && !member.resting;
const canWake = member => available(member) && IDLE.includes(member.status) && member.pieceId === null;
function gone(members, id) {
  const member = members.find(one => one.id === id);
  return !member || GONE.includes(member.status);
}
/** An attempt whose holder is no longer a member goes on with another one, under the same number. */
const abandoned = (chain, members) => chain.state === 'active' && gone(members, chain.attempts.at(-1).assignee);
const allowed = (replaces = null) => ({ ok: true, reason: null, replaces });
const refused = reason => ({ ok: false, reason, replaces: null });

function approaches(chain) {
  return [...chain.priorFailed, ...chain.diagnoses].map(item => keyOf(item.approach));
}

export function authorise(input) {
  const { chain, members, memberId } = object(input, 'authorise');
  checkedChain(chain);
  list(members, 'members', memberFields);
  text(memberId, 'memberId');
  const member = members.find(one => one.id === memberId);
  if (!available(member)) return refused('Member is unavailable');
  const left = abandoned(chain, members);
  if (chain.state !== 'ready' && !left) return refused('The rule has no ready attempt');
  if (left && chain.stage !== 'specialist') return allowed(chain.attempts.at(-1).assignee);
  if (chain.stage === 'owner') {
    return chain.hold?.answered ? allowed() : refused('An owner answer is required');
  }
  if (chain.used >= 3 && !left) return refused('The automatic attempts are exhausted');
  if (chain.stage === 'specialist') {
    const participants = chain.attempts.flatMap(attempt => [attempt.assignee, attempt.replaces]);
    return chain.originalOwner === memberId || participants.includes(memberId)
      ? refused('The specialist must be fresh to this rule') : allowed(left ? chain.attempts.at(-1).assignee : null);
  }
  const replacement = chain.attempts.findLast(attempt => attempt.replaces !== null);
  const responsible = replacement?.assignee ?? chain.originalOwner ?? chain.attempts[0]?.assignee ?? null;
  if (responsible === null || responsible === memberId) return allowed();
  if (!available(members.find(one => one.id === responsible))) return allowed(responsible);
  return refused(`This attempt belongs to ${responsible}`);
}

export function pickSpecialist(input) {
  const { chain, members, workers, limits, started, granted, configs } = object(input, 'pickSpecialist');
  checkedChain(chain);
  list(members, 'members', memberFields);
  texts(workers, 'workers');
  object(limits, 'limits');
  whole(limits.active, 'limits.active', 1);
  whole(limits.total, 'limits.total', 1);
  whole(started, 'started');
  object(granted, 'granted');
  whole(granted.total, 'granted.total');
  list(configs, 'configs', configFields);
  const decision = (action, fields = {}) => ({
    action, memberId: null, config: null, retire: null, shortfall: null, ...fields,
  });
  const due = chain.state === 'ready' ? chain.used < 3 : abandoned(chain, members);
  if (chain.stage !== 'specialist' || !due) return decision('none');

  const active = members.filter(member => member.id !== 'reporter' && !GONE.includes(member.status));
  const previous = new Set([
    ...workers, chain.originalOwner, ...chain.attempts.flatMap(attempt => [attempt.assignee, attempt.replaces]),
  ]);
  const lastWorker = chain.attempts.at(-1)?.assignee ?? chain.originalOwner;
  const previousConfig = members.find(member => member.id === lastWorker)?.config.name;
  const idle = active.filter(canWake);
  const fresh = idle.filter(member => !previous.has(member.id));
  const candidate = fresh.find(member => member.config.name !== previousConfig) ?? fresh[0];
  if (candidate) return decision('wake', { memberId: candidate.id, config: candidate.config });

  const freshBusy = active.some(member => available(member) && !previous.has(member.id));
  if (!configs.length) return decision(freshBusy ? 'wait' : 'none');
  if (started >= limits.total + granted.total) return freshBusy ? decision('wait') : decision('capacity', { shortfall: 'total' });
  const needsPlace = active.length >= limits.active;
  if (needsPlace && !idle.length) return decision('wait');
  const config = configs.find(one => one.name !== previousConfig) ?? configs[0];
  return decision('recruit', { config, retire: needsPlace ? idle[0].id : null });
}

/** The recorded cases a diagnosis names no regression for: those found after it, once it was accepted. */
export function casesWithoutRegression(chain, diagnosis) {
  const regressions = new Set(diagnosis.regressions.map(item => keyOf(item.case)));
  return chain.cases.map(one => one.name).filter(name => !regressions.has(keyOf(name)));
}

export function diagnosisProblem(input) {
  const { chain, diagnosis } = object(input, 'diagnosisProblem');
  checkedChain(chain);
  diagnosisFields(diagnosis, 'diagnosis');
  if (approaches(chain).includes(keyOf(diagnosis.approach))) return 'The approach must change';
  if (chain.diagnoses.some(prior => prior.digest === diagnosis.digest || keyOf(prior.missed) === keyOf(diagnosis.missed))) {
    return 'The causal diagnosis must change';
  }
  if (casesWithoutRegression(chain, diagnosis).length > 0) return 'Every recorded case needs a regression';
  return null;
}

export function holdScope(input) {
  const { pieces, heldIds } = object(input, 'holdScope');
  list(pieces, 'pieces', (value, field) => {
    object(value, field);
    text(value.id, `${field}.id`);
    oneOf(value.status, `${field}.status`, PIECE_STATUS);
    texts(value.depends_on, `${field}.depends_on`);
    texts(value.merge_after, `${field}.merge_after`);
  });
  texts(heldIds, 'heldIds');

  const unfinished = pieces.filter(piece => !['merged', 'dropped'].includes(piece.status));
  const downstream = new Map();
  for (const piece of unfinished) {
    for (const prerequisite of new Set([...piece.depends_on, ...piece.merge_after])) {
      if (!downstream.has(prerequisite)) downstream.set(prerequisite, []);
      downstream.get(prerequisite).push(piece.id);
    }
  }
  const roots = new Set(heldIds);
  const held = unfinished.filter(piece => roots.has(piece.id)).map(piece => piece.id);
  const blocked = new Set(held);
  const queue = [...held];
  for (const id of queue) {
    for (const dependant of downstream.get(id) ?? []) {
      if (!blocked.has(dependant)) {
        blocked.add(dependant);
        queue.push(dependant);
      }
    }
  }
  return {
    held,
    dependants: unfinished.filter(piece => blocked.has(piece.id) && !roots.has(piece.id)).map(piece => piece.id),
    free: unfinished.filter(piece => !blocked.has(piece.id)).map(piece => piece.id),
  };
}
