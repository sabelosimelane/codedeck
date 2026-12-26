import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import Database from 'better-sqlite3';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';
import { qualityReport, reconcileRepairs } from '../pipelines/crew-quality.js';
import { validateQualitySource } from '../../shared/crew-quality.mjs';

const id = (n) => '11df89a1-ab09-4028-bcca-' + String(n).padStart(12, '0');
const when = (n) => new Date(Date.UTC(2026, 4, 2, 1, n)).toISOString();
const crewRunId = id(1),
  workflowRunId = id(2),
  scope = { crewRunId: null, workflowRunId };
const owner = { stepIndex: 0, attempt: 1, memberId: 'm1', provider: 'codex', model: 'dev' };
const first = {
  crewRunId,
  workflowRunId,
  round: 1,
  pieceId: 'P1',
  paths: ['file.js'],
  originalIds: [],
  owner,
  initialOwner: owner,
  internal: false,
  followUp: false,
  mergedAt: when(2),
  createdAt: when(1),
  effortMs: 500,
  requester: null,
  units: ['T1'],
  changes: [{ path: 'file.js', from: 4, to: 8 }],
  commit: 'a'.repeat(40),
  attribution: null,
};
const other = {
  ...first,
  pieceId: 'P2',
  units: ['T2'],
  owner: { ...owner, memberId: 'm3' },
  changes: [{ path: 'file.js', from: 12, to: 13 }],
};
const repair = {
  ...first,
  pieceId: 'P3',
  internal: true,
  paths: ['other.js'],
  changes: [],
  originalIds: [],
  owner: { ...owner, attempt: 2, memberId: 'm2' },
  createdAt: when(4),
  mergedAt: when(5),
  effortMs: 75,
  attribution: { classification: 'unresolved', checkId: null, reason: 'private reason' },
};
const run = {
  id: workflowRunId,
  definition: {
    steps: [
      {
        kind: 'node',
        role: 'Developer',
        name: 'Develop',
        prompt: 'build',
        agent: { id: id(3), name: 'builder', launchCommand: 'codex', assignment: { agentRevision: 1 } },
      },
      {
        kind: 'node',
        name: 'Verify',
        role: 'Tester',
        prompt: 'Check',
        repeat: { mode: 'loop_back', toStepIndex: 0 },
      },
    ],
  },
};
const original = {
  stepIndex: 0,
  attempt: 1,
  agentId: id(3),
  agentRevision: 1,
  teamId: id(4),
  teamRevision: 1,
  provider: 'codex',
};
const history = {
  teamId: id(4),
  teamRevision: 1,
  teamName: 'Origin',
  attempts: [
    original,
    { ...original, attempt: 2, agentId: id(5), teamRevision: 2 },
    { ...original, stepIndex: 1, agentId: id(6) },
  ],
};
const snapshot = (pieces) => ({ pieces, closed: 4, costTurns: 0, costUsd: null, unresolved: 0 });
const url = '/api/crew-performance/quality';
const review = {
  ...scope,
  repairId: crewRunId + '/P3',
  classification: 'implementation',
  originals: [crewRunId + '/P1'],
  reason: 'private proof',
  version: 0,
};
let db;
beforeEach(() => {
  db = new Database(':memory:');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});
