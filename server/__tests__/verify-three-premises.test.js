// Verify 3 with synthetic identifiers. The fixing board restarted at P0. Never identify work by piece number alone.
import { it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createNoteStore } from '../pipelines/note-store.js';
import { verificationDeliveries } from '../crew-settings.js';
import { qualityReport } from '../pipelines/crew-quality.js';
import { validateQualityPage, validateQualitySource } from '../../shared/crew-quality.mjs';
import { verifierIssueId } from '../pipelines/verifier-issue-id.js';
import { repairObligations, verificationRequests } from '../pipelines/verification-requests.js';
import { validateReview } from '../pipelines/repair-reviews.js';
import * as evidence from '../pipelines/crew-quality.js';
import express from 'express';
import supertest from 'supertest';
import * as preimage from '../pipelines/delivery-preimage.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';

const workflowRunId = '12345678-1234-4000-8000-000000000001';
const previous = '12345678-1234-4000-8000-000000000002';
const current = '12345678-1234-4000-8000-000000000003';
const teamId = '12345678-1234-4000-8000-000000000004';
const agentId = '12345678-1234-4000-8000-000000000005';
const when = (n) => new Date(Date.UTC(2026, 11, 26, 17, n)).toISOString();
const sha = (n) => n.toString(16).padStart(40, '0');
const ids = ['packet.emphasis', 'packet.verbs', 'pane.external.draft'];
const paths = ['packet.js', 'packet.js', 'scheduler.js'];
const issue = (n) => verifierIssueId(workflowRunId, 1, 3, ids[n]);
const checks = [...ids, 'review-1-3-1', 'review-1-3-2'];
const roots = [0, 1, 2, 2, 0];
const step = {
  stepIndex: 1,
  stepName: 'Verify',
  attempt: 3,
  candidateDigest: 'a'.repeat(64),
};
const content = checks
  .flatMap((id, i) => [
    'REPAIR 3 ' + id + ' | ' + paths[roots[i]] + ' | incorrect behaviour',
    'REPAIR_CAUSE 3 ' + id + ' implementation | failed independent probe',
    ...(i < 3 ? [] : ['REPAIR_ALIAS 3 ' + id + ' ' + ids[roots[i]]]),
  ])
  .join('\n');
const obligations = repairObligations(content, step).map((o) => ({
  ...o,
  createdAt: when(35),
  dispatchedAt: when(36),
}));
const notes = { verificationObligations: () => obligations, list: () => [] };
const run = {
  id: workflowRunId,
  host: 'local',
  worktreePath: '/work',
  definition: {
    steps: [
      {
        kind: 'node',
        role: 'Developer',
        name: 'Develop',
        prompt: 'Build',
        agent: { id: agentId, name: 'Crew example', assignment: { agentRevision: 1 } },
      },
      { kind: 'node', role: 'Tester', name: 'Verify', prompt: 'Test' },
    ],
  },
};
const requests = verificationRequests(run, notes);
function member(m, attempt = 6) {
  return {
    memberId: 'm' + m,
    stepIndex: 0,
    attempt,
    ...([2, 4].includes(m)
      ? { provider: 'codex', model: 'gpt-6.2-sol' }
      : { provider: 'claude', model: 'opus' }),
  };
}
const base = {
  workflowRunId,
  crewRunId: previous,
  round: 8,
  originalIds: [],
  units: ['B1'],
  internal: false,
  followUp: true,
  changes: [],
  initialOwner: null,
  attribution: null,
  requester: null,
  createdAt: when(4),
  mergedAt: when(8),
  effortMs: 1,
};
const prior = [
  { ...base, pieceId: 'P67', paths: ['scheduler.js'], owner: member(2, 5), commit: sha(67) },
  { ...base, pieceId: 'P68', paths: ['packet.js'], owner: member(3, 5), commit: sha(68), mergedAt: when(7) },
  { ...base, pieceId: 'P71', paths: ['notes.md'], owner: member(1, 5), commit: sha(71), mergedAt: when(15) },
];
const planOrigin = { pieceId: 'P0', owner: member(1) };
const fixes = [
  [2, 177828, 'implementation', [0, 1], 'packet.js', 80, 40],
  [1, 177700, 'implementation', [2], 'scheduler.js', 1, 41],
  [3, 100543, 'test', [2], 'external-draft.test.js', 4, 43],
  [4, 138829, 'test', [0, 1], 'wording.test.js', 2, 42],
  [1, 54186, 'documentation', [0, 1, 2], 'notes.md', 3, 45],
  [1, 67827, 'implementation', [0], 'packet.js', 5, 46],
].map(([m, effortMs, activity, groups, path, parent, end], i) => ({
  ...base,
  crewRunId: current,
  round: 1,
  pieceId: 'P' + (i + 1),
  owner: member(m),
  initialOwner: member(m),
  effortMs,
  activity,
  paths: [path],
  issueIds: groups.map(issue),
  commit: sha(i + 1),
  parentCommit: sha(parent),
  createdAt: when(i < 4 ? 37 : i + 40),
  mergedAt: when(end),
  ...(i === 4 && {
    internal: true,
    planOrigin,
    requester: { ...member(1), memberId: 'reporter' },
    attribution: { classification: 'missing', checkId: null, reason: 'Missing session notes' },
  }),
}));
const source = (pieces) =>
  validateQualitySource(
    { pieces, closed: 11, costTurns: 8, costUsd: 5.58, unresolved: 0 },
    { workflowRunId, crewRunId: null },
  );
