import { describe, it, expect } from 'vitest';
import { validateQualityPage, validateQualitySource } from '../../shared/crew-quality.mjs';

const uid = (n) => '771de605-479e-4f8c-a836-' + String(n).padStart(12, '0');
const at = (n) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const selection = { crewRunId: null, workflowRunId: uid(1) };
const owner = { memberId: 'm1', stepIndex: 0, attempt: 1, provider: 'claude', model: 'opus' };
const piece = {
  units: ['T1'],
  commit: 'a'.repeat(40),
  changes: [{ path: 'server/main.js', from: 3, to: 8 }],
  initialOwner: owner,
  attribution: null,
  crewRunId: uid(2),
  workflowRunId: uid(1),
  round: 1,
  pieceId: 'P1',
  createdAt: at(1),
  mergedAt: at(2),
  paths: ['server/main.js'],
  internal: false,
  followUp: false,
  owner,
  requester: null,
  originalIds: [],
  effortMs: 100,
};
const source = { pieces: [piece], closed: 2, unresolved: 0, costUsd: 1.25, costTurns: 2 };
const identity = {
  ...owner,
  crewRunId: uid(2),
  round: 1,
  pieceId: 'P1',
  agentId: uid(3),
  agentName: 'Dev',
  agentRevision: 2,
  teamId: uid(4),
  teamName: 'Team',
  teamRevision: 3,
};
const entry = {
  id: 'finding-1',
  classification: 'unresolved',
  confidence: 'inferred',
  needsReview: true,
  version: 0,
  reviewed: false,
  source: 'internal',
  workflowRunId: uid(1),
  checkId: null,
  createdAt: at(3),
  impact: null,
  link: 'path',
  original: identity,
  additionalOriginals: [],
  repair: { ...identity, pieceId: 'P2' },
  requestedBy: null,
  effortMs: 100,
};
const prevention = { firstRepairs: 0, reopened: 0, executions: 0, testMs: 0, repeatMs: 0, untimed: 0 };
const summary = {
  prevention: { ...prevention, failed: 0, stopped: 0, assessedPauses: 0, unnecessaryPauses: 0 },
  metrics: { crewMs: null, repairMs: 100, linkedRepairMs: 100, implementationMs: 0, repeatMs: 0, linkedRepeatMs: 0 },
  accountability: {
    captured: 1,
    classified: 0,
    applicable: 1,
    linked: 1,
    assignments: 1,
    pinned: 1,
    unresolved: 1,
    duplicateMs: 0,
    confirmed: 0,
    inferred: 1,
    complete: false,
  },
  originals: 1,
  firstPass: 0,
  internalAffected: 1,
  escaped: 0,
  internalRepairs: 1,
  verifierRequests: 0,
  coverage: { complete: 1, partial: 0, unresolved: 0, inheritedOriginals: 0, findings: 0, linkedFindings: 0 },
  unknownOrigins: 0,
  repairMs: 100,
  measuredRepairs: 1,
  repairPieces: 1,
  verified: 1,
  runs: 1,
  costUsd: 1.25,
  costTurns: 2,
  closed: 2,
  unresolved: 0,
  costPerVerifiedUsd: 1.25,
};
const page = {
  source: null,
  asOf: at(4),
  page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false },
  data: [entry],
  summary,
};