function setup({
  pieces = [first, other, repair],
  workflowPieces = pieces,
  notes = [],
  definition = run.definition,
  journal = history,
} = {}) {
  const service = {
    read() {},
    save() {},
    performance() {},
    models() {},
    effort() {},
    quality: async (q) =>
      validateQualitySource(
        snapshot(
          (q.crewRunId ? pieces : workflowPieces).filter((p) =>
            q.crewRunId ? p.crewRunId === q.crewRunId : p.workflowRunId === q.workflowRunId,
          ),
        ),
        q,
      ),
  };
  const pipelineRunStore = { get: () => ({ ...run, definition }), participation: () => journal };
  const noteStore = {
    list: (_id, q) =>
      notes
        .filter((n) => q.stepIndex === undefined || q.stepIndex === n.stepIndex)
        .slice(q.offset, q.offset + q.limit),
  };
  const api = supertest(
    express().use(
      createCrewSettingsRouter({
        db,
        service,
        pipelineRunStore,
        noteStore,
        performanceMonitor: { read: () => ({ asOf: when(10), groups: [] }) },
      }),
    ),
  );
  return {
    api,
    put: (body) => api.put(url + '/review').send(body),
    read: (q = {}) =>
      api
        .get(url)
        .query({ workflowRunId, ...q })
        .expect(200),
  };
}
const request = {
  stepIndex: 1,
  attempt: 1,
  checkId: 'A',
  location: 'file.js',
  line: 5,
  originals: [],
  impact: 'product',
  createdAt: when(3),
  attribution: { classification: 'implementation', reason: 'private reason', checkId: 'A' },
};
function report(pieces, requests, extra = {}) {
  const contexts = new Map([
    [workflowRunId, { run, history, notes: { list: () => [] }, development: new Map(), ...extra }],
  ]);
  return qualityReport(
    [{ source: snapshot(pieces), workflowRunId, requests, verified: true }],
    contexts,
    null,
  );
}
it('keeps ambiguous repairs pending and records a reviewed origin across restarts without relabeling the fixer', async () => {
  const { read, put } = setup();
  const pending = (await read({ source: 'pending' })).body;
  expect(pending.summary.accountability).toEqual({
    captured: 1,
    classified: 0,
    applicable: 1,
    linked: 0,
    assignments: 0,
    pinned: 0,
    confirmed: 0,
    inferred: 0,
    unresolved: 1,
    duplicateMs: 0,
    complete: false,
  });
  expect(pending.data[0]).toMatchObject({ needsReview: true, version: 0, confidence: 'unresolved' });
  expect((await put(review).expect(200)).body).toEqual({ version: 1 });
  const { body } = await setup().read();
  expect(body.summary.accountability).toMatchObject({
    classified: 1,
    linked: 1,
    pinned: 1,
    confirmed: 1,
    unresolved: 0,
    complete: true,
  });
  expect(body.data[0]).toMatchObject({
    version: 1,
    reviewed: true,
    confidence: 'confirmed',
    original: { memberId: 'm1', agentId: id(3), teamRevision: 1 },
    repair: { memberId: 'm2', agentId: id(5), teamRevision: 2 },
  });
  expect(JSON.stringify(body)).not.toMatch(/private|file.js/);
  expect((await read({ source: 'pending' })).body.page.totalElements).toBe(0);
  const work = await read({ source: 'work' });
  expect(work.body.data.find((r) => r.original.pieceId === 'P1')).toMatchObject({
    internal: 1,
    units: ['T1'],
    commit: first.commit,
  });
});
it('prevents concurrent overwrites and preserves earlier review evidence', async () => {
  const { put, read } = setup();
  const res = await Promise.all([put(review), put({ ...review, originals: [crewRunId + '/P2'] })]);
  expect(res.map((x) => x.status).sort()).toEqual([200, 409]);
  const update = { ...review, version: 1, classification: 'baseline', originals: [] };
  await put(update).expect(200);
  expect((await read()).body.data[0]).toMatchObject({
    version: 2,
    confidence: 'exception',
    original: null,
    needsReview: false,
  });
  expect(db.prepare('SELECT count(*) as n FROM repair_reviews').get().n).toBe(2);
});
it('classifies service failures and baseline exceptions without charging a developer', async () => {
  for (const classification of ['infrastructure', 'baseline']) {
    const { body } = await setup({
      pieces: [
        first,
        { ...repair, paths: first.paths, attribution: { ...repair.attribution, classification } },
      ],
    }).read();
    expect(body.data[0]).toMatchObject({ classification, original: null, confidence: 'exception' });
    expect(body.summary).toMatchObject({ firstPass: 1, accountability: { applicable: 0, complete: true } });
  }
});
it('attributes an omission to the original unit owner without adding unmerged work to first-pass yield', () => {
  const missing = { ...first, mergedAt: null, commit: null, owner: other.owner };
  const { rows, summary } = report(
    [
      missing,
      other,
      { ...repair, attribution: { ...repair.attribution, classification: 'missing', checkId: 'T1' } },
    ],
    [],
  );
  expect(rows[0]).toMatchObject({
    confidence: 'inferred',
    needsReview: true,
    original: { pieceId: 'P1', memberId: 'm1', agentId: id(3), teamRevision: 1 },
  });
  expect(summary).toMatchObject({ originals: 1, firstPass: 1, accountability: { complete: false } });
});
it('uses changed lines only for unique earlier contributors and leaves conflicting evidence open', () => {
  const { rows } = report([first, other], [request, { ...request, checkId: 'B', line: 11 }]);
  expect(rows[0]).toMatchObject({ confidence: 'inferred', original: { pieceId: 'P1' }, needsReview: true });
  expect(rows[1]).toMatchObject({ link: 'ambiguous', original: null });
});
it('charges multi-piece integrations once and flags missing pinned assignments', () => {
  const p = {
    ...repair,
    originalIds: ['P1', 'P2'],
    attribution: { ...repair.attribution, classification: 'integration' },
  };
  const valid = report([first, other, p], []);
  expect(valid.summary).toMatchObject({
    internalAffected: 2,
    repairMs: 75,
    accountability: { assignments: 2, pinned: 2, confirmed: 1, duplicateMs: 0, complete: true },
  });
  expect(
    report([first, other, p], [], { history: { ...history, attempts: [] } }).summary.accountability,
  ).toMatchObject({ pinned: 0, complete: false, unresolved: 1 });
});
it('pins an explicit developer check before verifier feedback independently of the later retry', () => {
  const handoff = { ...original, createdAt: when(2), pass: 1, checkIds: ['A'] };
  const notes = {
    developerHandoffs: () => [handoff, { ...handoff, attempt: 2, createdAt: when(5) }],
    list: () => [],
  };
  const v = report([], [request], { notes });
  expect(v.rows[0]).toMatchObject({
    link: 'step',
    confidence: 'confirmed',
    original: { agentId: id(3), teamId: id(4), attempt: 1 },
  });
  expect(v.summary.accountability.complete).toBe(true);
});
it('rejects unknown, future, self and out-of-scope repair references and wrong roles', async () => {
  const { put } = setup({ pieces: [first, { ...other, mergedAt: when(7) }, repair] });
  for (const ref of [id(8) + '/P1', crewRunId + '/P2', crewRunId + '/P3', 'step/0/2', 'step/1/1'])
    await put({ ...review, originals: [ref] }).expect(400);
  await put({ ...review, repairId: crewRunId + '/P9' }).expect(404);
  await put({ ...review, version: 1 }).expect(409);
});
it('accepts only complete, bounded review requests with traced validation errors', async () => {
  const { put, api } = setup();
  await put({}).expect(400);
  const bad = [
    ...Object.keys(review).map((key) => ({ [key]: undefined })),
    { classification: 'wrong' },
    { classification: 'baseline' },
    { reason: '' },
    { reason: ' ' },
    { reason: 'x'.repeat(1001) },
    { reason: 'a\0b' },
    { version: -1 },
    { version: 1.5 },
    { version: Number.MAX_SAFE_INTEGER },
    { originals: [] },
    { originals: ['step/0/0'] },
    { originals: [...review.originals, ...review.originals] },
    { originals: null },
    { workflowRunId: 'bad' },
    { crewRunId },
    { repairId: '<script>' },
    { extra: 'DROP TABLE' },
  ];
  for (const patch of bad) {
    const r = await put({ ...review, ...patch }).expect(400);
    expect(r.body).toMatchObject({
      status: 400,
      traceId: r.headers['x-trace-id'],
      errors: expect.any(Array),
    });
    expect(r.text).not.toMatch(/private|<script>|DROP TABLE/);
  }
  await api
    .put(url + '/review')
    .set('Content-Type', 'application/json')
    .send('{')
    .expect(400);
  await api
    .put(url + '/review?test=1')
    .send(review)
    .expect(400);
  await api.post(url + '/review').expect(405);
  await put({ ...review, reason: 'x' }).expect(200);
  await put({ ...review, version: 1, reason: 'x'.repeat(1000) }).expect(200);
});
it('reconciles projected repair IDs and charged effort against the independent source totals', () => {
  const { rows, summary } = report([first, repair], []);
  expect(reconcileRepairs([], summary)).toMatchObject({ captured: 0, complete: false });
  expect(reconcileRepairs(rows, { ...summary, repairMs: 150 })).toMatchObject({
    captured: 1,
    duplicateMs: 75,
    complete: false,
  });
  expect(reconcileRepairs([...rows, ...rows], { ...summary, internalRepairs: 2 })).toMatchObject({
    captured: 1,
    duplicateMs: 0,
    complete: false,
  });
});
it('keeps a missing unit with its original round owner even when a later piece touched the file', () => {
  const missing = { ...first, mergedAt: null, paths: ['not-yet.js'], commit: null };
  const p = {
    ...repair,
    paths: other.paths,
    attribution: { ...repair.attribution, classification: 'missing', checkId: 'T1' },
  };
  const { rows } = report([missing, other, { ...first, pieceId: 'P8', round: 2, paths: ['x'] }, p], []);
  expect(rows[0]).toMatchObject({ link: 'unit', original: { pieceId: 'P1' }, needsReview: true });
  expect(report([missing, { ...p, originalIds: ['P9'] }], []).rows[0].original).toBeNull();
});
it('refuses a standalone review for a workflow repair and surfaces corrupt persisted reviews', async () => {
  const { put, api } = setup();
  await put({ ...review, workflowRunId: null, crewRunId }).expect(404);
  await put(review).expect(200);
  db.prepare('update repair_reviews set decision=?').run('private corrupt record');
  const r = await api.get(url).query({ workflowRunId }).expect(500);
  expect(r.text).not.toContain('private');
});
const verifyNote = {
  runId: workflowRunId,
  stepIndex: 1,
  stepName: 'Verify',
  status: 'written',
  attempt: 1,
  pass: 1,
  id: 1,
  createdAt: when(2),
  content: 'checked',
};
it('can assign a verification fault to the earlier verifier and preserve the later requester', async () => {
  const notes = [
    verifyNote,
    {
      ...verifyNote,
      attempt: 2,
      id: 2,
      createdAt: when(6),
      content: 'REPAIR 2 A | file.js | issue\nREPAIR_CAUSE 2 A verification | private proof',
    },
  ];
  const { read, put } = setup({
    notes,
    pieces: [first],
    journal: {
      ...history,
      attempts: [...history.attempts, { ...original, stepIndex: 1, attempt: 2, agentId: id(7) }],
    },
  });
  const [row] = (await read()).body.data;
  expect(row).toMatchObject({ classification: 'verification', needsReview: true, original: null });
  await put({ ...review, repairId: row.id, classification: 'verification', originals: ['step/1/1'] }).expect(
    200,
  );
  expect((await read()).body.data[0]).toMatchObject({
    original: { agentId: id(6), teamId: id(4) },
    requestedBy: { agentId: id(7) },
    needsReview: false,
  });
});
it('follows a reviewed internal repair to the original when a verifier cites the fix', async () => {
  const notes = [
    {
      ...verifyNote,
      createdAt: when(6),
      content:
        'REPAIR 1 A | other.js | defect\nREPAIR_ORIGIN 1 A ' +
        crewRunId +
        '/P3\nREPAIR_CAUSE 1 A implementation | private proof',
    },
  ];
  const { read, put } = setup({ notes });
  await put(review).expect(200);
  const r = await read({ source: 'verifier' });
  expect(r.body.data[0]).toMatchObject({
    confidence: 'confirmed',
    original: { pieceId: 'P1', memberId: 'm1' },
    needsReview: false,
  });
});