function report({
  pieces = [...prior, ...fixes],
  issues = requests,
  review,
  assigned = false,
  origins,
  board = false,
} = {}) {
  const history = {
    teamId,
    teamName: 'Example team',
    teamRevision: 8,
    attempts: [5, 6].map((attempt) => ({
      attempt,
      stepIndex: 0,
      agentId,
      agentRevision: 1,
      ...(assigned
        ? { source: 'team', teamId, teamRevision: 8 }
        : { source: 'override', teamId: null, teamRevision: null }),
    })),
  };
  const contexts = new Map([[workflowRunId, { run, history, notes }]]);
  const record = {
    workflowRunId,
    source: source(pieces),
    requests: issues,
    verified: false,
    deliveryOrigins: origins,
  };
  const records = board
    ? [
        {
          source: source(pieces.filter((p) => p.crewRunId === current)),
          workflowRunId: null,
          requests: [],
          related: prior,
        },
        { ...record, board: current },
      ]
    : [record];
  const { rows, summary } = qualityReport(records, contexts, null, review);
  return validateQualityPage({
    asOf: when(51),
    data: rows,
    source: null,
    summary,
    page: { currentPage: 0, size: 10, totalElements: rows.length, totalPages: Math.ceil(rows.length / 10), hasNextPage: false },
  });
}

it('requires sources on a fresh Verify 3 handoff and retains all five through restart and dispatch', async () => {
  const db = new Database(':memory:');
  try {
    const store = createNoteStore(db, { now: () => when(35) });
    const developer = run.definition.steps[0];
    const currentRun = (launchCommand) => ({
      ...run,
      currentStepIndex: 1,
      definition: {
        steps: [{ ...developer, agent: { ...developer.agent, launchCommand } }, run.definition.steps[1]],
      },
    });
    const service = {
      quality: vi.fn(async () =>
        source([...prior, { ...prior[0], pieceId: 'P72', mergedAt: null, commit: null }]),
      ),
    };
    const launched = currentRun('codedeck-crew run --profile trial');
    const solo = currentRun('codex');
    expect(await verificationDeliveries({ ...launched, host: 'remote' }, store, service)).toEqual([]);
    expect(await verificationDeliveries(solo, store, service)).toEqual([]);
    expect(service.quality).not.toHaveBeenCalled();
    const snapshot = await verificationDeliveries(launched, store, service);
    expect(service.quality).toHaveBeenCalledWith({ workflowRunId, crewRunId: null });
    expect(snapshot.map((item) => item.id)).toEqual(prior.map((p) => previous + '/' + p.pieceId));
    const replaced = { developerHandoffs: () => [{ stepIndex: 0, agentId: 'formerly-assigned' }] };
    expect(await verificationDeliveries(solo, replaced, service)).toEqual(snapshot);
    store.pinVerificationDeliveries(workflowRunId, 1, 3, snapshot);
    const pinned = store.verificationDeliveries(workflowRunId, 1, 3);
    expect(() => repairObligations(content, step, pinned)).toThrow(/REPAIR_ORIGIN/);
    const claim = ids.map((id, i) => 'REPAIR_ORIGIN 3 ' + id + ' ' + previous + (i === 2 ? '/P67' : '/P68'));
    const checks = repairObligations([content, ...claim].join('\n'), step, pinned);
    store.pinVerification(workflowRunId, checks);
    const next = createNoteStore(db, { now: () => when(36) });
    next.markVerificationDispatched(
      workflowRunId,
      1,
      3,
      checks.map((r) => r.checkId),
    );
    const saved = next.verificationObligations(workflowRunId);
    expect(saved).toHaveLength(5);
    for (const r of saved) {
      expect(r.originals).toEqual([previous + (r.location === 'packet.js' ? '/P68' : '/P67')]);
    }
    const issues = verificationRequests(run, next);
    expect(issues).toHaveLength(3);
    expect(report({ issues, board: true }).summary.accountability).toMatchObject({
      complete: true,
      confirmed: 4,
      pinned: 4,
      unresolved: 0,
    });
  } finally {
    db.close();
  }
});

