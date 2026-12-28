import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { ADAPTIVE_TEMPLATE } from '../../shared/adaptive-workflow.mjs';
import { incompatibility } from '../evals/workflow-executor.js';
import { capabilityProblems } from '../pipelines/adaptive-capability.js';
import { openPhase, progressFileOf, readObligations, requestIntent } from '../pipelines/adaptive-intake.js';
import { selectTrustedReviewer, validateTrustedPool } from '../pipelines/adaptive-learning.js';
import { bounded, earlierRecovery, recoveryLine } from '../pipelines/adaptive-recovery.js';
import {
  checkVerifierEligibility, classifyVerificationFailure,
  evaluateAdaptiveAcceptance, validateTestOnlyPatch,
} from '../pipelines/adaptive-verification.js';
import { staleProofs } from '../pipelines/proof-reuse.js';
import { createWorkflowExperiments } from '../pipelines/workflow-experiments.js';

const CANDIDATE = 'a'.repeat(64);
const STALE = 'b'.repeat(64);
const sha256 = text => createHash('sha256').update(text).digest('hex');

/** The production rules about who verifies an Adaptive arm; every other rule of a case is out of scope here. */
const verifierRule = (workflow, caseRow, agent, developer) => {
  const refusal = incompatibility(workflow, caseRow, agent, developer);
  return /independent verifier|different Developer/.test(refusal ?? '') ? refusal : null;
};

function adaptiveTrialPlan() {
  const workflow = {
    id: randomUUID(), revision: 2, source: { kind: 'builtin', id: 'adaptive-workflow' },
    nodes: [{ name: 'Verify', role: 'Tester', approval: false, prompt: 'original' }],
  };
  const verifier = { id: randomUUID(), name: 'Verifier', launchCommand: 'claude', resetCommand: '/clear', revision: 1 };
  const developer = { id: randomUUID(), name: 'Developer', launchCommand: 'codex', resetCommand: '/new', revision: 1 };
  const cases = ['regression', 'control', 'holdout', 'adversarial', 'regression'].map((category, i) => ({
    id: randomUUID(), category, state: 'ready', name: `Case ${i}`, revision: 1,
    manifest: { sourceCommit: String(i).repeat(40), checks: [{ id: 'proof', command: 'true' }] },
  }));
  const cited = randomUUID();
  const proposal = {
    id: randomUUID(), workflowId: workflow.id, revision: 2, status: 'pending', reviewerRevision: 1,
    sourceRevisions: { [cited]: 1 }, at: '2026-12-19T00:00:00.000Z', evaluation: null, reason: null,
    effectiveAt: null, effectiveRevision: null, result: null,
    draft: {
      kind: 'workflow', step: 'Verify', change: 'candidate', title: 'Cheaper', reason: 'Slow', citations: [cited],
      counterevidence: 'None', test: 'Pair', metric: 'activeMs', safeguard: 'proofGaps',
    },
  };
  const execute = vi.fn(() => ({
    status: 'passed', reason: 'Checks passed', activeMs: 1000, loops: 0, proofGaps: 0, missingFinalNotes: 0,
    launches: 1, checks: [{ id: 'proof', passed: true }],
  }));
  const service = createWorkflowExperiments({
    db: new Database(':memory:'),
    workflows: { get: id => (id === workflow.id ? workflow : null) },
    agents: { get: id => [verifier, developer].find(agent => agent.id === id) ?? null },
    cases: { get: id => cases.find(row => row.id === id) ?? null },
    proposals: () => [proposal],
    requiresCorroboration: () => true,
    requireCorroboration: () => 'c'.repeat(64),
    now: () => proposal.at, busy: () => false, interrupt: vi.fn(), execute, incompatibility: verifierRule,
  });
  const plan = {
    workflowId: workflow.id, revision: 2, version: 0, agentId: verifier.id, dailyLimit: 20,
    cases: cases.map(({ id, category }) => ({ caseId: id, category })),
  };
  return { service, plan, proposal, verifier, developer, execute };
}

describe('release readiness: an Adaptive policy trial can run through the production path (Spec §9, §12 A16)', () => {
  it('pins the owner-chosen independent Developer in both arms', async () => {
    const t = adaptiveTrialPlan();
    t.service.configure({ ...t.plan, developerId: t.developer.id });
    t.service.start(t.proposal.id, randomUUID());
    for (let i = 0; i < 10; i += 1) await t.service.tick();

    expect(t.execute).toHaveBeenCalledTimes(10);
    for (const [args] of t.execute.mock.calls) {
      expect(args.agent.id).toBe(t.verifier.id);
      expect(args.developer?.id).toBe(t.developer.id);
    }
  });

  it('keeps refusing a trial without a Developer, so no unverified arm is billed', async () => {
    const t = adaptiveTrialPlan();
    expect(() => t.service.configure(t.plan)).toThrow(/independent verifier/i);
    expect(t.service.plan(t.plan.workflowId)).toBeNull();
    await t.service.tick();
    expect(t.execute).not.toHaveBeenCalled();
  });
});