it('traces an explicit UX repair to the original team, then allows review against the earlier analyst', async () => {
  const definition = {
    steps: [
      { ...run.definition.steps[0], role: 'Analyst' },
      { ...run.definition.steps[1], role: 'UX Reviewer', name: 'UX review' },
    ],
  };
  const notes = [
    { ...verifyNote, stepIndex: 0, stepName: 'Develop' },
    {
      ...verifyNote,
      stepName: 'UX review',
      createdAt: when(6),
      id: 2,
      content:
        'REPAIR 1 ux-login | file.js | fails\nREPAIR_ORIGIN 1 ux-login ' +
        crewRunId +
        '/P1\nREPAIR_CAUSE 1 ux-login implementation | private evidence',
    },
  ];
  const { read, put } = setup({ definition, notes, pieces: [first] });
  const [row] = (await read()).body.data;
  expect(row).toMatchObject({
    source: 'verifier',
    original: { memberId: 'm1', teamId: id(4) },
    requestedBy: { agentId: id(6) },
    confidence: 'confirmed',
  });
  await put({ ...review, repairId: row.id, classification: 'specification', originals: ['step/0/1'] }).expect(
    200,
  );
  expect((await read()).body.data[0]).toMatchObject({
    classification: 'specification',
    original: { agentId: id(3), memberId: null, teamId: id(4) },
    needsReview: false,
  });
});

