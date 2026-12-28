import { createHash } from 'node:crypto';

const PREFIX = 'adaptive-learning:v1:';
const POOL_KEY = PREFIX + 'pool';
const JOB_PREFIX = PREFIX + 'job:';
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const JUDGEMENTS = ['supported', 'disputed', 'insufficient'];
const SELECTIONS = ['different_model', 'same_model'];
const STAGES = ['queued', 'working', 'unavailable', 'assessed', 'stale', 'withdrawn'];
const AREAS = ['baseline', 'alternatives', 'effectiveness', 'qualityRisk', 'controls', 'cost', 'reversibility'];
const pendingReason = 'Awaiting an independent review.';
const unavailableReason = 'Independent reviewer unavailable. This binding will not be solicited again.';
const staleReason = 'The proposal, evidence, baseline or trusted reviewer eligibility changed.';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && ID.test(value);
const isDigest = value => typeof value === 'string' && DIGEST.test(value);
const isRevision = (value, min = 1) => Number.isSafeInteger(value) && value >= min;
const isText = (value, max = 1000) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function assert(condition, identity, field, expectation) {
  if (!condition) throw new TypeError(`${identity}: ${field} ${expectation}`);
}

function conflict(message) {
  return Object.assign(new Error(message), { status: 409, statusCode: 409 });
}

export function validateTrustedPool(body) {
  if (!isObject(body)) return [{ field: 'body', message: 'Expected an object' }];
  const errors = [];
  const issue = (field, message) => errors.push({ field, message });
  for (const field of Object.keys(body)) {
    if (!['revision', 'agents'].includes(field)) issue(field, 'Unexpected trusted pool field');
  }
  if (!isRevision(body.revision, 0)) issue('revision', 'Expected a nonnegative revision');
  if (!Array.isArray(body.agents) || body.agents.length > 32) {
    issue('agents', 'Select at most 32 saved profiles');
    return errors;
  }
  const seen = new Set();
  for (const [index, entry] of body.agents.entries()) {
    const field = `agents[${index}]`;
    if (!isObject(entry)) {
      issue(field, 'Expected a saved profile reference');
      continue;
    }
    for (const name of Object.keys(entry)) {
      if (!['agentId', 'agentRevision'].includes(name)) issue(field + '.' + name, 'Unexpected profile reference field');
    }
    if (!isId(entry.agentId)) issue(field + '.agentId', 'Expected a saved profile ID');
    else if (seen.has(entry.agentId)) issue(field + '.agentId', 'Duplicate profile');
    else seen.add(entry.agentId);
    if (!isRevision(entry.agentRevision)) issue(field + '.agentRevision', 'Expected a positive profile revision');
  }
  return errors;
}

function validateProfile(profile, key) {
  assert(isObject(profile), key, 'profile', 'must be an object');
  assert(isId(profile.agentId), key, 'agentId', 'must be a valid ID');
  assert(isRevision(profile.agentRevision), key, 'agentRevision', 'must be positive');
  assert(isText(profile.provider, 128), key, 'provider', 'must name a provider');
  assert(isText(profile.model, 128), key, 'model', 'must identify a model');
  assert(profile.effort === null || (typeof profile.effort === 'string' && profile.effort.length <= 128),
    key, 'effort', 'must be a bounded string or null');
  assert(isText(profile.identity, 256), key, 'identity', 'must identify an agent');
  assert(typeof profile.available === 'boolean', key, 'available', 'must be boolean');
  if (Object.hasOwn(profile, 'canonicalModel')) {
    assert(isText(profile.canonicalModel, 128), key, 'canonicalModel', 'must identify the underlying model');
  }
  return profile;
}

function resolveSavedProfile(resolveProfile, agentId) {
  const profile = resolveProfile(agentId);
  if (profile === null) return null;
  validateProfile(profile, `saved profile ${agentId}`);
  assert(profile.agentId === agentId, `saved profile ${agentId}`, 'agentId', 'must match the requested profile');
  return profile;
}

const reference = ({ agentId, agentRevision }) => ({ agentId, agentRevision });

function modelIdentity({ model, canonicalModel }) {
  // Preset models may be provider-qualified or use a provider-specific version/date spelling.
  const bare = (canonicalModel ?? model).toLowerCase().split('/').at(-1);
  return bare
    .replace(/[-_]latest$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/\./g, '-');
}

function sameModel(left, right) {
  const a = modelIdentity(left);
  const b = modelIdentity(right);
  const claudeFamilyAlias = /^(sonnet|opus|haiku)$/;
  return a === b || (claudeFamilyAlias.test(a) && b.startsWith('claude-' + a + '-'))
    || (claudeFamilyAlias.test(b) && a.startsWith('claude-' + b + '-'));
}