const pool = { revision: 1, agents: [{ agentId: 'reviewer', agentRevision: 1 }] };
const profile = { agentId: 'reviewer', agentRevision: 1, provider: 'codex', model: 'model-b', effort: '', identity: 'reviewer', available: true };
const eligible = {
  verifierAgentId: 'verifier', verifierSessionId: 'session-verify', authors: ['developer'],
  reporterAgentIds: ['reporter'], specialistAgentIds: ['specialist'], developerSessionIds: ['session-develop'],
};
const acceptance = { obligationIds: ['O1'], settledIds: ['O1'], judgedFirst: true, verifierEligible: true, openQuestions: 0 };
const routes = change => evaluateAdaptiveAcceptance({ ...acceptance, ...change }).map(blocker => blocker.route);
const launch = {
  host: 'local', repositories: ['app'], nodes: ADAPTIVE_TEMPLATE.nodes.map(node => ({ ...node, kind: 'node' })),
  disabledSteps: [], developmentOptOut: false, developer: { id: 'developer', launchCommand: 'developer' },
  verifier: { id: 'verifier', launchCommand: 'verifier' }, owns: () => false, intent: 'deliver', dirty: false,
};
const notes = '- The report loses its last row';
const intake = {
  input: 'Fix the report.', progressFile: null, progressText: null,
  attachments: [{ name: 'notes.md', digest: sha256(notes), text: notes }],
};
const gap = { path: '__tests__/gap.test.js', before: null, after: 'it("x", () => {});' };
const patch = { changes: [gap], uncompared: [] };
const chain = [
  { body: { boardId: 'board', subject: 'R1', kind: 'repair_chain', body: { key: 'rows', episode: 1, used: 0, priorFailed: [], risk: 'data' } } },
  { body: { boardId: 'board', subject: 'R1', kind: 'repair_attempt', body: { n: 1, stage: 'repair' } } },
  { body: { boardId: 'board', subject: 'R1', kind: 'repair_outcome', body: { n: 1, result: 'failed' } } },
];
const repositories = digest => ({ repositories: [{ repository: 'app', baseCommit: 'base', inputFiles: [{ path: 'src/app.js', digest }] }] });
const verdict = {
  proofs: [{ checkId: 'K1', outcome: 'pass' }], before: repositories(CANDIDATE), after: repositories(STALE),
  snapshot: { body: {} }, requirementsChanged: false,
};

const replay = value => {
  const copy = { ...value };
  for (const [key, item] of Object.entries(copy)) {
    if (item !== null && typeof item === 'object') copy[key] = Object.freeze(Array.isArray(item) ? [...item] : { ...item });
  }
  return Object.freeze(copy);
};

