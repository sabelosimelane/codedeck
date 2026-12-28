import { createHash, randomUUID } from 'node:crypto';
import { isAdaptiveWorkflow } from '../../shared/adaptive-workflow.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { check, validateProposal } from '../../shared/workflow-improvements.mjs';
import { experimentScope, validateExperiment, validatePlan } from '../../shared/workflow-experiments.mjs';

const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pending = (p) => p?.draft.kind === 'workflow' && p.status === 'pending';
const hypothesis = (p) => hash([p.workflowId, p.revision, p.draft.step, p.draft.change.trim()]);
const decision = (verdict, reason) => ({ verdict, reason });
const uncertain = (reason) => decision('inconclusive', reason);
const timestamp = (at) =>
  typeof at === 'string' && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;
const waiting = 'Waiting for paired evaluation.';
const trialPolicyVersion = 1;
const dayMs = 24 * 60 * 60 * 1000;

function validateTrial(trial, experiment) {
  const identity = 'adaptive trial ' + experiment.id;
  check(trial && typeof trial === 'object' && !Array.isArray(trial), identity);
  for (const [field, valid] of Object.entries({
    version: Number.isSafeInteger(trial.version) && trial.version > 0,
    binding: digest(trial.binding),
    reviewAt: timestamp(trial.reviewAt) && trial.reviewAt > experiment.at,
  })) {
    check(valid, identity + '.' + field);
  }
  check(Object.keys(trial).length === 3 && isUuid(experiment.proposalId), identity);
  return trial;
}

function losesProof({ current, candidate }) {
  return (
    (current.status === 'passed' && candidate.status !== 'passed') ||
    current.checks.some((c) => c.passed && !candidate.checks.some((d) => d.id === c.id && d.passed))
  );
}

function score(pairs, metric) {
  if (
    pairs.some(
      ({ current, candidate }) =>
        !current || !candidate || current.status === 'error' || candidate.status === 'error',
    )
  )
    return uncertain('Incomplete paired evidence.');
  for (const { current, candidate, name } of pairs) {
    if (losesProof({ current, candidate })) {
      return decision('reject', 'Lost a pass or check on ' + name);
    }
  }
  if (
    pairs.some(({ candidate }) => candidate.status !== 'passed' || candidate.checks.some((c) => !c.passed))
  ) {
    return uncertain('Candidate must pass every case and hidden check.');
  }
  const sum = (arm, key) => pairs.reduce((n, p) => n + p[arm][key], 0);
  for (const key of ['proofGaps', 'missingFinalNotes', 'loops', 'launches', 'activeMs']) {
    if (sum('candidate', key) > sum('current', key) * (key === 'activeMs' ? 1.1 : 1)) {
      return decision('reject', 'Exceeded guardrail for ' + key);
    }
  }
  const before = sum('current', metric),
    after = sum('candidate', metric);
  const wins = pairs.filter((p) => p.candidate[metric] < p.current[metric]).length;
  const summary =
    metric +
    ' total ' +
    before +
    ' → ' +
    after +
    '. ' +
    wins +
    '/' +
    pairs.length +
    ' paired wins. Small sample, live impact uncertain.';
  return before > 0 && after <= before * 0.9 && wins >= pairs.length * 0.8
    ? decision('recommend', summary)
    : uncertain(summary + ' Require ≥10% total reduction and ≥80% paired wins.');
}