describe('quality data boundaries', () => {
  const check = (s) => validateQualitySource(s, selection);
  it.each(['agy', 'cursor', 'grok'])('preserves %s ownership in the verified work history', provider => {
    const worker = { ...owner, provider, model: 'example' };
    const data = { ...source, pieces: [{ ...piece, owner: worker, initialOwner: worker }] };
    expect(check(data).pieces[0].owner).toEqual(worker);
    expect(() => check({ ...source, pieces: [{ ...piece, owner: { ...worker, provider: 'unknown' } }] })).toThrow(/provider/);
  });
  it('requires a valid source, matching totals and a complete original on work pages', () => {
    const row = {
      id: entry.id,
      source: 'work',
      units: piece.units,
      commit: piece.commit,
      workflowRunId: piece.workflowRunId,
      createdAt: piece.createdAt,
      original: identity,
      internal: 1,
      verifier: 0,
    };
    const work = { ...page, source: 'work', data: [row] };
    expect(validateQualityPage(work)).toEqual(work);
    for (const key of Object.keys(row))
      expect(() => validateQualityPage({ ...work, data: [{ ...row, [key]: undefined }] }), key).toThrow();
    for (const patch of [
      { original: null },
      { internal: -1 },
      { verifier: 0.1 },
      { original: { ...identity, pieceId: null } },
    ])
      expect(() => validateQualityPage({ ...work, data: [{ ...row, ...patch }] })).toThrow();
    for (const source of [undefined, 'bogus', 'internal', 'verifier', null])
      expect(() => validateQualityPage({ ...work, source })).toThrow();
    expect(() => validateQualityPage({ ...work, summary: { ...summary, originals: 2 } })).toThrow();
  });
  it('validates every accountability field and refuses a false completion', () => {
    for (const key of Object.keys(summary.accountability)) {
      for (const bad of [null, undefined, -1]) {
        expect(
          () =>
            validateQualityPage({
              ...page,
              summary: { ...summary, accountability: { ...summary.accountability, [key]: bad } },
            }),
          key,
        ).toThrow();
      }
    }
    for (const patch of [
      { complete: true },
      { classified: 2 },
      { captured: 2 },
      { applicable: 2 },
      { confirmed: 1 },
      { inferred: 2 },
      { linked: 2 },
      { pinned: 2 },
      { unresolved: 2 },
    ]) {
      expect(() =>
        validateQualityPage({
          ...page,
          summary: { ...summary, accountability: { ...summary.accountability, ...patch } },
        }),
      ).toThrow();
    }
    for (const patch of [
      { classification: 'no' },
      { confidence: 'no' },
      { version: -1 },
      { reviewed: true },
      { needsReview: false },
    ]) {
      expect(() => validateQualityPage({ ...page, data: [{ ...entry, ...patch }] })).toThrow();
    }
  });
  it('checks private origins, coverage and changed line ranges field by field', () => {
    const attribution = { classification: 'missing', reason: 'missing piece', checkId: 'T1' };
    const test = (patch) =>
      check({ ...source, pieces: [{ ...piece, internal: true, attribution, ...patch }] });
    expect(test({}).pieces[0].attribution).toEqual(attribution);
    for (const patch of [
      { units: ['bad'] },
      { units: ['T1', 'T1'] },
      { commit: 'bad' },
      { changes: [{}] },
      { changes: [{ path: '../x', from: 1, to: 2 }] },
      { changes: [{ path: 'x', from: 0, to: 1 }] },
      { changes: [{ path: 'x', from: 2, to: 1 }] },
      { initialOwner: {} },
      { initialOwner: { ...owner, memberId: 'unknown' } },
    ])
      expect(() => test(patch)).toThrow();
    for (const change of [
      { classification: 'bad' },
      { reason: '' },
      { reason: 'x'.repeat(1001) },
      { checkId: 'bad' },
      ...Object.keys(attribution).map((k) => ({ [k]: undefined })),
    ])
      expect(() => test({ attribution: { ...attribution, ...change } })).toThrow();
    for (const k of Object.keys(piece.changes[0]))
      expect(() => test({ changes: [{ ...piece.changes[0], [k]: undefined }] })).toThrow();
  });
  it('accepts complete evidence and projects only public response fields', () => {
    expect(check(source)).toEqual(source);
    expect(
      validateQualityPage({
        ...page,
        data: [{ ...entry, paths: ['private'], original: { ...identity, goal: 'private' } }],
      }),
    ).toEqual(page);
  });
  for (const [name, fields, validate] of [
    ['source', source, check],
    ['piece', piece, (p) => check({ ...source, pieces: [p] })],
    ['owner', owner, (o) => check({ ...source, pieces: [{ ...piece, owner: o }] })],
    ['page', page, validateQualityPage],
    ['summary', summary, (s) => validateQualityPage({ ...page, summary: s })],
    ['row', entry, (r) => validateQualityPage({ ...page, data: [r] })],
    ['identity', identity, (i) => validateQualityPage({ ...page, data: [{ ...entry, original: i }] })],
  ])
    it.each(Object.keys(fields))(name + ' rejects absent %s', (field) => {
      const invalid = { ...fields };
      delete invalid[field];
      expect(() => validate(invalid)).toThrow(field);
    });
  it.each([
    { workflowRunId: uid(9) },
    { paths: [], mergedAt: null },
    { paths: ['a'.repeat(2001)] },
    { paths: [''] },
    { paths: ['../x'] },
    { round: 0 },
    { pieceId: 'bad' },
    { mergedAt: at(0) },
    { originalIds: ['P1'] },
    { owner: { ...owner, attempt: null } },
    { owner: { ...owner, memberId: 'bad' } },
    { effortMs: -1 },
    { internal: 'yes' },
  ])('rejects invalid piece %j', (patch) => {
    expect(() => check({ ...source, pieces: [{ ...piece, ...patch }] })).toThrow();
  });
  it('accepts recorded changed files, validates explicit link arrays, and rejects duplicate original identities', () => {
    for (const paths of [[], ['a'.repeat(513)], Array.from({ length: 50 }, (_, i) => 'a' + i)]) {
      expect(check({ ...source, pieces: [{ ...piece, paths }] }).pieces[0].paths).toEqual(paths);
    }
    for (const originalIds of [null, ['P2'], ['P1', 'P1'], ['bad'], [null]]) {
      expect(() =>
        check({ ...source, pieces: [{ ...piece, pieceId: 'P2', internal: true, originalIds }] }),
      ).toThrow('originalIds');
    }
    for (const additionalOriginals of [null, [identity], [null], [{ ...identity, crewRunId: null }]]) {
      expect(() =>
        validateQualityPage({ ...page, data: [{ ...entry, link: 'explicit', additionalOriginals }] }),
      ).toThrow('additionalOriginals');
    }
  });
  it('rejects duplicate pieces, contradicted totals, and false precision', () => {
    expect(() => check({ ...source, pieces: [piece, piece] })).toThrow();
    expect(() => check({ ...source, costTurns: 3 })).toThrow();
    for (const patch of [
      { firstPass: 1 },
      { escaped: 2 },
      { costTurns: 1 },
      { verified: 0 },
      { costUsd: -1 },
      { repairMs: -1 },
      { costPerVerifiedUsd: 123 },
    ]) {
      expect(() => validateQualityPage({ ...page, summary: { ...summary, ...patch } })).toThrow();
    }
  });
});

import express from 'express';
import supertest from 'supertest';
import { vi, beforeEach, afterEach } from 'vitest';
import { createCrewSettings } from '../crew-settings.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';

