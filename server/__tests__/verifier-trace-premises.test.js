import { it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { verifierIssueId } from '../pipelines/verifier-issue-id.js';
const uuid = (n) => '11df89a1-ab09-4028-bcca-' + String(n).padStart(12, '0');
const workflowRunId = uuid(1),
  crewRunId = uuid(2);
it('preserves the public repair ID while scoping the same rule to one run, step and attempt', () => {
  const key = verifierIssueId(workflowRunId, 1, 1, 'advice.current');
  expect(key).toBe(
    createHash('sha256')
      .update(JSON.stringify([workflowRunId, 1, 1, 'advice.current']))
      .digest('hex'),
  );
  expect(
    new Set([
      key,
      verifierIssueId(uuid(3), 1, 1, 'advice.current'),
      verifierIssueId(workflowRunId, 2, 1, 'advice.current'),
      verifierIssueId(workflowRunId, 1, 2, 'advice.current'),
      verifierIssueId(workflowRunId, 1, 1, '@remaining-tasks'),
    ]).size,
  ).toBe(5);
});
it('requires valid workflow, step, attempt and check identity before issuing a repair ID', () => {
  for (const [i, x] of [
    [0, 'bad'],
    [1, -1],
    [1, 33],
    [1, 0.2],
    [2, 0],
    [2, 1.5],
    [2, Number.MAX_SAFE_INTEGER + 1],
    [3, null],
    [3, ''],
    [3, 'a '.repeat(2)],
    [3, 'x'.repeat(257)],
  ]) {
    const args = [workflowRunId, 1, 1, 'check'];
    args[i] = x;
    expect(() => verifierIssueId(...args)).toThrow(/issue/i);
  }
});
import { qualityReport } from '../pipelines/crew-quality.js';
import { validateQualitySource, validateQualityPage } from '../../shared/crew-quality.mjs';
const when = (n) => new Date(Date.UTC(2026, 11, 26, 16, n)).toISOString();
const groups = [
  ['advice.current', '008b806e19c2d0fc', 'ed93173e3da8a626', 'd6f9a4420f69805f', 'review-1-1-1'],
  ['binding.folder', 'd41d651a16196fdf', 'review-1-1-2'],
  ['packet.recent', 'a010dafb565ce48b', 'review-1-1-3'],
  ['packet.correction', 'review-1-1-4'],
  ['review-1-1-5', '4f36c26bccd4483c', 'dda15ff4b3327ae3'],
];
const names = ['scheduler.js', 'conversation-binder.js', 'packet.js', 'packet.js', 'ToastContext.jsx'];
const originals = [[36, 41], [35], [5], [5], [17, 43, 44]];
const requests = groups.map((checkIds, i) => ({
  stepIndex: 1,
  attempt: 1,
  createdAt: when(3),
  impact: 'product',
  location: names[i],
  line: 1,
  checkId: checkIds[0],
  checkIds,
  originals: originals[i].map((n) => crewRunId + '/P' + n),
  attribution: { classification: 'implementation', checkId: checkIds[0], reason: 'reproduced' },
}));
const obligations = groups.flatMap((ids) =>
  ids.map((checkId) => ({ stepIndex: 1, attempt: 1, checkId, canonicalCheckId: ids[0] })),
);
const owner = { stepIndex: 0, attempt: 3, provider: 'codex', model: 'gpt-6.2-sol', memberId: 'm6' };
const base = {
  crewRunId,
  workflowRunId,
  round: 1,
  paths: ['packet.js'],
  originalIds: [],
  owner,
  initialOwner: owner,
  internal: false,
  followUp: false,
  mergedAt: when(2),
  createdAt: when(1),
  effortMs: 5,
  requester: null,
  units: ['T1'],
  changes: [],
  commit: 'a'.repeat(40),
  attribution: null,
};
const first = [
  [36, 4],
  [41, 2],
  [35, 5],
  [5, 6],
  [17, 1],
  [43, 3],
  [44, 5],
].map(([n, m]) => ({ ...base, pieceId: 'P' + n, owner: { ...owner, memberId: 'm' + m } }));
const issue = (i) => verifierIssueId(workflowRunId, 1, 1, groups[i][0]);
const fixes = [
  [185709, [2, 3]],
  [81773, [1]],
  [242951, [0]],
  [174997, [4]],
  [299253, [4]],
  [735020, [0, 1, 2, 3]],
].map(([effortMs, idx], i) => ({
  ...base,
  pieceId: 'P' + (58 + i),
  paths: [
    i === 4 ? 'suggestion-toast.mjs' : i === 5 ? 'suggestion-journey-freshness.test.js' : names[idx[0]],
  ],
  followUp: true,
  createdAt: when(4),
  mergedAt: when(5),
  owner: { ...owner, attempt: 4, memberId: 'm8' },
  issueIds: idx.map(issue),
  activity: i < 4 ? 'implementation' : 'test',
  effortMs,
}));
const source = (pieces) =>
  validateQualitySource(
    { pieces, costTurns: 0, closed: 0, unresolved: 0, costUsd: null },
    { workflowRunId, crewRunId: null },
  );
function report(pieces = fixes, issues = requests, checks = obligations, filter = null, reviewFor) {
  const history = {
    teamId: uuid(6),
    teamName: 'Med Tier',
    teamRevision: 8,
    attempts: [3, 4].map((attempt) => ({
      stepIndex: 0,
      attempt,
      agentId: uuid(attempt),
      agentRevision: 1,
      teamId: null,
      teamRevision: null,
      source: 'override',
    })),
  };
  const contexts = new Map([
    [
      workflowRunId,
      { history, notes: { verificationObligations: () => checks }, run: { definition: { steps: [] } } },
    ],
  ]);
  const { rows, summary } = qualityReport(
    [{ workflowRunId, source: source([...first, ...pieces]), requests: issues, verified: false }],
    contexts,
    filter,
    reviewFor,
  );
  return {
    asOf: when(9),
    source: filter,
    data: rows,
    summary,
    page: { currentPage: 0, size: 20, totalElements: rows.length, totalPages: 1, hasNextPage: false },
  };
}
it('reconciles 16 failed checks with five distinct issues and six timed pieces P58–P63 exactly once', () => {
  const page = report();
  expect(page.summary).toMatchObject({
    verifierRequests: 5,
    repairPieces: 6,
    repairMs: 1719703,
    accountability: { complete: true, duplicateMs: 0 },
    traceability: {
      failedChecks: 16,
      linkedChecks: 16,
      followUpPieces: 6,
      linkedPieces: 6,
      unmeasuredPieces: 0,
      implementationMs: 685430,
      supportingMs: 1034273,
      unallocatedMs: 0,
    },
  });
  const { data } = validateQualityPage(page);
  expect(data.map((r) => r.checkIds)).toEqual(groups);
  expect(data.map((r) => r.followUps.map((f) => f.piece.pieceId))).toEqual([
    ['P60', 'P63'],
    ['P59', 'P63'],
    ['P58', 'P63'],
    ['P58', 'P63'],
    ['P61', 'P62'],
  ]);
  expect(data.map((r) => [r.original, ...r.additionalOriginals].map((p) => p.memberId))).toEqual([
    ['m4', 'm2'],
    ['m5'],
    ['m6'],
    ['m6'],
    ['m1', 'm3', 'm5'],
  ]);
  expect(data[2].original).toMatchObject({
    agentId: uuid(3),
    teamId: null,
    assignmentSource: 'override',
    originTeamRevision: 8,
    originTeamName: 'Med Tier',
  });
  expect(data[2].repair.agentId).toBe(uuid(4));
  expect(validateQualityPage(report(undefined, undefined, undefined, 'work')).summary).toEqual(page.summary);
});
it('blocks a complete assessment if an alias is lost or supporting work is unlinked or untimed', () => {
  const lost = report(
    fixes,
    requests.map((r, i) => (i ? r : { ...r, checkIds: r.checkIds.slice(0, -1) })),
  );
  expect(lost.summary.traceability).toMatchObject({ failedChecks: 16, linkedChecks: 15 });
  const legacy = report(fixes.map(({ issueIds, activity, ...p }) => p));
  expect(legacy.summary).toMatchObject({
    repairMs: 685430,
    traceability: { unallocatedMs: 1719703, linkedPieces: 0, followUpPieces: 6 },
  });
  const untimed = report(fixes.map((p, i) => (i === 5 ? { ...p, effortMs: null } : p)));
  expect(untimed.summary.traceability.unmeasuredPieces).toBe(1);
  for (const p of [legacy, lost, untimed])
    expect(validateQualityPage(p).summary.accountability.complete).toBe(false);
});
it('rejects invalid issue and activity pairs, foreign issues, future requests and repeated proof identities', () => {
  for (const bad of [
    { issueIds: [] },
    { issueIds: ['A'.repeat(64)] },
    { issueIds: null },
    { issueIds: [issue(1), issue(1)] },
    { activity: undefined },
    { activity: 'other' },
    { followUp: false },
  ]) {
    expect(() => source([{ ...fixes[0], ...bad }])).toThrow(/issueIds|activity/);
  }
  for (const bad of [
    { issueIds: [verifierIssueId(uuid(6), 1, 1, groups[0][0])] },
    { createdAt: when(1) },
    { createdAt: null },
  ])
    expect(() => report([{ ...fixes[0], ...bad }])).toThrow(/issue/i);
  expect(() => report(fixes, [...requests, requests[0]])).toThrow(/duplicate/i);
});
it('validates every trace counter, check, activity, assignment, identity and duration on read', () => {
  const page = report();
  for (const field of Object.keys(page.summary.traceability)) {
    const bad = structuredClone(page);
    bad.summary.traceability[field] = -1;
    expect(() => validateQualityPage(bad)).toThrow(/traceability/);
  }
  for (const change of [
    (r) => (r.checkIds = []),
    (r) => r.checkIds.push('bad id'),
    (r) => r.checkIds.push(r.checkId),
    (r) => (r.followUps = null),
    (r) => r.followUps.push(r.followUps[0]),
    (r) => (r.followUps[0].activity = 'other'),
    (r) => (r.followUps[0].piece = null),
    (r) => (r.followUps[0].effortMs = -1),
    (r) => (r.original.assignmentSource = 'guess'),
    (r) => (r.original.originTeamName = ''),
    (r) => (r.original.originTeamRevision = null),
  ]) {
    const bad = structuredClone(page);
    change(bad.data[0]);
    expect(() => validateQualityPage(bad)).toThrow();
  }
});

import Database from 'better-sqlite3';
import { createNoteStore } from '../pipelines/note-store.js';
import { verificationRequests, repairObligations } from '../pipelines/verification-requests.js';
it('replays the sixteen proof IDs through persisted Verify, grouped dispatch and the six Crew receipts after restart', () => {
  const db = new Database(':memory:');
  try {
    const notes = createNoteStore(db, { now: () => when(3) });
    const run = {
      id: workflowRunId,
      definition: {
        steps: [
          { kind: 'node', name: 'Develop', role: 'Developer', prompt: 'build' },
          { kind: 'node', name: 'Verify', role: 'Tester', prompt: 'check' },
        ],
      },
    };
    const step = { stepIndex: 1, stepName: 'Verify', attempt: 1, candidateDigest: 'b'.repeat(64) };
    const content = groups
      .flatMap((ids, i) =>
        ids.flatMap((id) => [
          'REPAIR 1 ' + id + ' | ' + names[i] + ':1 | observed defect',
          'CASES 1 ' +
            id +
            ' | Rule ' +
            i +
            ' fails | none: ' +
            (id === ids[0] ? 'deterministic' : 'same rule as ' + ids[0]),
          'IMPACT 1 ' + id + ' product',
          'REPAIR_CAUSE 1 ' + id + ' implementation | reproduced',
          ...requests[i].originals.map((piece) => 'REPAIR_ORIGIN 1 ' + id + ' ' + piece),
        ]),
      )
      .join('\n');
    const batch = repairObligations(content, step);
    expect(batch).toHaveLength(16);
    notes.pinVerification(workflowRunId, batch);
    notes.markVerificationDispatched(workflowRunId, 1, 1, groups.flat());
    const reopened = createNoteStore(db);
    const ledger = reopened.verificationObligations(workflowRunId);
    const projected = verificationRequests(run, reopened);
    const page = validateQualityPage(report(fixes, projected, ledger));
    expect(new Map(page.data.map((r) => [r.checkId, new Set(r.checkIds)]))).toEqual(
      new Map(groups.map((ids) => [ids[0], new Set(ids)])),
    );
    expect(page.summary).toEqual(report().summary);
  } finally {
    db.close();
  }
});
it('keeps an internal service repair separate from verifier activity in the same follow-up round', () => {
  const { issueIds, activity, ...job } = fixes[0];
  const p = report([
    ...fixes,
    { ...job, pieceId: 'P64', internal: true, originalIds: ['P5'], effortMs: 300 },
  ]);
  expect(p.summary).toMatchObject({
    internalRepairs: 1,
    repairMs: 1720003,
    traceability: { followUpPieces: 6, linkedPieces: 6, unallocatedMs: 0 },
  });
});
it('retains a validated first parent for each new delivery, with no fabricated historical revision', () => {
  const parentCommit = 'b'.repeat(40);
  expect(source([{ ...first[0], parentCommit }]).pieces[0].parentCommit).toBe(parentCommit);
  expect(source(first).pieces[0]).not.toHaveProperty('parentCommit');
  for (const bad of [null, 'x', 'a'.repeat(40), 'b'.repeat(64)]) {
    expect(() => source([{ ...first[0], parentCommit: bad }])).toThrow(/parentCommit/);
  }
  expect(() => source([{ ...first[0], parentCommit, commit: null }])).toThrow(/parentCommit/);
});
it('rejects a team silently attached to an override and rejects a team assignment without its revision', () => {
  for (const change of [
    (p) => Object.assign(p, { teamId: uuid(8), teamRevision: 1 }),
    (p) => (p.assignmentSource = 'team'),
  ]) {
    const page = report();
    change(page.data[0].original);
    expect(() => validateQualityPage(page)).toThrow(/assignmentSource/);
  }
});
it('requires a matching earlier solo handoff across aliases and flags competing attempts', () => {
  const attempts = [1, 2].map((attempt) => ({
    agentId: uuid(10 + attempt),
    agentRevision: 1,
    teamId: null,
    teamRevision: null,
    stepIndex: 0,
    attempt,
  }));
  const run = {
    id: workflowRunId,
    definition: {
      steps: [
        {
          kind: 'node',
          role: 'Developer',
          name: 'Develop',
          prompt: 'build',
          agent: { id: uuid(11), launchCommand: 'codex' },
        },
        { repeat: { mode: 'loop_back', toStepIndex: 0 } },
      ],
    },
  };
  const receipts = attempts.map((r, i) => ({ ...r, createdAt: when(1), checkIds: [groups[0][1 - i]] }));
  function read(count) {
    const history = { attempts };
    const notes = { developerHandoffs: () => receipts.slice(0, count), list: () => [] };
    const ctx = { run, history, notes, development: new Map() };
    return qualityReport(
      [{ workflowRunId, source: source([]), requests: [{ ...requests[0], originals: [] }] }],
      new Map([[workflowRunId, ctx]]),
      null,
    ).rows[0];
  }
  expect(read(1)).toMatchObject({ confidence: 'confirmed', original: { agentId: uuid(11) } });
  expect(read(2)).toMatchObject({ link: 'ambiguous', needsReview: true, original: null });
});
it('rejects issue receipts that predate dispatch and mismatched recorded targets', () => {
  const late = obligations.map((row) => ({ ...row, dispatchedAt: when(6) }));
  expect(() => report(fixes, requests, late)).toThrow(/issue/i);
  const changed = report(
    fixes,
    requests,
    obligations.map((row, i) => (i === 1 ? { ...row, canonicalCheckId: groups[1][0] } : row)),
  );
  expect(changed.summary.traceability.linkedChecks).toBe(15);
  expect(changed.summary.accountability.complete).toBe(false);
});
it('keeps an inherited original visible on the fixing board and counts shared local effort once', () => {
  const current = uuid(30);
  const local = fixes.map((p) => ({ ...p, crewRunId: current }));
  const { summary, rows } = qualityReport(
    [
      { workflowRunId: null, source: source(local), requests: [] },
      { workflowRunId, source: source([...first, ...local]), board: current, requests },
    ],
    new Map(),
    null,
  );
  expect(summary).toMatchObject({
    originals: 0,
    firstPass: 0,
    repairMs: 1719703,
    verifierRequests: 5,
    traceability: { failedChecks: 16, linkedPieces: 6 },
  });
  expect(rows[0].original.crewRunId).toBe(crewRunId);
  expect(rows[0].repair.crewRunId).toBe(current);
});
it('does not certify linked pieces when they collectively omit one dispatched issue', () => {
  const withoutCorrection = fixes.map((f) => ({
    ...f,
    issueIds: f.issueIds.filter((id) => id !== issue(3)),
  }));
  const partial = validateQualityPage(report(withoutCorrection));
  expect(partial.summary.traceability.linkedPieces).toBe(6);
  expect(partial.summary.accountability.complete).toBe(false);
  expect(partial.data.filter((r) => r.needsReview).map((r) => r.checkId)).toEqual(['packet.correction']);
  expect(partial.data[3].repair).toBeNull();
});
it('does not discard a historical decision when a check becomes an alias', () => {
  const formerId = verifierIssueId(workflowRunId, 1, 1, groups[0][1]);
  const review = { workflowRunId, crewRunId: null, classification: 'baseline', version: 1, originals: [] };
  const get = (id) => (id === formerId ? review : null);
  const prior = report(fixes, requests, obligations, null, get);
  expect(prior.data[0]).toMatchObject({
    needsReview: true,
    classification: 'unresolved',
    original: null,
    version: 0,
  });
  const reconciled = report(fixes, requests, obligations, null, (id) => (id === issue(0) ? review : get(id)));
  expect(reconciled.data[0]).toMatchObject({
    needsReview: false,
    classification: 'baseline',
    original: null,
    version: 1,
  });
});