it('attributes a repair of a prior verifier fix without treating that fix as first-pass work', () => {
  const issues = requests.map((r) => ({
    ...r,
    originals: [previous + (r.location === 'packet.js' ? '/P68' : '/P67')],
  }));
  const result = report({ issues });
  expect(
    result.data
      .filter((r) => r.source === 'verifier')
      .map((r) => r.original?.pieceId)
      .sort(),
  ).toEqual(['P67', 'P68', 'P68']);
  expect(result.summary).toMatchObject({ firstPass: 0, originals: 0, escaped: 0 });
});
it('keeps reviewed prior fixes on the source board without counting them as first-pass deliveries', () => {
  // As in Verify 2, older repairs predate explicit links to the follow-up work.
  const local = prior.slice(0, 2).map(p => ({ ...p, crewRunId: current }));
  const reviews = [current + '/P68', previous + '/P68', current + '/P67'];
  const review = id => {
    const index = ids.findIndex((_, i) => issue(i) === id);
    return { workflowRunId, version: 1, classification: 'implementation', originals: [reviews[index]] };
  };
  const pieces = [...prior, ...local];
  const workflow = report({ pieces, review });
  const board = report({ pieces, review, board: true });
  expect(workflow.summary.verifierRequests).toBe(3);
  expect(board.data.map(r => r.checkId).sort()).toEqual([ids[0], ids[2]]);
  expect(board.data.every(r => r.original.crewRunId === current && r.reviewed && !r.needsReview)).toBe(true);
  expect(board.summary).toMatchObject({
    firstPass: 0, originals: 0, escaped: 0, verifierRequests: 2, repairMs: 0,
    accountability: { confirmed: 2, pinned: 2 },
    traceability: { failedChecks: 4, linkedChecks: 4, linkedPieces: 0 },
  });
});