const endpoint = '/api/crew-performance/quality';
const scope = { workflowRunId: uid(1) };
const card = { workflowId: uid(7), revision: 4, purpose: 'work' };
const outcome = { id: uid(1), updatedAt: at(50), quality: 'verified', window: 'current' };
const first = {
  stepIndex: 0,
  attempt: 1,
  agentId: uid(3),
  agentRevision: 2,
  teamId: uid(4),
  teamRevision: 3,
};
const second = {
  stepIndex: 0,
  attempt: 2,
  agentId: uid(5),
  agentRevision: 1,
  teamId: uid(6),
  teamRevision: 2,
};
const verifier = { ...first, stepIndex: 1, agentId: uid(8), teamId: null, teamRevision: null };
const history = { teamId: uid(4), teamName: 'Team', teamRevision: 3, attempts: [first, second, verifier] };
const developer = {
  kind: 'node',
  name: 'Develop',
  role: 'Developer',
  prompt: 'Build',
  agent: {
    id: uid(5),
    name: 'Replacement',
    assignment: { agentRevision: 1 },
    launchCommand: 'codedeck-crew run --profile trial',
  },
};
const verify = {
  kind: 'node',
  name: 'Verify',
  role: 'Tester',
  prompt: 'Probe',
  repeat: { mode: 'loop_back', toStepIndex: 0 },
  agent: { id: uid(8), name: 'Verifier', assignment: { agentRevision: 2 } },
};
const run = { id: uid(1), updatedAt: at(50), definition: { steps: [developer, verify] } };
const note = {
  stepName: 'Verify',
  attempt: 1,
  createdAt: at(10),
  status: 'written',
  content: 'REPAIR 1 A | server/main.js:7 | private reason\nIMPACT 1 A product',
};
const repair = {
  ...piece,
  pieceId: 'P2',
  createdAt: at(4),
  mergedAt: at(5),
  internal: true,
  originalIds: ['P1'],
  paths: ['test.js'],
  effortMs: 250,
  owner: { ...owner, memberId: 'm2', attempt: 2 },
};
const fix = {
  ...repair,
  pieceId: 'P3',
  internal: false,
  originalIds: [],
  followUp: true,
  round: 2,
  createdAt: at(12),
  mergedAt: at(14),
  paths: piece.paths,
  effortMs: 450,
};
function harness({
  evidence = source,
  notes = [note],
  handoffs = [],
  outcomes = [outcome],
  assignment = history,
  get = () => run,
  offline = false,
  proofs = [],
  durations = new Map(),
} = {}) {
  const execFile = vi.fn((_file, args, _opts, callback) => {
    const query = JSON.parse(args[2]);
    const one = (q) => (typeof evidence === 'function' ? evidence(q) : evidence);
    callback(null, JSON.stringify(Array.isArray(query) ? query.map(one) : one(query)), '');
    return { stdin: { on() {}, end() {} } };
  });
  const service = createCrewSettings({ execFile });
  const api = supertest(
    express().use(
      createCrewSettingsRouter({
        service,
        pipelineRunStore: { get, participation: () => assignment, attemptDurations: () => durations },
        noteStore: {
          premiseProofs: () => proofs,
          list: (runId, { stepIndex, offset, limit }) =>
            [
              ...handoffs.map((attempt) => ({
                ...note,
                stepName: 'Develop',
                stepIndex: 0,
                createdAt: at(2),
                attempt,
                content: 'Built',
              })),
              ...notes.map((n) => ({ ...n, stepIndex: 1 })),
            ]
              .map((n, i) => ({ id: i + 1, runId, pass: 1, ...n }))
              .filter((n) => stepIndex === undefined || n.stepIndex === stepIndex)
              .slice(offset, offset + limit),
        },
        performanceMonitor: {
          read: () => (offline ? null : { asOf: at(55), groups: [{ card, runs: outcomes }] }),
        },
      }),
    ),
  );
  return { execFile, service, read: (q = scope) => api.get(endpoint).query(q) };
}
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());
describe('repair attribution and quality measures', () => {
  it('keeps reporter, original and fixer separate, including missing historical reporter turns', async () => {
    const reporter = { ...owner, memberId: 'reporter' };
    const result = (requester) =>
      harness({ notes: [], evidence: { ...source, pieces: [piece, { ...repair, requester }] } }).read();
    const { body } = await result(reporter).expect(200);
    expect(body.data[0]).toMatchObject({
      requestedBy: { ...first, ...reporter, pieceId: null, crewRunId: piece.crewRunId },
      original: { memberId: 'm1' },
      repair: { memberId: 'm2' },
    });
    const unknown = await result({
      memberId: 'reporter',
      model: null,
      provider: null,
      stepIndex: null,
      attempt: null,
    }).expect(200);
    expect(unknown.body.data[0].requestedBy).toMatchObject({
      memberId: 'reporter',
      agentId: null,
      teamId: null,
    });
    for (const bad of [owner, { ...reporter, provider: 'bad' }, { ...reporter, stepIndex: null }]) {
      await result(bad).expect(500);
    }
    expect(() =>
      validateQualitySource({ ...source, pieces: [{ ...piece, requester: reporter }] }, selection),
    ).toThrow('requester');
  });
  it('reports a malformed verifier record with the run and attempt but no note contents', async () => {
    for (const content of [
      'REPAIR 1 invalid id | private.js | private',
      'REPAIR 1 A | src | private\nIMPACT 1 A bad',
    ]) {
      const result = await harness({ notes: [{ ...note, content }] })
        .read()
        .expect(500);
      expect(result.body.detail).toContain('Invalid verifier evidence');
      expect(result.body.detail).toContain(run.id);
      expect(result.body.detail).toContain('step 2, attempt 1');
      expect(result.text).not.toContain('private');
    }
  });
  it('keeps original agent and team revisions after reassignment, separates reporter and verifier, and counts each piece once', async () => {
    const { read, execFile } = harness({
      evidence: { ...source, pieces: [piece, repair, fix] },
      notes: [
        { ...note, content: note.content + '\nREPAIR 1 B | server/main.js | other reason\nIMPACT 1 B test' },
      ],
    });
    const { body } = await read().expect(200);
    expect(execFile.mock.calls[0][1].slice(1)).toEqual(['quality', expect.any(String)]);
    expect(body.summary).toEqual({
      ...summary,
      metrics: { crewMs: null, repairMs: 700, linkedRepairMs: 700, implementationMs: 0, repeatMs: 0, linkedRepeatMs: 0 },
      verifierRequests: 2,
      traceability: { failedChecks: 2, linkedChecks: 2, followUpPieces: 1, linkedPieces: 0,
        unmeasuredPieces: 0, implementationMs: 0, supportingMs: 0, unallocatedMs: 450 },
      accountability: {
        ...summary.accountability,
        captured: 3,
        applicable: 3,
        linked: 3,
        assignments: 3,
        pinned: 3,
        unresolved: 3,
        confirmed: 1,
        inferred: 2,
      },
      escaped: 1,
      measuredRepairs: 2,
      repairPieces: 2,
      repairMs: 700,
      coverage: { complete: 3, partial: 0, unresolved: 0, findings: 0, linkedFindings: 0, inheritedOriginals: 0 },
    });
    expect(body.data).toHaveLength(3);
    expect(body.data[2]).toMatchObject({
      source: 'internal',
      link: 'explicit',
      original: { ...first, memberId: 'm1', agentName: null, teamName: 'Team' },
      repair: { ...second, memberId: 'm2', agentName: 'Replacement', teamName: null },
      effortMs: 250,
    });
    expect(body.data.find((x) => x.checkId === 'A')).toMatchObject({
      impact: 'product',
      source: 'verifier',
      original: { ...first, pieceId: 'P1' },
      requestedBy: { ...verifier, agentName: 'Verifier' },
      repair: { ...second, pieceId: 'P3' },
      effortMs: 450,
    });
    expect(JSON.stringify(body)).not.toMatch(/server\/main|private reason|launchCommand/);
  });
  it('counts each repair once even with several explicit originals and chained verifier links', async () => {
    const extra = { ...piece, pieceId: 'P4', paths: ['x.js'], owner: { ...owner, memberId: 'm3' } };
    const internal = { ...repair, originalIds: ['P1', 'P4'] };
    const content =
      note.content +
      '\nREPAIR_ORIGIN 1 A ' +
      piece.crewRunId +
      '/P2\nREPAIR_ORIGIN 1 A ' +
      piece.crewRunId +
      '/P4';
    const { body } = await harness({
      notes: [{ ...note, content }],
      evidence: { ...source, pieces: [piece, extra, internal, fix] },
    })
      .read()
      .expect(200);
    expect(body.summary).toMatchObject({
      originals: 2,
      firstPass: 0,
      internalAffected: 2,
      escaped: 2,
      internalRepairs: 1,
      verifierRequests: 1,
      unknownOrigins: 0,
      repairPieces: 2,
      repairMs: 700,
    });
    expect(body.data).toHaveLength(2);
    for (const row of body.data) {
      expect(row).toMatchObject({
        link: 'explicit',
        original: { pieceId: 'P1', memberId: 'm1' },
        additionalOriginals: [{ pieceId: 'P4', memberId: 'm3' }],
      });
    }
  });
  it('does not infer another original from a path when a recorded verifier target belongs to another board', async () => {
    const content = note.content + '\nREPAIR_ORIGIN 1 A ' + uid(19) + '/P1';
    const { body } = await harness({ notes: [{ ...note, content }] })
      .read()
      .expect(200);
    expect(body.data[0]).toMatchObject({ link: 'unknown', original: null, additionalOriginals: [] });
    expect(body.summary).toMatchObject({ firstPass: 1, unknownOrigins: 1, escaped: 0 });
  });
  it('keeps verifier requests when no fix exists, distinguishes maintenance and excludes future origins', async () => {
    const { read } = harness({
      notes: [
        {
          ...note,
          content:
            'REPAIR 1 B | server/main.js | fixture\nIMPACT 1 B evidence\nREPAIR 1 C | later.js | private',
        },
      ],
      evidence: {
        ...source,
        pieces: [
          piece,
          { ...piece, pieceId: 'P4', createdAt: at(12), mergedAt: at(16), paths: ['later.js'] },
        ],
      },
    });
    const { body } = await read().expect(200);
    expect(body.summary).toMatchObject({
      originals: 2,
      firstPass: 1,
      escaped: 0,
      unknownOrigins: 1,
      verifierRequests: 2,
      repairPieces: 0,
    });
    expect(body.data.find((x) => x.checkId === 'C')).toMatchObject({
      impact: null,
      link: 'unknown',
      repair: null,
      original: null,
      effortMs: null,
    });
  });
  it('only infers a non-piece developer from a single documented loop assignment', async () => {
    const { body } = await harness({
      handoffs: [1],
      assignment: { ...history, attempts: [first, verifier] },
      evidence: { ...source, pieces: [], closed: 0, costTurns: 0, costUsd: null },
      get: () => ({
        ...run,
        definition: {
          steps: [
            {
              ...developer,
              agent: {
                id: first.agentId,
                name: 'Dev',
                assignment: { agentRevision: 2 },
                launchCommand: 'agent',
              },
            },
            verify,
          ],
        },
      }),
    })
      .read()
      .expect(200);
    expect(body.data[0]).toMatchObject({
      link: 'step',
      original: { ...first, pieceId: null, agentName: 'Dev' },
    });
    expect(body.summary).toMatchObject({ originals: 0, escaped: 0, costPerVerifiedUsd: null });
  });
  it('infers an unchanged developer and team across attempts without inventing an attempt number', async () => {
    const solo = {
      ...developer,
      agent: { id: first.agentId, name: 'Dev', assignment: { agentRevision: 2 }, launchCommand: 'agent' },
    };
    const check = (next) =>
      harness({
        handoffs: [1, 2],
        assignment: {
          ...history,
          attempts: [
            { ...first, provider: 'cursor', model: '' },
            { ...first, attempt: 2, ...next },
            verifier,
          ],
        },
        evidence: { ...source, pieces: [], closed: 0, costTurns: 0, costUsd: null },
        get: () => ({ ...run, definition: { steps: [solo, verify] } }),
      })
        .read()
        .expect(200);
    expect((await check({})).body.data[0]).toMatchObject({
      link: 'step',
      original: { ...first, attempt: null, agentName: 'Dev', teamName: 'Team', provider: null, model: null },
    });
    for (const change of [
      { agentId: uid(19) },
      { agentRevision: 3 },
      { teamId: uid(22) },
      { teamRevision: 4 },
    ]) {
      expect((await check(change)).body.data[0]).toMatchObject({ link: 'ambiguous', original: null });
    }
    expect(() =>
      validateQualityPage({ ...page, data: [{ ...entry, original: { ...identity, attempt: null } }] }),
    ).toThrow('attempt');
  });
  it('counts historical reporter rework by path, follows explicit repair chains, isolates different boards and reports ambiguity', async () => {
    const p = { ...repair, paths: piece.paths, originalIds: [] };
    const later = {
      ...repair,
      pieceId: 'P3',
      originalIds: ['P2'],
      createdAt: at(7),
      mergedAt: at(8),
      effortMs: null,
    };
    const { body } = await harness({ notes: [], evidence: { ...source, pieces: [piece, p, later] } })
      .read({ crewRunId: piece.crewRunId })
      .expect(200);
    expect(body.summary).toMatchObject({
      originals: 1,
      internalRepairs: 2,
      internalAffected: 1,
      measuredRepairs: 1,
      repairMs: 250,
      firstPass: 0,
      verifierRequests: 0,
      runs: 0,
      costPerVerifiedUsd: null,
    });
    expect(body.data.map((x) => [x.link, x.original.pieceId])).toEqual([
      ['path', 'P1'],
      ['path', 'P1'],
    ]);
    const ambiguous = await harness({
      evidence: { ...source, pieces: [piece, { ...piece, crewRunId: uid(12) }, p] },
    })
      .read()
      .expect(200);
    expect(ambiguous.body.data[0]).toMatchObject({ source: 'verifier', link: 'ambiguous', original: null });
    expect(ambiguous.body.data[1].original.crewRunId).toBe(uid(2));
  });
  it('sums costs over the settled cohort including failures and suppresses incomplete cost ratios', async () => {
    const outcomes = [
      outcome,
      { ...outcome, id: uid(11), quality: 'risk' },
      { ...outcome, id: uid(12), window: 'other' },
    ];
    const cohort = {
      outcomes,
      get: (id) => ({ ...run, id }),
      notes: [],
      evidence: (q) => ({ ...source, pieces: [{ ...piece, workflowRunId: q.workflowRunId }] }),
    };
    const { read, execFile } = harness(cohort);
    const { body } = await read(card).expect(200);
    expect(body.summary).toMatchObject({
      originals: 2,
      firstPass: 2,
      costUsd: 2.5,
      costPerVerifiedUsd: 2.5,
      runs: 2,
      verified: 1,
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    for (const patch of [{ costTurns: 1 }, { unresolved: 1 }, { costTurns: 0, costUsd: null }]) {
      const result = await harness({ evidence: { ...source, ...patch } })
        .read()
        .expect(200);
      expect(result.body.summary.costPerVerifiedUsd).toBeNull();
    }
    expect(
      (
        await harness({ outcomes: [{ ...outcome, quality: 'unknown' }] })
          .read()
          .expect(200)
      ).body.summary.costPerVerifiedUsd,
    ).toBeNull();
  });
  it('paginates tied repair requests deterministically with summary across all pages', async () => {
    const { read } = harness({
      notes: [{ ...note, content: note.content + '\nREPAIR 1 B | other.js | private' }],
    });
    const [a, b, c] = await Promise.all(
      [0, 1, 0].map((page) => read({ ...scope, page, size: 1, sort: 'createdAt,asc' }).expect(200)),
    );
    expect(a.body.data).toEqual(c.body.data);
    expect(a.body.page).toEqual({
      currentPage: 0,
      size: 1,
      totalElements: 2,
      totalPages: 2,
      hasNextPage: true,
    });
    expect(a.body.data[0].id).not.toBe(b.body.data[0].id);
    expect(b.body.summary.verifierRequests).toBe(2);
  });
  it.each([
    '',
    '?workflowRunId=',
    '?workflowRunId=bad',
    '?crewRunId=bad',
    '?workflowId=' + uid(4) + '&revision=0&purpose=bad',
    '?workflowRunId=' + uid(1) + '&crewRunId=' + uid(2),
    '?workflowRunId=' + uid(1) + '&page=-1',
    '?workflowRunId=' + uid(1) + '&page=100001',
    '?workflowRunId=' + uid(1) + '&size=101',
    '?workflowRunId=' + uid(1) + '&size=0',
    '?workflowRunId=' + uid(1) + '&sort=createdAt,desc,x',
    '?workflowRunId=' + uid(1) + '&other=DROP%20TABLE',
    '?workflowRunId=' + uid(1) + '&sort=%3Cscript%3E',
  ])('refuses invalid selection %s', async (tail) => {
    const { read, execFile } = harness();
    const res = await read(new URLSearchParams(tail).toString()).expect(400);
    expect(res.body).toMatchObject({ traceId: res.headers['x-trace-id'], errors: expect.any(Array) });
    expect(res.text).not.toMatch(/script>|DROP TABLE/);
    expect(execFile).not.toHaveBeenCalled();
  });
  it('guards an empty cohort, missing workflow, inconsistent monitor and body', async () => {
    const empty = await harness({ outcomes: [] })
      .read({ ...card, size: 100, page: 100000 })
      .expect(200);
    expect(empty.body.summary).toMatchObject({ runs: 0, originals: 0, costPerVerifiedUsd: null });
    const missing = await harness({ get: () => null })
      .read()
      .expect(404);
    expect(missing.body.traceId).toBe(missing.headers['x-trace-id']);
    await harness({ offline: true }).read().expect(503);
    await harness({ get: () => ({ ...run, updatedAt: at(51) }) })
      .read()
      .expect(503);
    await harness().read().send({ bad: 1 }).expect(400);
    await harness({ evidence: { ...source, pieces: [{ ...piece, workflowRunId: uid(99) }] } })
      .read()
      .expect(500);
  });
});

describe('quality program boundary', () => {
  it.each(
    [
      null,
      {},
      selection.workflowRunId,
      [],
      Array.from({ length: 11 }, (_, i) => ({ ...selection, workflowRunId: uid(i) })),
      [selection, selection],
      [{ workflowRunId: null, crewRunId: uid(2) }],
      { ...selection, extra: true },
      { ...selection, crewRunId: uid(2) },
      { crewRunId: null, workflowRunId: null },
      { ...selection, workflowRunId: 'bad' },
      { crewRunId: 'bad', workflowRunId: null },
    ].map((input) => [input]),
  )('rejects invalid input %j before launch', async (input) => {
    const { service, execFile } = harness();
    await expect(service.quality(input)).rejects.toThrow();
    expect(execFile).not.toHaveBeenCalled();
  });
  it('rejects a truncated batch', async () => {
    const { service, execFile } = harness();
    execFile.mockImplementationOnce((_file, _args, _opts, cb) => {
      cb(null, '[]', '');
      return { stdin: { on() {}, end() {} } };
    });
    await expect(service.quality([selection])).rejects.toThrow(/batch/);
  });
});

describe('quality source turn timing', () => {
  const row = { ...owner, crewRunId: uid(2), workflowRunId: uid(1), effortMs: 110, closed: 2, unresolved: 0 };
  const board = { crewRunId: uid(2), workflowRunId: null };
  const check = (timing, scope = selection) => validateQualitySource({ ...source, timing }, scope);

  it('preserves missing measurements, known durations and unknown historical ownership separately', () => {
    expect(validateQualitySource(source, selection)).not.toHaveProperty('timing');
    expect(check([row]).timing).toEqual([row]);
    const legacy = { ...row, workflowRunId: null, stepIndex: null, attempt: null, provider: null, model: null };
    expect(check([legacy], board).timing).toEqual([legacy]);
    const open = { ...row, memberId: 'reporter', closed: 0, unresolved: 1, effortMs: 0 };
    const current = { ...source, timing: [row, open], unresolved: 1 };
    expect(validateQualitySource(current, selection).timing).toEqual([row, open]);
  });

  it.each([
    [null, /timing/],
    [Array(1), /timing.*row/],
    [[{ ...row, crewRunId: null }], /crewRunId/],
    [[{ ...row, workflowRunId: uid(3) }], /workflowRunId/],
    [[{ ...row, memberId: null }], /memberId/],
    [[{ ...row, stepIndex: null, attempt: null }], /stepIndex/],
    [[{ ...row, attempt: 0 }], /attempt/],
    [[{ ...row, provider: null, model: null }], /provider/],
    [[{ ...row, model: '' }], /model/],
    [[{ ...row, effortMs: -1 }], /effortMs/],
    [[{ ...row, closed: -1 }], /closed/],
    [[{ ...row, unresolved: null }], /unresolved/],
    [[{ ...row, closed: 0, unresolved: 1 }], /effortMs/],
    [[row, { ...row, memberId: 'm2', closed: 0, effortMs: 0 }], /turns/],
    [[{ ...row, closed: 1 }, { ...row, closed: 1 }], /duplicate/],
    [[{ ...row, closed: 1, effortMs: Number.MAX_SAFE_INTEGER }, { ...row, memberId: 'm2', closed: 1 }], /effortMs/],
    [[], /closed/],
    [[{ ...row, unresolved: 1 }], /unresolved/],
  ])('rejects invalid timing %#', (timing, field) => {
    expect(() => check(timing)).toThrow(field);
  });

  it('rejects turns from other boards and inconsistent standalone links', () => {
    expect(() => check([{ ...row, crewRunId: uid(5) }], board)).toThrow(/crewRunId/);
    expect(() => check([{ ...row, workflowRunId: null }], board)).toThrow(/stepIndex/);
    expect(() => check([{ ...row, workflowRunId: 'invalid' }], board)).toThrow(/workflowRunId/);
  });
});

import { verifierIssueId } from '../pipelines/verifier-issue-id.js';

describe('first repair proofs and later reopenings', () => {
  const proof = { ruleId: 'history.correction', testMs: 20, cases: [
    { name: 'original', before: 'fail', after: 'pass', durationMs: 10 },
    { name: 'formatted', before: 'fail', after: 'pass', durationMs: 5 },
    { name: 'valid', before: 'pass', after: 'pass', durationMs: 5 },
  ] };
  const job = { ...repair, proof, owner: { ...repair.owner, attempt: 1 } };
  const receipt = {
    ...proof, createdAt: at(16), stepIndex: 0, attempt: 2, verifierIndex: 1,
    verifierAttempt: 1, checkIds: ['A'], testMs: 25,
  };
  const implementation = {
    ...fix, issueIds: [verifierIssueId(uid(1), 1, 1, 'A')], activity: 'implementation',
    crewRunId: uid(12), owner: { ...fix.owner, memberId: 'm3' },
  };
  it('validates every internal proof field and excludes original or unmerged work', () => {
    const ingest = (p) => validateQualitySource({ ...source, pieces: [p] }, selection).pieces[0];
    expect(ingest(job).proof).toEqual(proof);
    for (const bad of [null, [], {}, { ...proof, ruleId: 'x\n' }, { ...proof, ruleId: 'x'.repeat(65) },
      { ...proof, ruleId: null }, { ...proof, testMs: null }, { ...proof, testMs: -1 }, { ...proof, testMs: 0.5 }])
      expect(() => ingest({ ...job, proof: bad })).toThrow('proof');
    const invalid = cases => expect(() => ingest({ ...job, proof: { ...proof, cases } })).toThrow('proof');
    for (const bad of [undefined, null, {}, [], proof.cases.slice(1), [...proof.cases, proof.cases[1]]]) invalid(bad);
    for (const patch of [{ name: null }, { name: '' }, { name: 'a'.repeat(121) }, { name: 'control\n' },
      { name: 'valid' }, { before: null }, { before: 'pass' }, { after: 'fail' }, { durationMs: -1 },
      { durationMs: 3.5 }, { durationMs: 11 }, { more: 0 }])
      invalid([{ ...proof.cases[0], ...patch }, ...proof.cases.slice(1)]);
    invalid(proof.cases.map(c => ({ ...c, before: 'fail' })));
    expect(() => ingest({ ...job, proof: { ...proof, surprise: true } })).toThrow('proof');
    expect(() => ingest({ ...piece, proof })).toThrow('proof');
    expect(() => ingest({ ...job, mergedAt: null })).toThrow('proof');
  });

  it('checks every projected field and rejects incompatible denominators', () => {
    const bad = patch => validateQualityPage({ ...page, summary: { ...summary, prevention: patch } });
    for (const key in summary.prevention) {
      for (const value of [undefined, null, -1, 0.5]) {
        expect(() => bad({ ...summary.prevention, [key]: value })).toThrow('prevention');
      }
    }
    for (const patch of [{ reopened: 1 }, { firstRepairs: 1 }, { failed: 1 }, { stopped: 1 }, { testMs: 100 }])
      expect(() => bad({ ...summary.prevention, ...patch })).toThrow('prevention');
    const grouped = { id: 'agent:x', source: 'agent', label: 'X', createdAt: null, originals: 1,
      firstPass: 0, metrics: summary.metrics, prevention };
    for (const field in prevention)
      expect(() => validateQualityPage({ ...page, source: 'agent', data: [{ ...grouped,
        prevention: { ...prevention, [field]: null } }] })).toThrow('prevention');
  });

  it('pins a reopened rule to the first repairer and charges the later board for the work', async () => {
    const options = { proofs: [receipt], evidence: { ...source, pieces: [piece, job, implementation] } };
    for (const source of ['agent', 'team', 'member', 'crew']) {
      const { body } = await harness(options).read({ ...scope, source }).expect(200);
      expect(body.summary.prevention).toEqual({ firstRepairs: 1, reopened: 1, executions: 2, repeatMs: 450,
        testMs: 45, failed: 0, stopped: 0, untimed: 0, assessedPauses: 0, unnecessaryPauses: 0 });
      expect(body.data.find(r => r.prevention.firstRepairs).prevention).toMatchObject({ reopened: 1, testMs: 20 });
      expect(body.data.find(r => r.prevention.repeatMs).prevention).toMatchObject({ repeatMs: 450, testMs: 25 });
      expect(JSON.stringify(body)).not.toContain(proof.ruleId);
    }
    const selected = await harness({ ...options, evidence: query => query.crewRunId
      ? { ...source, pieces: [piece, job] } : options.evidence }).read({ crewRunId: job.crewRunId }).expect(200);
    expect(selected.body.summary.prevention).toMatchObject({ firstRepairs: 1, reopened: 1, executions: 1, repeatMs: 0 });
    const other = await harness({ ...options, proofs: [{ ...receipt, ruleId: 'history.size' }] }).read().expect(200);
    expect(other.body.summary.prevention).toMatchObject({ firstRepairs: 2, reopened: 0, repeatMs: 0 });
  });

  it('counts a fix once when both lineage and same-rule evidence establish repetition', async () => {
    // Explicit internal sources trace back to the submitted predecessor.
    const former = { ...piece, followUp: true };
    const origin = 'REPAIR_ORIGIN 1 A ' + former.crewRunId + '/' + former.pieceId;
    const { body } = await harness({
      proofs: [receipt], evidence: { ...source, pieces: [former, job, implementation] },
      notes: [{ ...note, content: note.content + '\n' + origin }],
    }).read().expect(200);
    expect(body.summary.metrics.repeatMs).toBe(450);
    expect(body.summary.prevention.repeatMs).toBe(450);
  });

  it('counts two reopened rules from a dedicated solo repair attempt without charging the clock twice', async () => {
    const requests = [1, 2].map(attempt => ({ ...note, attempt, createdAt: at(10 * attempt),
      content: note.content.replaceAll(' 1 ', ' ' + attempt + ' ') +
        '\nREPAIR ' + attempt + ' B | other.js:3 | unrelated defect\nIMPACT ' + attempt + ' B product' }));
    const proofs = requests.flatMap(({ attempt }) => ['A', 'B'].map(check => ({
      ...receipt, verifierAttempt: attempt, attempt, checkIds: [check], ruleId: 'rule.' + check,
      createdAt: attempt === 1 ? '2026-01-01T02:12:00.000+02:00' : at(23),
    })));
    const { body } = await harness({
      assignment: { ...history, attempts: [first, second, verifier].map(a => ({ ...a, provider: 'codex' })) },
      evidence: { ...source, pieces: [] }, notes: requests, proofs, durations: new Map([['0:2', 90000]]),
    }).read().expect(200);
    expect(body.summary.prevention).toMatchObject({ firstRepairs: 2, reopened: 2, repeatMs: 90000, untimed: 0 });
  });

  it('never reopens on overlapping work or joins identical IDs between workflows', async () => {
    const other = { ...job, pieceId: 'P4', createdAt: at(3), mergedAt: at(6) };
    const statuses = new Map([[uid(1), 'error'], [uid(2), 'stopped']]);
    const result = await harness({
      get: id => ({ ...run, id, status: statuses.get(id) }), notes: [],
      outcomes: [...statuses].map(([id, status]) => ({ ...outcome, id, status, quality: 'unknown' })),
      evidence: ({ workflowRunId }) => ({ ...source, pieces: [piece, other, job].map(p =>
        ({ ...p, workflowRunId, crewRunId: workflowRunId })) }),
    }).read(card).expect(200);
    expect(result.body.summary.prevention).toMatchObject({
      firstRepairs: 2, reopened: 0, executions: 4, testMs: 80, failed: 1, stopped: 1,
    });
  });

  it('keeps standalone repairs scoped to the correct board and counts a reopened rule once', async () => {
    const again = { ...job, pieceId: 'P4', createdAt: at(7), mergedAt: at(8) };
    const third = { ...job, pieceId: 'P5', createdAt: at(9), mergedAt: at(10) };
    const evidence = { ...source, pieces: [piece, third, job, again].map(p => ({
      ...p, workflowRunId: null, owner: { ...owner, stepIndex: null, attempt: null },
      initialOwner: { ...owner, stepIndex: null, attempt: null },
    })) };
    const { body } = await harness({ evidence, notes: [] }).read({ crewRunId: job.crewRunId }).expect(200);
    expect(body.summary.prevention).toMatchObject({ firstRepairs: 1, reopened: 1, executions: 3, repeatMs: 500 });
  });

  it('uses actual solo time only for dedicated repeat attempts and never substitutes test time', async () => {
    const firstProof = { ...receipt, attempt: 1, createdAt: at(12) };
    const later = { ...receipt, verifierAttempt: 2, createdAt: at(25) };
    const secondNote = { ...note, attempt: 2, createdAt: at(20), content: note.content.replaceAll(' 1 ', ' 2 ') };
    const read = (durations, more = []) => harness({
      get: () => ({ ...run, definition: { steps: [{ ...developer, agent: {
        ...developer.agent, launchCommand: 'codex' } }, verify] } }),
      assignment: { ...history, attempts: [first, second, verifier].map(a => ({ ...a, provider: 'codex' })) },
      evidence: { ...source, pieces: [] }, notes: [note, secondNote], durations,
      proofs: [later, firstProof, ...more],
    }).read({ ...scope, source: 'agent' }).expect(200);
    const durations = new Map([['0:2', 90000]]);
    const report = (await read(durations)).body;
    expect(report.summary.prevention).toMatchObject({ firstRepairs: 1, reopened: 1, repeatMs: 90000, untimed: 0, testMs: 50 });
    expect(report.data.find(r => r.prevention.repeatMs).label).toBe('Replacement r1');
    expect((await read(new Map())).body.summary.prevention).toMatchObject({ repeatMs: 0, untimed: 1 });
    expect((await read(durations, [{ ...later, ruleId: 'new.rule' }])).body.summary.prevention)
      .toMatchObject({ repeatMs: 0, untimed: 1 });
  });
});

it('guards pause counts and optional assessments when reading quality pages', () => {
  const patched = p => validateQualityPage({ ...page, summary: { ...summary,
    prevention: { ...summary.prevention, ...p } } });
  for (const bad of [{ assessedPauses: 1 }, { unnecessaryPauses: 1 }, { unnecessaryPauses: null }, { assessedPauses: -1 }])
    expect(() => patched(bad)).toThrow('prevention');
  for (const patch of [
    { designPause: 'useful', reviewed: true, version: 1 },
    { source: 'verifier', checkId: 'A', designPause: 'useful' },
    { source: 'verifier', checkId: 'A', designPause: 'bad', reviewed: true, version: 1 },
  ]) expect(() => validateQualityPage({ ...page, data: [{ ...entry, ...patch }] })).toThrow('designPause');
});