it('recognizes an earlier independent review capability when a custom role made the verification mistake', async () => {
  const definition = {
    steps: [
      run.definition.steps[0],
      { ...run.definition.steps[1], role: 'Custom', reviewCapability: 'independent' },
    ],
  };
  const { put, read } = setup({ definition, notes: [verifyNote] });
  await put({ ...review, classification: 'verification', originals: ['step/1/1'] }).expect(200);
  expect((await read()).body.data[0]).toMatchObject({
    classification: 'verification',
    original: { stepIndex: 1, agentId: id(6) },
    needsReview: false,
  });
});

it('keeps later handoffs out of the confirmed set across timezone offsets', () => {
  const future = { ...original, createdAt: '2026-05-02T00:01:00-02:00', pass: 1, checkIds: ['A'] };
  const notes = { developerHandoffs: () => [future], list: () => [] };
  expect(report([], [request], { notes }).rows[0]).toMatchObject({ original: null, needsReview: true });
});

it('does not count an unversioned assignment as pinned', () => {
  const partial = {
    ...history,
    attempts: [{ ...original, agentRevision: null, teamId: null, teamRevision: null }],
  };
  expect(
    report([first, { ...repair, originalIds: ['P1'] }], [], { history: partial }).summary.accountability
      .pinned,
  ).toBe(0);
});