// Each claim atomically persists the run identity and spends one UTC-day slot
// before any external work. Neither crashes nor retries refund that slot.
export function createWorkflowExperiments({
  db,
  workflows,
  agents,
  cases,
  proposals,
  execute,
  incompatibility,
  interrupt,
  busy,
  now,
  requiresCorroboration,
  requireCorroboration,
}) {
  for (const [field, fn] of Object.entries({
    exec: db?.exec,
    prepare: db?.prepare,
    transaction: db?.transaction,
    workflows: workflows?.get,
    agents: agents?.get,
    cases: cases?.get,
    proposals,
    execute,
    incompatibility,
    interrupt,
    busy,
    now,
  }))
    check(typeof fn === 'function', 'experiments.' + field);
  if (requiresCorroboration !== undefined || requireCorroboration !== undefined) {
    check(typeof requiresCorroboration === 'function', 'experiments.requiresCorroboration');
    check(typeof requireCorroboration === 'function', 'experiments.requireCorroboration');
  }
  function isAdaptiveProposal(p) {
    if (isAdaptiveWorkflow(workflows.get(p.workflowId))) return true;
    if (requiresCorroboration === undefined) return false;
    const adaptive = requiresCorroboration(p);
    check(typeof adaptive === 'boolean', 'experiment corroboration policy ' + p.id);
    return adaptive;
  }
  function trialBinding(p) {
    if (!requireCorroboration) throw conflict('Independent corroboration is unavailable.');
    const binding = requireCorroboration(p);
    check(digest(binding), 'experiment corroboration binding ' + p.id);
    return binding;
  }
  function clock() {
    const at = now();
    check(timestamp(at), 'experiment date');
    return at;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_experiment_plans (
      workflow TEXT PRIMARY KEY, body TEXT NOT NULL, pin TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_experiments (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, pin TEXT NOT NULL, hypothesis TEXT NOT NULL, running TEXT, checksum TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_experiment_usage (
      workflow TEXT NOT NULL, day TEXT NOT NULL, spent INTEGER NOT NULL, PRIMARY KEY(workflow,day)
    );
  `);
  let active = null;
  function readPlan(workflowId) {
    check(isUuid(workflowId), 'workflowId');
    const row = db.prepare('SELECT * FROM workflow_experiment_plans WHERE workflow=?').get(workflowId);
    if (!row) return null;
    const config = validatePlan(JSON.parse(row.body));
    check(
      config.workflowId === workflowId && config.version > 0 && digest(row.pin),
      'stored experiment plan',
    );
    return { config, pin: row.pin };
  }
  function inputs(config) {
    const workflow = workflows.get(config.workflowId);
    if (workflow?.revision !== config.revision) throw conflict('Workflow revision changed.');
    const agent = agents.get(config.agentId);
    if (!agent) throw conflict('Evaluation agent missing.');
    const challenger = config.challengerId ? agents.get(config.challengerId) : null;
    if (config.challengerId) {
      if (isAdaptiveWorkflow(workflow))
        throw conflict('Use an owner-started, corroborated proposal trial for Adaptive Workflow.');
      if (!challenger || challenger.id !== config.challengerId) throw conflict('Challenger preset missing.');
      if (agent.launchCommand === challenger.launchCommand)
        throw conflict('Choose a different Developer launch command.');
      const scope = experimentScope(workflow.nodes);
      if (!workflow.nodes.some((n) => n.role === 'Developer' && scope.tested.includes(n.name)))
        throw conflict('No Developer step in the test scope.');
    }
    const developer = namedDeveloper(config, workflow, agent);
    const rows = config.cases.map(({ caseId }) => {
      const row = cases.get(caseId);
      if (row?.state !== 'ready') throw conflict('Evaluation case missing or not ready.');
      for (const preset of challenger ? [agent, challenger] : [agent]) {
        const issue = incompatibility(workflow, row, preset, developer ?? undefined);
        if (issue !== null) {
          check(typeof issue === 'string' && issue.trim(), 'experiment compatibility reason');
          throw conflict(issue);
        }
      }
      return row;
    });
    const pinned = [config, workflow, agent, rows];
    if (challenger) pinned.push(challenger);
    if (developer) pinned.push(developer);
    return { workflow, agent, challenger, developer, rows, pin: hash(pinned) };
  }
  // Both arms of an Adaptive trial run the same saved Developer beside an independent verifier.
  function namedDeveloper(config, workflow, verifier) {
    if (!isAdaptiveWorkflow(workflow)) {
      if (config.developerId) throw conflict('Name a Developer preset only for Adaptive Workflow.');
      return null;
    }
    if (!config.developerId) throw conflict('Name the saved Developer and independent verifier presets.');
    const developer = agents.get(config.developerId);
    if (!developer || developer.id !== config.developerId) throw conflict('Developer preset missing.');
    if (developer.launchCommand === verifier.launchCommand)
      throw conflict('Choose a different Developer preset.');
    return developer;
  }
  function authorized(workflowId) {
    const plan = readPlan(workflowId);
    if (!plan?.config.dailyLimit) throw conflict('Experiments disabled.');
    const snapshot = inputs(plan.config);
    if (snapshot.pin !== plan.pin) throw conflict('Workflow, agent or cases changed. Review the plan again.');
    return { ...snapshot, config: plan.config };
  }
  function planIssue(workflowId) {
    try {
      authorized(workflowId);
      return null;
    } catch (err) {
      if (err.status === 409) return err.message;
      throw err;
    }
  }
  const savePlan = db.transaction((input) => {
    validatePlan(input);
    if ((readPlan(input.workflowId)?.config.version ?? 0) !== input.version)
      throw conflict('Plan version changed.');
    const config = validatePlan({ ...input, version: input.version + 1 });
    const ctx = config.dailyLimit ? inputs(config) : null;
    const pin = ctx ? ctx.pin : hash(config);
    db.prepare('INSERT OR REPLACE INTO workflow_experiment_plans VALUES (?,?,?)').run(
      config.workflowId,
      JSON.stringify(config),
      pin,
    );
    if (ctx?.challenger) queue(null, { ...ctx, config, scope: experimentScope(ctx.workflow.nodes) });
    return config;
  });
  function configure(input) {
    const config = savePlan.immediate(input);
    if (active?.workflowId === config.workflowId) active.controller.abort();
    return config;
  }
  function history() {
    return db
      .prepare('SELECT * FROM workflow_experiments ORDER BY rowid DESC')
      .all()
      .map((row) => {
        const { adaptiveTrial, ...experiment } = JSON.parse(row.body);
        const e = validateExperiment(experiment);
        const trial = adaptiveTrial === undefined ? null : validateTrial(adaptiveTrial, e);
        check(
          row.id === e.id &&
            row.checksum === hash([experimentBody(e, trial), row.running]) &&
            digest(row.pin) &&
            digest(row.hypothesis) &&
            (e.status === 'running' ? isUuid(row.running) : row.running === null),
          'stored experiment ' + row.id,
        );
        return { ...row, e, trial };
      });
  }
  const experimentBody = (e, trial) => (trial === null ? e : { ...e, adaptiveTrial: trial });
  function save(e, trial, running = null) {
    const body = experimentBody(validateExperiment(e), trial);
    db.prepare('UPDATE workflow_experiments SET body=?, running=?, checksum=? WHERE id=?').run(
      JSON.stringify(body),
      running,
      hash([body, running]),
      e.id,
    );
  }
  function snapshot(p) {
    if (!pending(p)) throw conflict('Proposal no longer pending.');
    const ctx = authorized(p.workflowId);
    const scope = experimentScope(ctx.workflow.nodes);
    const matches = ctx.workflow.nodes.filter((n) => n.name === p.draft.step);
    if (
      ctx.workflow.revision !== p.revision ||
      matches.length !== 1 ||
      !scope.tested.includes(p.draft.step) ||
      matches[0].prompt.trim() === p.draft.change.trim()
    )
      throw conflict('Reviewed step or revision changed.');
    return { ...ctx, scope, before: matches[0].prompt, pin: hash([ctx.pin, p]) };
  }
  function current(row, p) {
    try {
      const ctx = row.e.challengerId ? authorized(row.e.workflowId) : snapshot(p);
      if (row.e.challengerId || !isAdaptiveProposal(p))
        return row.trial === null && row.pin === ctx.pin ? ctx : null;
      if (
        row.trial === null ||
        row.trial.version !== trialPolicyVersion ||
        (Date.parse(clock()) >= Date.parse(row.trial.reviewAt) &&
          ['pending', 'recommend'].includes(row.e.verdict))
      )
        return null;
      const binding = trialBinding(p);
      return row.trial.binding === binding && row.pin === hash([ctx.pin, row.trial]) ? ctx : null;
    } catch (err) {
      if (err.status === 409) return null;
      throw err;
    }
  }
  function queue(p, ctx, id = randomUUID(), trial = null, at = clock()) {
    const { agent, rows, config, before, pin } = ctx;
    const e = validateExperiment({
      id,
      proposalId: p ? p.id : null,
      workflowId: config.workflowId,
      revision: config.revision,
      at,
      agentId: agent.id,
      agentName: agent.name,
      scope: ctx.scope,
      ...(ctx.developer && { team: { developer: pinnedPreset(ctx.developer), verifier: pinnedPreset(agent) } }),
      ...(p
        ? { step: p.draft.step, before, after: p.draft.change }
        : {
            step: 'Developer',
            before: agent.name,
            after: ctx.challenger.name,
            challengerId: ctx.challenger.id,
          }),
      status: 'queued',
      verdict: 'pending',
      reason: waiting,
      pairs: rows.map((r, i) => ({
        caseId: r.id,
        name: r.name,
        category: config.cases[i].category,
        baseCommit: r.manifest.sourceCommit,
        current: null,
        candidate: null,
      })),
    });
    const body = experimentBody(e, trial);
    db.prepare('INSERT INTO workflow_experiments VALUES (?,?,?,?,NULL,?)').run(
      e.id,
      JSON.stringify(body),
      trial === null ? pin : hash([pin, trial]),
      p ? hypothesis(p) : hash(['Developer', pin]),
      hash([body, null]),
    );
    return e;
  }
  const pinnedPreset = ({ id, name, revision }) => ({ id, name, revision });
  const all = () => proposals().map(validateProposal);
  const stale = (e) => ({ ...e, status: 'stale', ...uncertain('Proposal or evaluation inputs changed.') });
  function list() {
    const items = history();
    if (!items.length) return [];
    const index = new Map(all().map((p) => [p.id, p]));
    return items.map((row) => {
      const p = index.get(row.e.proposalId);
      return p?.status === 'applied' || current(row, p) ? row.e : stale(row.e);
    });
  }
  function latest(proposalId, id) {
    check(isUuid(proposalId) && isUuid(id), 'experiment identity');
    const row = history().find((r) => r.e.proposalId === proposalId);
    const p = all().find((item) => item.id === proposalId);
    if (row?.id !== id || !pending(p)) throw conflict('Experiment no longer current.');
    return { row, p };
  }
  function requirePassed(proposalId, id) {
    const { row, p } = latest(proposalId, id);
    const e = row.e;
    if (
      !current(row, p) ||
      e.status !== 'complete' ||
      e.verdict !== 'recommend' ||
      score(e.pairs, p.draft.metric).verdict !== 'recommend'
    )
      throw conflict('Current passing experiment required.');
  }
  const start = db.transaction((proposalId, operationId) => {
    check(isUuid(proposalId), 'experiment proposalId');
    check(isUuid(operationId), 'experiment operationId');
    const items = history();
    const replay = items.find((row) => row.id === operationId);
    if (replay) {
      if (replay.trial === null || replay.e.proposalId !== proposalId)
        throw conflict('Operation ID already belongs to a different experiment.');
      return {
        ...replay.e,
        status: 'queued',
        verdict: 'pending',
        reason: waiting,
        pairs: replay.e.pairs.map((pair) => ({ ...pair, current: null, candidate: null })),
      };
    }
    const p = all().find((item) => item.id === proposalId);
    if (!p) throw Object.assign(new Error('Proposal not found.'), { status: 404 });
    if (!pending(p) || !isAdaptiveProposal(p)) throw conflict('Use a pending Adaptive Workflow proposal.');
    const ctx = snapshot(p);
    const binding = trialBinding(p);
    if (items.some((row) => row.e.proposalId === proposalId && row.trial?.binding === binding))
      throw conflict('A trial already started for this corroborated proposal.');
    const cases = new Set(
      items
        .filter((row) => row.e.workflowId === p.workflowId)
        .flatMap((row) => row.e.pairs)
        .map((pair) => pair.caseId),
    );
    if (ctx.config.cases.some(({ caseId, category }) => category === 'holdout' && cases.has(caseId)))
      throw conflict('Choose a fresh holdout case set before starting a trial.');
    const at = clock();
    // One extra UTC day covers any slots already spent when the owner starts.
    const days = 1 + Math.ceil((ctx.rows.length * 2) / ctx.config.dailyLimit);
    const reviewAt = new Date(Date.parse(at.slice(0, 10)) + days * dayMs).toISOString();
    const trial = { version: trialPolicyVersion, binding, reviewAt };
    return queue(p, ctx, operationId, trial, at);
  });
  const retry = db.transaction((proposalId, id) => {
    const { row, p } = latest(proposalId, id);
    if (row.trial || isAdaptiveProposal(p)) throw conflict('Adaptive trials require an explicit start.');
    const ctx = snapshot(p);
    if (
      row.running ||
      row.e.verdict === 'reject' ||
      (row.pin === ctx.pin && row.e.verdict !== 'inconclusive')
    ) {
      throw conflict('Experiment cannot be retried.');
    }
    return queue(p, ctx);
  });
  function reserve(e, ctx, day, trial = null) {
    const spent = db
      .prepare(
        `INSERT INTO workflow_experiment_usage VALUES (?,?,1)
        ON CONFLICT(workflow,day) DO UPDATE SET spent=spent+1 WHERE spent<?`,
      )
      .run(e.workflowId, day, ctx.config.dailyLimit);
    if (!spent.changes) {
      save({ ...e, reason: 'Daily evaluation limit reached. Resumes at midnight UTC.' }, trial);
      return;
    }
    const i = e.pairs.findIndex((pair) => !pair.current || !pair.candidate);
    check(i >= 0, 'queued pair');
    const arm = (i % 2 ? ['candidate', 'current'] : ['current', 'candidate']).find((key) => !e.pairs[i][key]);
    const workflow = structuredClone(ctx.workflow);
    const developer = arm === 'candidate' && e.challengerId ? ctx.challenger : (ctx.developer ?? undefined);
    if (arm === 'candidate' && e.proposalId) workflow.nodes.find((n) => n.name === e.step).prompt = e.after;
    const runId = randomUUID();
    save({ ...e, status: 'running', reason: 'Testing ' + arm + ' on ' + e.pairs[i].name }, trial, runId);
    return { id: e.id, i, arm, runId, workflow, developer, agent: ctx.agent, caseRow: ctx.rows[i] };
  }
  const claim = db.transaction(() => {
    const items = history();
    if (items.some((r) => r.running)) return;
    const at = clock();
    const day = at.slice(0, 10);
    // One benchmark per explicitly authorized version, even without a prompt proposal.
    for (const row of items) {
      if (!row.e.challengerId || row.e.status !== 'queued') continue;
      const ctx = current(row, null);
      if (!ctx) continue;
      const job = reserve(row.e, ctx, day);
      if (job) return job;
    }
    const seen = new Set(items.map((r) => r.hypothesis));
    const entries = all();
    for (const row of items) {
      if (!row.trial || row.e.status !== 'queued') continue;
      const p = entries.find((item) => item.id === row.e.proposalId);
      const ctx = current(row, p);
      if (!ctx) {
        save(stale(row.e), row.trial);
        continue;
      }
      const job = reserve(row.e, ctx, day, row.trial);
      if (job) return job;
    }
    for (const p of entries)
      if (p.status === 'dismissed' && p.draft.kind === 'workflow') seen.add(hypothesis(p));
    for (const p of entries.reverse().filter(pending)) {
      if (isAdaptiveProposal(p)) continue;
      const row = items.find((r) => r.e.proposalId === p.id);
      if (row ? row.e.status !== 'queued' : seen.has(hypothesis(p))) continue;
      let ctx;
      try {
        ctx = snapshot(p);
      } catch (err) {
        if (err.status === 409) continue;
        throw err;
      }
      if (row && row.pin !== ctx.pin) continue;
      const e = row ? row.e : queue(p, ctx);
      seen.add(hypothesis(p));
      const job = reserve(e, ctx, day);
      if (job) return job;
    }
  });
  const finish = db.transaction((job, result) => {
    const row = history().find((r) => r.id === job.id);
    if (row?.running !== job.runId) return;
    const { e, trial } = row;
    const p = all().find((item) => item.id === e.proposalId);
    if (!current(row, p)) return save(stale(e), trial);
    if (!result)
      return save({ ...e, status: 'error', ...uncertain('Evaluation interrupted or failed.') }, trial);
    e.pairs[job.i][job.arm] = { ...result, runId: job.runId };
    validateExperiment(e);
    if (result.status === 'error')
      return save({ ...e, status: 'error', ...uncertain('Evaluation error.') }, trial);
    const checks = job.caseRow.manifest.checks;
    check(
      checks.length === result.checks.length && checks.every((c) => result.checks.some((r) => r.id === c.id)),
      'evaluation check identities',
    );
    const pair = e.pairs[job.i];
    if (trial && pair.current && pair.candidate) {
      const qualityLoss = ['proofGaps', 'missingFinalNotes'].find(
        (key) => pair.candidate[key] > pair.current[key],
      );
      const harm = losesProof(pair) ? 'Lost a pass or check' : qualityLoss && 'Exceeded guardrail for ' + qualityLoss;
      if (harm) {
        return save(
          { ...e, status: 'complete', ...decision('reject', 'Stopped for harm. ' + harm + ' on ' + pair.name) },
          trial,
        );
      }
    }
    if (e.pairs.some((pair) => !pair.current || !pair.candidate))
      return save({ ...e, status: 'queued', reason: 'Waiting for next arm.' }, trial);
    save({ ...e, status: 'complete', ...score(e.pairs, e.challengerId ? 'activeMs' : p.draft.metric) }, trial);
  });
  async function tick() {
    if (
      active ||
      !db
        .prepare(
          "SELECT 1 FROM workflow_experiment_plans WHERE json_extract(body,'$.dailyLimit') > 0 LIMIT 1",
        )
        .get()
    )
      return;
    const occupied = busy();
    check(typeof occupied === 'boolean', 'experiment busy');
    if (occupied) return;
    const job = claim.immediate();
    if (!job) return;
    const controller = new AbortController();
    active = { controller, workflowId: job.workflow.id };
    try {
      const { workflow, caseRow, agent, developer, runId } = job;
      let result;
      try {
        result = await execute({ workflow, caseRow, agent, developer, runId, signal: controller.signal });
      } catch {
        finish.immediate(job, null);
        return;
      }
      try {
        check(result && typeof result === 'object', 'evaluation result');
        finish.immediate(job, result);
      } catch (err) {
        finish.immediate(job, null);
        throw err;
      }
    } finally {
      active = null;
    }
  }
  async function recover() {
    for (const { e, running } of history())
      if (running) {
        await interrupt(running);
        finish.immediate({ id: e.id, runId: running }, null);
      }
  }
  return {
    tick,
    recover,
    configure,
    list,
    requirePassed,
    retry: retry.immediate,
    start: start.immediate,
    planIssue,
    plan: (id) => readPlan(id)?.config ?? null,
    isWorking: () => active !== null,
  };
}