it('allows review of a prior delivery and rejects the current fixer as its own source', () => {
  const review = (ref) => (id) =>
    id === issue(0)
      ? { workflowRunId, version: 1, classification: 'implementation', originals: [ref] }
      : null;
  const origin = (ref) => report({ review: review(ref) }).data.find((r) => r.id === issue(0)).original;
  expect(origin(current + '/P1')).toBeNull();
  expect(origin(previous + '/P68')).toMatchObject({ memberId: 'm3', attempt: 5 });
});
it('assigns omitted work to the earlier plan, never to the member who later fixed the omission', () => {
  const pieces = [
    ...prior,
    ...fixes.map((p) => (p.internal ? { ...p, owner: member(2), initialOwner: member(2) } : p)),
  ];
  const row = report({ pieces }).data.find((r) => r.source === 'internal');
  expect(row).toMatchObject({
    originBasis: 'plan',
    confidence: 'confirmed',
    original: { memberId: 'm1', pieceId: 'P0', attempt: 6 },
    repair: { memberId: 'm2' },
    needsReview: false,
  });
  const review = validateReview({
    version: 0,
    repairId: current + '/P5',
    workflowRunId,
    crewRunId: null,
    classification: 'missing',
    originals: [current + '/P0'],
    reason: 'Confirmed omitted plan scope',
  });
  expect(
    report({ pieces, review: (id) => (id === review.repairId ? { ...review, version: 1 } : null) }).data.find(
      (r) => r.source === 'internal',
    ).original.pieceId,
  ).toBe('P0');
});
it('keeps unassigned work pending without a proven split decision', () => {
  const pieces = fixes.map(({ planOrigin, ...piece }) => piece);
  expect(report({ pieces }).data.find((r) => r.source === 'internal')).toMatchObject({
    original: null,
    needsReview: true,
  });
});
it('rejects invalid planner fields, conflicts and a plan attached to a normal fix', () => {
  const broken = [
    null,
    {},
    { ...planOrigin, pieceId: 'P5' },
    { ...planOrigin, pieceId: 'invalid' },
    { ...planOrigin, owner: null },
    ...Object.entries({
      memberId: 'reporter',
      stepIndex: null,
      attempt: 0,
      provider: 'unknown',
      model: null,
    }).map(([k, v]) => ({ ...planOrigin, owner: { ...member(1), [k]: v } })),
  ];
  for (const planOrigin of broken) expect(() => source([{ ...fixes[4], planOrigin }])).toThrow(/planOrigin/);
  for (const p of [
    { ...fixes[0], planOrigin },
    { ...fixes[4], originalIds: ['P2'] },
    { ...fixes[4], attribution: null },
  ])
    expect(() => source([p])).toThrow(/planOrigin/);
});

it('rejects invalid public provenance and attempts to use a planner as an arbitrary delivery', () => {
  const page = report();
  const fake = { ...page.data[0], originBasis: 'bogus' };
  expect(() => validateQualityPage({ ...page, data: [fake, ...page.data.slice(1)] })).toThrow(/originBasis/);
  const decision = {
    version: 0,
    repairId: current + '/P5',
    workflowRunId,
    crewRunId: null,
    classification: 'missing',
    originals: [current + '/P0'],
    reason: 'Planning omission',
  };
  expect(() => validateReview(decision)).not.toThrow();
  expect(() => validateReview({ ...decision, classification: 'implementation' })).toThrow();
});