it('keeps standalone service failures reviewable against the recorded member without inventing a workflow', async () => {
  const solo = { ...owner, stepIndex: null, attempt: null };
  const work = { ...first, owner: solo, initialOwner: solo, workflowRunId: null };
  const job = {
    ...repair,
    owner: solo,
    initialOwner: null,
    workflowRunId: null,
    attribution: { ...repair.attribution, checkId: 'a'.repeat(64) },
  };
  const { api, put } = setup({ pieces: [work, job] });
  await put({ ...review, workflowRunId: null, crewRunId }).expect(200);
  const r = await api.get(url).query({ crewRunId }).expect(200);
  expect(r.body.data[0]).toMatchObject({
    workflowRunId: null,
    original: { memberId: 'm1', agentId: null, teamId: null },
    confidence: 'confirmed',
  });
  expect(r.body.summary.accountability).toMatchObject({ pinned: 1, complete: true });
});

it('reconciles a predecessor board in the same workflow from either board without counting its work twice', async () => {
  const before = { ...first, crewRunId: id(8) };
  const unrelated = { ...first, crewRunId: id(9), workflowRunId: id(10) };
  const { api, put, read } = setup({ pieces: [before, other, repair, unrelated] });
  await put({ ...review, originals: [id(9) + '/P1'] }).expect(400);
  await put({ ...review, originals: [id(8) + '/P1'] }).expect(200);
  const workflow = await read();
  expect(workflow.body.summary).toMatchObject({
    internalRepairs: 1,
    originals: 2,
    firstPass: 1,
    repairMs: 75,
  });
  for (const board of [crewRunId, id(8)]) {
    const r = await api.get(url).query({ crewRunId: board }).expect(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0]).toMatchObject({
      original: { crewRunId: id(8), pieceId: 'P1', agentId: id(3) },
      repair: { crewRunId, pieceId: 'P3' },
      needsReview: false,
    });
    expect(r.body.summary).toMatchObject({
      internalRepairs: 1,
      originals: 1,
      firstPass: board === crewRunId ? 1 : 0,
      repairMs: 75,
    });
  }
  await put({ ...review, classification: 'infrastructure', originals: [], version: 1 }).expect(200);
  expect(
    (
      await api
        .get(url)
        .query({ crewRunId: id(8) })
        .expect(200)
    ).body.data,
  ).toHaveLength(0);
});

it('shows the workflow evidence for an inherited repair on its successor board without adding predecessor work to local yield', async () => {
  const prior = { ...first, crewRunId: id(8), inherited: true };
  const finding = {
    category: 'test',
    checkId: 'A',
    path: 'file.js',
    revision: first.commit,
    line: 2,
    originalIds: [id(8) + '/P1'],
  };
  const reviewed = { ...repair, findingEvidence: { method: 'reviewed', findings: [finding] } };
  const { api, read } = setup({ pieces: [other, repair], workflowPieces: [prior, other, reviewed] });
  const board = await api.get(url).query({ crewRunId }).expect(200);
  const workflow = await read();
  for (const r of [board, workflow]) {
    expect(r.body.data[0]).toMatchObject({
      original: { crewRunId: id(8), pieceId: 'P1', memberId: 'm1' },
      attribution: { method: 'reviewed', coverage: 'complete' },
    });
    expect(r.body.summary).toMatchObject({
      repairMs: 75,
      firstPass: 1,
      accountability: { pinned: 1, linked: 1, classified: 0, unresolved: 1 },
    });
  }
  expect(board.body.summary.originals).toBe(1);
  expect(workflow.body.summary.originals).toBe(2);
});