const profileBinding = profile => profile === null ? null : [
  profile.agentId, profile.agentRevision, profile.identity, profile.provider, modelIdentity(profile), profile.effort,
];

function selectFromProfiles(pool, proposer, profiles) {
  if (proposer === null) return { reviewer: null, selection: null, reason: 'The proposer identity is unavailable.' };
  const eligible = profiles.filter((profile, index) => profile !== null
    && profile.agentRevision === pool.agents[index].agentRevision
    && profile.available
    && profile.agentId !== proposer.agentId
    && profile.identity !== proposer.identity);
  const differentModel = eligible.find(profile => !sameModel(profile, proposer));
  if (differentModel) {
    return { reviewer: differentModel, selection: 'different_model', reason: 'Selected the first eligible trusted profile using a different model.' };
  }
  if (eligible[0]) {
    return { reviewer: eligible[0], selection: 'same_model', reason: 'Selected the first eligible independent trusted profile using the same model.' };
  }
  return { reviewer: null, selection: null, reason: 'No independent trusted profile is currently eligible.' };
}

export function selectTrustedReviewer(pool, proposer, resolveProfile) {
  const [issue] = validateTrustedPool(pool);
  if (issue) assert(false, 'trusted pool', issue.field, issue.message);
  if (proposer !== null) validateProfile(proposer, 'proposer');
  assert(typeof resolveProfile === 'function', 'trusted pool', 'resolveProfile', 'must be a function');
  return selectFromProfiles(pool, proposer, pool.agents.map(({ agentId }) => resolveSavedProfile(resolveProfile, agentId)));
}

function validateRefIds(value, identity, field, allowed = null) {
  assert(Array.isArray(value) && value.length <= 100, identity, field, 'must contain at most 100 evidence IDs');
  const seen = new Set();
  for (const [index, id] of value.entries()) {
    assert(isId(id) && !seen.has(id) && (allowed === null || allowed.has(id)),
      identity, `${field}[${index}]`, 'must reference distinct evidence in this review');
    seen.add(id);
  }
}

function validateProposal(proposal) {
  assert(isObject(proposal), 'corroboration proposal', 'proposal', 'must be an object');
  assert(isId(proposal.proposalId), 'corroboration proposal', 'proposalId', 'must be a valid ID');
  const identity = `proposal ${proposal.proposalId}`;
  assert(isRevision(proposal.proposalRevision), identity, 'proposalRevision', 'must be positive');
  assert(['current', 'withdrawn'].includes(proposal.status), identity, 'status', 'must be current or withdrawn');
  assert(isText(proposal.problem, 4000), identity, 'problem', 'must be bounded nonblank text');
  assert(isText(proposal.change, 32768), identity, 'change', 'must be bounded nonblank text');
  assert(isText(proposal.baselineFingerprint, 512), identity, 'baselineFingerprint', 'must identify the baseline');
  if (proposal.proposer !== null) validateProfile(proposal.proposer, identity);
  assert(Array.isArray(proposal.evidence) && proposal.evidence.length >= 1 && proposal.evidence.length <= 100,
    identity, 'evidence', 'must contain 1 to 100 references');
  for (const [index, entry] of proposal.evidence.entries()) {
    assert(isObject(entry), identity, `evidence[${index}]`, 'must be a reference object');
    assert(isText(entry.summary, 4000), identity, `evidence[${index}].summary`, 'must be bounded nonblank text');
  }
  validateRefIds(proposal.evidence.map(entry => entry.id), identity, 'evidence');
  return proposal;
}

function validateReport(report, identity, evidenceIds) {
  assert(isObject(report), identity, 'report', 'must be an object');
  assert(JUDGEMENTS.includes(report.judgement), identity, 'judgement', 'must be a supported review judgement');
  assert(isText(report.reason), identity, 'reason', 'must be bounded nonblank text');
  validateRefIds(report.evidence, identity, 'evidence', new Set(evidenceIds));
  assert(report.evidence.length >= 1, identity, 'evidence', 'must cite at least one source');
  assert(isObject(report.assessment), identity, 'assessment', 'must be an object');
  for (const area of AREAS) {
    assert(isText(report.assessment[area]), identity, `assessment.${area}`, 'must be bounded nonblank text');
  }
  return {
    judgement: report.judgement, reason: report.reason, evidence: report.evidence,
    assessment: Object.fromEntries(AREAS.map(area => [area, report.assessment[area]])),
  };
}