describe('release readiness: replay of the unchanged policy, phase by phase', () => {
  const template = JSON.stringify(ADAPTIVE_TEMPLATE);

  it.each([
    ['intake', () => readObligations(replay(intake)).length, 2],
    ['launch', () => capabilityProblems(replay(launch)), []],
    ['verifier eligibility', () => checkVerifierEligibility(replay(eligible)).eligible, true],
    ['gap test', () => validateTestOnlyPatch(replay(patch)).ok, true],
    ['failure routing', () => classifyVerificationFailure({ impact: null, cause: null, reproduced: true }).owner, 'develop'],
    ['recovery', () => earlierRecovery(replay({ chain }).chain).get('rows').prior.used, 1],
    ['acceptance', () => evaluateAdaptiveAcceptance(replay(acceptance)), []],
    ['learning', () => selectTrustedReviewer(pool, { ...profile, agentId: 'proposer', identity: 'proposer', model: 'model-a' }, () => profile).selection, 'different_model'],
  ])('positive control: %s proceeds, and proceeds the same way when replayed', (_phase, decide, expected) => {
    expect(decide()).toEqual(expected);
    expect(decide()).toEqual(expected);
    expect(JSON.stringify(ADAPTIVE_TEMPLATE)).toBe(template);
  });

  it.each([
    ['intake: a contradictory request', () => requestIntent('Only diagnose, then fix it.'), /input|Clarify/],
    ['intake: a plan path outside the repository', () => progressFileOf('../outside.md'), /relative Markdown path/],
    ['intake: a plan that is not text', () => openPhase(null), /Markdown text/],
    ['intake: an attachment changed after preview', () => readObligations({ ...intake, attachments: [{ name: 'notes.md', digest: STALE, text: notes }] }), /digest/i],
    ['launch: an invalid request', () => capabilityProblems({ ...launch, intent: 'ship' }), /intent/],
    ['verification: a patch that is not a list of changes', () => validateTestOnlyPatch({ ...patch, changes: 'all' }), /changes must be a list/],
    ['verification: an unknown impact', () => classifyVerificationFailure({ impact: 'other', cause: null, reproduced: true }), /impact/],
    ['verification: a negative question count', () => routes({ openQuestions: -1 }), /openQuestions/],
    ['recovery: an owed repair without an objective', () => recoveryLine({
      run: { id: 'run', purpose: 'work', definition: { adaptive: { intent: 'deliver' } } }, objectiveId: null,
      stepIndex: 1, attempt: 2, content: 'HOLDOUT 2 saved.once | other case | pass', checks: [], issueIds: new Map(), prior: new Map(),
    }), /Missing objective/],
    ['learning: an unresolvable pool', () => selectTrustedReviewer({ revision: -1, agents: [] }, null, () => null), /revision/],
  ])('invalid event is refused: %s', (_case, decide, message) => {
    expect(decide).toThrow(message);
  });

  it.each([
    ['acceptance without a first judgement of the moved candidate', () => routes({ judgedFirst: false }), ['test']],
    ['acceptance without current proof of an obligation', () => routes({ settledIds: [] }), ['test']],
    ['a verdict whose inputs changed while it ran', () => staleProofs(verdict).map(proof => proof.decision), ['invalidated']],
    ['a pool entry for an earlier profile revision', () => validateTrustedPool({ revision: 1, agents: [{ agentId: 'reviewer', agentRevision: 0 }] }).map(issue => issue.field), ['agents[0].agentRevision']],
  ])('stale revision earns no credit: %s', (_case, decide, expected) => {
    expect(decide()).toEqual(expected);
  });

  it.each([
    ['launch without a verifier', () => capabilityProblems({ ...launch, verifier: null }).map(problem => problem.field), ['verifier']],
    ['launch on a dirty checkout for a diagnosis', () => capabilityProblems({ ...launch, intent: 'diagnose', dirty: true }).map(problem => problem.field), ['workspace']],
    ['a verifier that wrote the candidate', () => checkVerifierEligibility({ ...eligible, verifierAgentId: 'developer' }).deniedRole, 'author'],
    ['a test patch that switches a check off', () => validateTestOnlyPatch({ ...patch, changes: [{ ...gap, after: 'it.skip("x", () => {});' }] }).violations.map(issue => issue.code), ['test_weakened']],
    ['a test patch with a path that cannot be compared', () => validateTestOnlyPatch({ ...patch, uncompared: ['__tests__/link.test.js'] }).ok, false],
    ['a failure that was never reproduced', () => classifyVerificationFailure({ impact: null, cause: null, reproduced: false }).owner, 'diagnose'],
    ['recovery for an evaluation run', () => recoveryLine({ run: { purpose: 'eval', definition: { adaptive: { intent: 'deliver' } } } }), ''],
    ['recovery without a note to bound', () => bounded({ adaptive: true, content: null, attempt: 'attempt' }), false],
    ['a diagnosis cannot take over repair dispatch', () => recoveryLine({ run: { purpose: 'work', definition: { adaptive: { intent: 'diagnose' } } } }), ''],
    ['ordinary workflows keep their own redesign dispatch', () => recoveryLine({ run: { purpose: 'work', definition: {} } }), ''],
    ['acceptance with an unanswered owner question', () => routes({ openQuestions: 1 }), ['repair']],
    ['acceptance with an ineligible verifier', () => routes({ verifierEligible: false }), ['owner']],
  ])('failed prerequisite stops the phase: %s', (_case, decide, expected) => {
    expect(decide()).toEqual(expected);
  });

  it('replays recovery history without counting a repeated or orphaned event', () => {
    const orphan = { body: { boardId: 'other', subject: 'R9', kind: 'repair_attempt', body: { n: 3, stage: 'specialist' } } };
    expect(earlierRecovery([...chain, chain[1], chain[2], orphan])).toEqual(earlierRecovery(chain));
  });
});