function proof() {
  return {
    sameDeliveryTree: vi.fn(async (_, candidate, base) => candidate === sha(71) && base === sha(80)),
    replacedDelivery: vi.fn(async ({ fix, path, candidate, sources }) => {
      expect(candidate).toBe(sha(71));
      const n = path === 'packet.js' ? 68 : 67;
      expect(sources).toEqual([sha(n)]);
      expect(fix.commit).toBe(sha(n === 68 ? 1 : 2));
      return sha(n);
    }),
  };
}
function replay(git, pieces = [...prior, ...fixes], context = run, records = obligations, issues = requests) {
  return evidence.deliveryOrigins(context, source(pieces).pieces, issues, records, git);
}
it('Verify 3 preserves five checks, three issues, six follow-ups and four original assignments after a board restart', async () => {
  const git = proof();
  const origins = await replay(git);
  expect(git.replacedDelivery).toHaveBeenCalledTimes(2);
  for (const board of [true, false])
    for (const assigned of [true, false]) {
      const result = report({ origins, assigned, board });
      const { summary, data } = result;
      expect(summary).toMatchObject({
        verifierRequests: 3,
        internalRepairs: 1,
        repairPieces: 6,
        repairMs: 716913,
        originals: 0,
        traceability: {
          failedChecks: 5,
          linkedChecks: 5,
          followUpPieces: board ? 6 : 9,
          linkedPieces: 6,
          implementationMs: 423355,
          supportingMs: 293558,
          unallocatedMs: board ? 0 : 3,
          unmeasuredPieces: 0,
        },
        accountability: {
          applicable: 4,
          captured: 4,
          linked: 4,
          confirmed: 4,
          assignments: 4,
          pinned: 4,
          unresolved: 0,
          duplicateMs: 0,
          complete: board,
        },
      });
      expect(
        data
          .filter((r) => r.source === 'verifier')
          .flatMap((r) => r.checkIds)
          .sort(),
      ).toEqual([...checks].sort());
      for (const row of data) {
        const plan = row.source === 'internal';
        const pane = row.checkId === 'pane.external.draft';
        expect(row.originBasis).toBe(plan ? 'plan' : 'delivery');
        expect(row.original).toMatchObject({
          crewRunId: plan ? current : previous,
          pieceId: plan ? 'P0' : pane ? 'P67' : 'P68',
          memberId: plan ? 'm1' : pane ? 'm2' : 'm3',
          attempt: plan ? 6 : 5,
          agentId,
          agentRevision: 1,
          agentName: 'Crew example',
          originTeamName: 'Example team',
          originTeamRevision: 8,
          teamId: assigned ? teamId : null,
          teamRevision: assigned ? 8 : null,
          assignmentSource: assigned ? 'team' : 'override',
        });
        expect(row.repair.attempt).toBe(6);
      }
    }
});
it('keeps distinct line evidence separate even for the same file and fixing piece', async () => {
  const git = { ...proof(), replacedDelivery: vi.fn(async ({ line }) => (line === 29 ? sha(68) : null)) };
  const located = requests.map((r, i) => ({ ...r, line: 29 + i }));
  const origins = await replay(git, undefined, run, obligations, located);
  expect([...origins.entries()]).toEqual([[issue(0), previous + '/P68']]);
  expect(git.replacedDelivery).toHaveBeenCalledTimes(3);
});
it('does not infer ownership from a path, a remote checkout, a changed tree, missing proof, or the current repair', async () => {
  const git = proof();
  const empty = async (...args) => expect((await replay(...args)).size).toBe(0);
  await empty(git, undefined, { ...run, host: 'elsewhere' });
  await empty(git, undefined, run, []);
  await empty(
    git,
    undefined,
    run,
    obligations.map((r) => ({ ...r, candidateDigest: null })),
  );
  await empty(
    git,
    undefined,
    run,
    obligations.map((r) => ({ ...r, dispatchedAt: null })),
  );
  await empty(
    git,
    undefined,
    run,
    obligations,
    requests.map((r) => ({ ...r, originals: [previous + '/P68'] })),
  );
  await empty(
    git,
    undefined,
    run,
    obligations,
    requests.map((r) => ({ ...r, attribution: { classification: 'unresolved' } })),
  );
  await empty(git, [...prior, ...fixes.map(({ parentCommit, ...p }) => p)]);
  await empty({ ...git, sameDeliveryTree: async () => false });
  expect(git.replacedDelivery).not.toHaveBeenCalled();
  await empty({ ...git, replacedDelivery: async () => null });
  await empty({ ...git, replacedDelivery: async () => sha(1) });
});

it('exposes the same four confirmed assignments by workflow and by board without exporting the Git evidence', async () => {
  const git = proof();
  const mocks = Object.keys(git).map((k) => vi.spyOn(preimage, k).mockImplementation(git[k]));
  try {
    const api = supertest(
      express().use(
        createCrewSettingsRouter({
          service: {
            read: vi.fn(),
            save: vi.fn(),
            models: vi.fn(),
            performance: vi.fn(),
            effort: vi.fn(),
            quality: async (scope) => source(scope.crewRunId ? fixes : [...prior, ...fixes]),
          },
          pipelineRunStore: {
            get: () => run,
            participation: () => ({
              teamId,
              teamName: 'Example team',
              teamRevision: 8,
              attempts: [5, 6].map((attempt) => ({
                stepIndex: 0,
                attempt,
                agentId,
                agentRevision: 1,
                source: 'override',
                teamId: null,
                teamRevision: null,
              })),
            }),
          },
          noteStore: notes,
          performanceMonitor: { read: () => ({ groups: [], asOf: when(51) }) },
        }),
      ),
    );
    for (const scope of [{ workflowRunId }, { crewRunId: current }]) {
      const response = await api.get('/api/crew-performance/quality').query(scope).expect(200);
      expect(response.body.summary.accountability).toMatchObject({
        confirmed: 4,
        complete: !!scope.crewRunId,
        unresolved: 0,
      });
      expect(response.body.data.filter((r) => r.original.attempt === 5)).toHaveLength(3);
      expect(response.text).not.toContain(sha(71));
    }
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
});