function decode(raw, key) {
  let payload;
  try { payload = JSON.parse(raw); }
  catch { throw new TypeError(`adaptive learning ${key}: invalid JSON`); }
  assert(isObject(payload) && payload.version === 1, key, 'version', 'must be 1');
  return payload;
}

function decodeJob(raw, key) {
  const row = decode(raw, key);
  assert(isId(row.proposalId), key, 'proposalId', 'must be a valid ID');
  assert(isDigest(row.binding) && key === jobKey(row), key, 'binding', 'must match this job');
  assert(isDigest(row.evidenceBinding), key, 'evidenceBinding', 'must be a digest');
  assert(isRevision(row.proposalRevision), key, 'proposalRevision', 'must be positive');
  assert(isRevision(row.poolRevision, 0), key, 'poolRevision', 'must be nonnegative');
  assert(STAGES.includes(row.stage), key, 'stage', 'must be a known job stage');
  assert(isText(row.reason), key, 'reason', 'must be bounded nonblank text');
  validateRefIds(row.sourceEvidence, key, 'sourceEvidence');
  assert(row.sourceEvidence.length >= 1, key, 'sourceEvidence', 'must cite at least one source');
  if (row.reviewer === null) {
    assert(row.selection === null && row.selectionReason === null, key, 'selection', 'requires a reviewer');
    assert(!['working', 'assessed', 'unavailable'].includes(row.stage), key, 'reviewer', 'is required for an assigned job');
  } else {
    assert(isObject(row.reviewer), key, 'reviewer', 'must be a reference');
    assert(isId(row.reviewer.agentId), key, 'reviewer.agentId', 'must be a valid ID');
    assert(isRevision(row.reviewer.agentRevision), key, 'reviewer.agentRevision', 'must be positive');
    assert(SELECTIONS.includes(row.selection), key, 'selection', 'must be a known selection');
    assert(isText(row.selectionReason), key, 'selectionReason', 'must be bounded nonblank text');
  }
  if (row.stage === 'assessed') row.report = validateReport(row.report, key, row.sourceEvidence);
  else assert(row.report === null, key, 'report', 'must be null before assessment');
  return row;
}

const proposalKey = proposalId => JOB_PREFIX + encodeURIComponent(proposalId) + ':';
const jobKey = ({ proposalId, binding }) => proposalKey(proposalId) + binding;

function view(job, active) {
  const report = job.report;
  const status = job.stage === 'assessed'
    ? (report.judgement === 'supported' ? 'corroborated' : report.judgement)
    : (['stale', 'withdrawn'].includes(job.stage) ? job.stage : 'pending');
  const contraryEvidence = report && report.judgement !== 'supported' ? report.evidence : [];
  const supportingEvidence = report?.judgement === 'supported' ? report.evidence : job.sourceEvidence;
  return {
    proposalId: job.proposalId, proposalRevision: job.proposalRevision, poolRevision: job.poolRevision,
    status, reviewer: job.reviewer, selection: job.selection, selectionReason: job.selectionReason,
    judgement: report?.judgement ?? null,
    reason: job.stage === 'working' && !active ? unavailableReason : job.reason,
    evidence: [...new Set([...supportingEvidence, ...contraryEvidence])],
    supportingEvidence, contraryEvidence, assessment: report?.assessment ?? null,
  };
}