it.each(['partial', 'complete'])(
  'retains finding coverage on a cause review with unchanged sources (%s)',
  async (coverage) => {
    const finding = {
      category: 'test',
      checkId: 'A',
      path: 'file.js',
      revision: first.commit,
      line: 2,
      originalIds: review.originals,
    };
    const doc = {
      ...finding,
      category: 'documentation',
      path: 'd.md',
      line: null,
      originalIds: coverage === 'partial' ? [] : review.originals,
    };
    const job = { ...repair, findingEvidence: { method: 'reviewed', findings: [finding, doc] } };
    const { read, put } = setup({ pieces: [first, job] });
    const partial = coverage === 'partial';
    await put({ ...review, classification: 'integration' }).expect(200);
    const { body } = await read();
    expect(body.data[0]).toMatchObject({ needsReview: partial, version: 1, attribution: { coverage } });
    expect(body.summary.coverage).toMatchObject({ findings: 2, linkedFindings: partial ? 1 : 2 });
    expect(body.summary.accountability).toMatchObject({
      classified: 1,
      unresolved: partial ? 1 : 0,
      complete: !partial,
    });
  },
);

const pauseNotes = [{ ...verifyNote, createdAt: when(6),
  content: 'REPAIR 1 A | file.js:5 | first defect\nREPAIR 1 B | file.js:6 | second defect' }];
it('counts only the current explicit owner assessment per verifier repair across pages and restarts', async () => {
  const { read, put } = setup({ notes: pauseNotes });
  const pending = (await read({ source: 'verifier' })).body;
  const [a, b] = pending.data.map(row => ({ ...review, repairId: row.id }));
  expect(pending.summary.prevention).toMatchObject({ assessedPauses: 0, unnecessaryPauses: 0 });
  await put(a).expect(200);
  expect((await read()).body.summary.prevention.assessedPauses).toBe(0);
  await put({ ...a, version: 1, designPause: 'useful' }).expect(200);
  await put({ ...a, version: 1, designPause: 'unnecessary' }).expect(409);
  await put({ ...b, designPause: 'unnecessary' }).expect(200);
  const reloaded = setup({ notes: pauseNotes });
  const { body } = await reloaded.read({ source: 'agent', size: 1 });
  expect(body.summary.prevention).toMatchObject({ assessedPauses: 2, unnecessaryPauses: 1 });
  expect((await read({ source: 'verifier' })).body.data.map(r => r.designPause)).toEqual(['useful', 'unnecessary']);
  await put({ ...a, version: 2, designPause: 'unnecessary' }).expect(200);
  expect((await read()).body.summary.prevention).toMatchObject({ assessedPauses: 2, unnecessaryPauses: 2 });
  await put({ ...a, version: 3 }).expect(200);
  expect((await read()).body.summary.prevention).toMatchObject({ assessedPauses: 1, unnecessaryPauses: 1 });
  expect(db.prepare('SELECT count(*) as n FROM repair_reviews').get().n).toBe(5);
});

it('rejects malformed or internal assessments at ingestion and on stored review reads', async () => {
  const { read, put, api } = setup({ notes: pauseNotes });
  const repairId = (await read({ source: 'verifier' })).body.data[0].id;
  const decision = { ...review, repairId };
  await put({ ...review, designPause: 'useful' }).expect(400);
  await put({ ...decision, workflowRunId: null, crewRunId, designPause: 'useful' }).expect(400);
  for (const designPause of [null, false, 1, [], {}, '', 'useful ', 'UNNECESSARY', '<private>']) {
    const { body } = await put({ ...decision, designPause }).expect(400);
    expect(body.traceId).toBeTruthy();
    expect(JSON.stringify(body.errors)).toContain('designPause');
    expect(JSON.stringify(body)).not.toContain('private');
  }
  await put({ ...decision, designPause: 'useful' }).expect(200);
  db.prepare('UPDATE repair_reviews SET decision=?').run(JSON.stringify({ ...decision, designPause: 'private' }));
  const response = await api.get(url).query({ workflowRunId }).expect(500);
  expect(response.text).not.toContain('private');
});