export function createAdaptiveLearning({
  db, resolveProfile, reviewIndependent, canReview = () => true,
  getSavedProfileRevision = id => resolveSavedProfile(resolveProfile, id)?.agentRevision ?? null,
}) {
  for (const [field, fn] of Object.entries({ resolveProfile, reviewIndependent, canReview, getSavedProfileRevision,
    prepare: db?.prepare, transaction: db?.transaction })) {
    assert(typeof fn === 'function', 'adaptive learning', field, 'must be a function');
  }
  // Reserved keys cannot collide with run UUIDs in the existing Improvement Loop journal.
  const read = db.prepare('SELECT signature FROM improvement_seen WHERE run=?').pluck();
  const write = db.prepare(`INSERT INTO improvement_seen (run,signature) VALUES (?,?)
    ON CONFLICT(run) DO UPDATE SET signature=excluded.signature`);
  const latest = db.prepare('SELECT run,signature FROM improvement_seen WHERE run GLOB ? ORDER BY rowid DESC LIMIT 1');
  const contrary = db.prepare(`SELECT run,signature FROM improvement_seen WHERE run GLOB ?
    AND json_extract(signature,'$.evidenceBinding')=?
    AND json_extract(signature,'$.report.judgement') IN ('disputed','insufficient')
    ORDER BY rowid DESC LIMIT 1`);
  const queued = db.prepare(`SELECT run,signature FROM improvement_seen WHERE run GLOB '${JOB_PREFIX}*'
    AND json_extract(signature,'$.stage')='queued' ORDER BY rowid`);
  const inFlight = new Set();
  const save = job => write.run(jobKey(job), JSON.stringify(job));

  function getPool() {
    const raw = read.get(POOL_KEY);
    if (raw === undefined) return { revision: 0, agents: [] };
    const value = decode(raw, POOL_KEY);
    const { version, ...pool } = value;
    const [issue] = validateTrustedPool(pool);
    if (issue) assert(false, POOL_KEY, issue.field, issue.message);
    assert(value.revision > 0, POOL_KEY, 'revision', 'must be positive after saving');
    return { revision: value.revision, agents: value.agents.map(reference) };
  }

  const savePool = db.transaction(body => {
    const errors = validateTrustedPool(body);
    if (errors.length) {
      throw Object.assign(new Error('Select distinct saved profiles.'), { status: 400, statusCode: 400, errors });
    }
    const pool = getPool();
    if (pool.revision !== body.revision) throw conflict('Trusted pool revision changed.');
    if (pool.revision === Number.MAX_SAFE_INTEGER) throw conflict('Trusted pool revision exhausted.');
    for (const { agentId, agentRevision } of body.agents) {
      if (pool.agents.some(agent => agent.agentId === agentId && agent.agentRevision === agentRevision)) continue;
      const savedRevision = getSavedProfileRevision(agentId);
      assert(savedRevision === null || isRevision(savedRevision), `saved profile ${agentId}`,
        'agentRevision', 'must be positive or null');
      if (savedRevision !== agentRevision) {
        throw conflict('A saved profile revision is missing or changed.');
      }
    }
    const result = { revision: body.revision + 1, agents: body.agents.map(reference) };
    write.run(POOL_KEY, JSON.stringify({ version: 1, ...result }));
    return result;
  }).immediate;

  function context(proposal) {
    validateProposal(proposal);
    const pool = getPool();
    const profiles = pool.agents.map(({ agentId }) => resolveSavedProfile(resolveProfile, agentId));
    const evidence = [...proposal.evidence]
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      .map(({ id, summary }) => [id, summary]);
    const evidenceBinding = hash([
      proposal.proposalId, proposal.proposalRevision, proposal.problem, proposal.change,
      proposal.baselineFingerprint, evidence, profileBinding(proposal.proposer),
    ]);
    const binding = hash([evidenceBinding, pool.revision, pool.agents, profiles.map(profileBinding)]);
    return { binding, evidenceBinding, pool, profiles };
  }

  function draft(proposal, { binding, evidenceBinding, pool }) {
    return {
      version: 1, proposalId: proposal.proposalId, proposalRevision: proposal.proposalRevision,
      poolRevision: pool.revision, binding, evidenceBinding, stage: 'queued', reason: pendingReason, reviewer: null,
      selection: null, selectionReason: null, sourceEvidence: proposal.evidence.map(entry => entry.id), report: null,
    };
  }

  function historical(proposalId) {
    const row = latest.get(proposalKey(proposalId) + '*');
    return row === undefined ? null : decodeJob(row.signature, row.run);
  }

  function withheld(proposalId, evidenceBinding) {
    const row = contrary.get(proposalKey(proposalId) + '*', evidenceBinding);
    return row === undefined ? null : decodeJob(row.signature, row.run);
  }

  function readJob(key) {
    const raw = read.get(key);
    return raw === undefined ? null : decodeJob(raw, key);
  }

  function stillEligible(job, profiles) {
    return job.reviewer === null || profiles.some(profile => profile !== null && profile.available
      && profile.agentId === job.reviewer.agentId && profile.agentRevision === job.reviewer.agentRevision);
  }

  function currentView(proposal, current) {
    const fresh = draft(proposal, current);
    const key = jobKey(fresh);
    const entry = readJob(key);
    if (proposal.status === 'withdrawn') return view({ ...fresh, stage: 'withdrawn', reason: 'Proposal withdrawn.' });
    const refusal = withheld(proposal.proposalId, current.evidenceBinding);
    if (refusal) return view(refusal);
    if (entry !== null && stillEligible(entry, current.profiles)) return view(entry, inFlight.has(key));
    if (entry !== null || historical(proposal.proposalId) !== null) {
      return view({ ...fresh, stage: 'stale', reason: staleReason });
    }
    return view(fresh);
  }

  const getCorroboration = db.transaction(proposal => currentView(proposal, context(proposal)));

  const enqueue = db.transaction(proposal => {
    const current = context(proposal);
    const job = draft(proposal, current);
    if (proposal.status === 'current' && readJob(jobKey(job)) === null &&
        withheld(proposal.proposalId, current.evidenceBinding) === null) save(job);
    return currentView(proposal, current);
  }).immediate;

  const complete = db.transaction(({ assigned, loadProposal, report }) => {
    const fresh = loadProposal(assigned.proposalId);
    if (fresh === null) {
      save({ ...assigned, stage: 'withdrawn', reason: 'Proposal withdrawn.' });
      return null;
    }
    const current = context(fresh);
    const key = jobKey(assigned);
    assert(fresh.proposalId === assigned.proposalId, key, 'proposalId', 'must match this job');
    if (fresh.status === 'withdrawn') {
      save({ ...assigned, stage: 'withdrawn', reason: 'Proposal withdrawn.' });
      return null;
    }
    if (current.binding !== assigned.binding || !stillEligible(assigned, current.profiles)) {
      save({ ...assigned, stage: 'stale', reason: staleReason });
      return null;
    }
    const assessed = validateReport(report, key, assigned.sourceEvidence);
    const completed = { ...assigned, stage: 'assessed', report: assessed, reason: assessed.reason };
    save(completed);
    return view(completed);
  }).immediate;

  const claim = db.transaction(loadProposal => {
    for (const { run, signature } of queued.all()) {
      const job = decodeJob(signature, run);
      const proposal = loadProposal(job.proposalId);
      if (proposal === null || proposal.status === 'withdrawn') {
        if (proposal !== null) validateProposal(proposal);
        save({ ...job, stage: 'withdrawn', reason: 'Proposal withdrawn.' });
        continue;
      }
      const current = context(proposal);
      assert(proposal.proposalId === job.proposalId, run, 'proposalId', 'must match this job');
      if (current.binding !== job.binding) {
        save({ ...job, stage: 'stale', reason: staleReason });
        continue;
      }
      const selected = selectFromProfiles(current.pool, proposal.proposer, current.profiles);
      const hasBudget = selected.reviewer !== null && canReview(proposal);
      assert(typeof hasBudget === 'boolean', run, 'canReview', 'must return a boolean');
      if (selected.reviewer === null || !hasBudget) {
        const reason = selected.reviewer === null ? selected.reason : 'Awaiting independent review budget.';
        if (job.reason !== reason) save({ ...job, reason });
        continue;
      }
      const assigned = {
        ...job, stage: 'working', reviewer: reference(selected.reviewer), selection: selected.selection,
        selectionReason: selected.reason, reason: 'Independent assessment in progress.',
      };
      save(assigned);
      return { assigned, proposal, reviewer: selected.reviewer };
    }
    return null;
  }).immediate;

  async function tick(loadProposal) {
    assert(typeof loadProposal === 'function', 'adaptive learning', 'loadProposal', 'must be a function');
    const work = claim(loadProposal);
    if (work === null) return null;
    const { assigned, proposal, reviewer } = work;
    const key = jobKey(assigned);
    inFlight.add(key);
    try {
      const { proposalId, proposalRevision, problem, change, baselineFingerprint } = proposal;
      const evidence = proposal.evidence.map(({ id, summary }) => ({ id, summary }));
      let report;
      try {
        report = await reviewIndependent({ proposalId, proposalRevision, reviewer, problem, change, baselineFingerprint, evidence });
      } catch {
        save({ ...assigned, stage: 'unavailable', reason: unavailableReason });
        return null;
      }
      return complete({ assigned, loadProposal, report });
    } catch (error) {
      save({ ...assigned, stage: 'unavailable', reason: unavailableReason });
      throw error;
    } finally {
      inFlight.delete(key);
    }
  }

  const requireCorroborated = db.transaction(proposal => {
    const current = context(proposal);
    if (currentView(proposal, current).status !== 'corroborated') {
      throw conflict('This proposal requires current independent corroboration.');
    }
    return current.binding;
  });

  function getHistoricalCorroboration(proposalId, binding = null) {
    assert(isId(proposalId), 'adaptive learning', 'proposalId', 'must be a valid ID');
    assert(binding === null || isDigest(binding), `proposal ${proposalId}`, 'binding', 'must be a binding digest or null');
    const entry = binding === null ? historical(proposalId) : readJob(jobKey({ proposalId, binding }));
    return entry === null ? null : view(entry, inFlight.has(jobKey(entry)));
  }

  return { getPool, savePool, getCorroboration, getHistoricalCorroboration, enqueue, tick, requireCorroborated };
}
