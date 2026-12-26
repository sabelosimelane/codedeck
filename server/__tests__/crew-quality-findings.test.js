import { expect, it } from 'vitest';
import { qualityReport } from '../pipelines/crew-quality.js';
import { validateQualitySource, validateQualityPage } from '../../shared/crew-quality.mjs';

const workflowRunId = '11111111-1111-4111-8111-111111111111';
const board = '22222222-2222-4222-8222-222222222222';
const old = '33333333-3333-4333-8333-333333333333';
const selection = { workflowRunId, crewRunId: null };
const at = (n) => new Date(n * 1000).toISOString();
const piece = (n, crewRunId = board) => ({
  crewRunId,
  workflowRunId,
  round: Math.ceil(n / 10),
  pieceId: 'P' + n,
  paths: ['file.js'],
  createdAt: at(n),
  mergedAt: at(n + 1),
  internal: false,
  followUp: false,
  originalIds: [],
  owner: {
    memberId: crewRunId === old ? 'm2' : 'm6',
    provider: 'codex',
    model: 'example',
    stepIndex: 0,
    attempt: crewRunId === old ? 1 : 3,
  },
  requester: null,
  units: [],
  commit: null,
  changes: [],
  initialOwner: null,
  attribution: null,
  effortMs: null,
});
const finding = (category, ids, line = 1) => ({
  category,
  originalIds: ids,
  line,
  path: 'file.js',
  revision: 'a'.repeat(40),
  checkId: 'B3',
});
const repair = (n, findings, effortMs) => ({
  ...piece(n),
  internal: true,
  effortMs,
  findingEvidence: { method: 'reviewed', findings },
});
const raw = (pieces) => ({ pieces, costTurns: 1, costUsd: 1, closed: 1, unresolved: 0 });
function report(pieces, filter = null) {
  const source = validateQualitySource(raw(pieces), selection);
  return qualityReport([{ workflowRunId, source, requests: [], verified: true }], new Map(), filter);
}
const page = ({ summary, rows }) => ({
  summary,
  data: rows,
  source: null,
  asOf: at(99),
  page: { currentPage: 0, size: 10, totalElements: rows.length, totalPages: 1, hasNextPage: false },
});
const p10 = repair(10, [finding('unclassified', [old + '/P5'])], 166069);
const inherited = { ...piece(5, old), inherited: true };
const p39 = repair(
  39,
  [
    ...[12, 17, 18, 18, 18, 18, 22, 22, 22, 22, 22, 22, 33].map((n, i) =>
      finding([12, 33].includes(n) ? 'test' : 'policy', [board + '/P' + n], i + 1),
    ),
    finding('documentation', [], null),
  ],
  140048,
);
it('P10 uses the inherited P5 once across a restart even with a new P5 and a timed-out submitter', () => {
  const pieces = [inherited, piece(5), p10];
  const result = report(pieces);
  expect(report(pieces)).toEqual(result);
  expect(result.summary).toMatchObject({
    originals: 2,
    firstPass: 1,
    repairMs: 166069,
    costPerVerifiedUsd: null,
    coverage: {
      complete: 1,
      partial: 0,
      unresolved: 0,
      inheritedOriginals: 1,
      findings: 1,
      linkedFindings: 1,
    },
  });
  expect(result.rows[0].original).toMatchObject({
    pieceId: 'P5',
    crewRunId: old,
    memberId: 'm2',
    attempt: 1,
  });
  expect(report(pieces, 'work').rows.map((row) => row.internal)).toEqual([1, 0]);
  expect(validateQualityPage(page(result)).data[0].attribution.method).toBe('reviewed');
});
it('P39 charges one interval for thirteen diagnostics on five originals across rounds and keeps the documentation open', () => {
  const pieces = [...[12, 14, 17, 18, 22, 26, 33].map((n) => piece(n)), p39];
  const result = report(pieces);
  expect(result.summary).toMatchObject({
    originals: 7,
    firstPass: 2,
    internalAffected: 5,
    escaped: 0,
    internalRepairs: 1,
    repairPieces: 1,
    measuredRepairs: 1,
    repairMs: 140048,
    unknownOrigins: 0,
    coverage: { complete: 0, partial: 1, unresolved: 0, findings: 14, linkedFindings: 13 },
  });
  expect(report(pieces, 'work').rows.map((row) => row.internal)).toEqual([1, 0, 1, 1, 1, 0, 1]);
  const row = validateQualityPage(page(result)).data[0];
  expect(row.additionalOriginals).toHaveLength(4);
  expect(row.attribution.coverage).toBe('partial');
  expect(row.attribution.findings.filter((f) => f.category === 'policy')).toHaveLength(11);
  expect(JSON.stringify(row)).not.toContain('file.js');
});
it('never assigns an omission by path, including a future or foreign reference', () => {
  for (const ids of [[], [old + '/P5'], [board + '/P12']]) {
    const row = report([piece(5), piece(12), repair(10, [finding('scope', ids)], 1)]);
    expect(row.summary).toMatchObject({
      firstPass: 2,
      unknownOrigins: 1,
      coverage: { unresolved: 1, linkedFindings: 0 },
    });
    expect(row.rows[0].original).toBeNull();
  }
});
it('validates every private finding field and public coverage invariant', () => {
  const bad = (value) => expect(() => validateQualitySource(raw([value]), selection)).toThrow();
  bad({ ...inherited, inherited: 'yes' });
  bad({ ...p10, findingEvidence: null });
  for (const [key, value] of Object.entries({ method: 'guess', findings: [] }))
    bad({ ...p10, findingEvidence: { ...p10.findingEvidence, [key]: value } });
  for (const [key, value] of Object.entries({
    category: 'bug',
    checkId: '',
    revision: 'xxx',
    path: '../private',
    line: 0,
    originalIds: ['P5'],
  })) {
    bad(repair(10, [{ ...finding('test', []), [key]: value }], 1));
  }
  const result = page(report([inherited, p10]));
  for (const key of [
    'complete',
    'partial',
    'unresolved',
    'findings',
    'linkedFindings',
    'inheritedOriginals',
  ]) {
    const invalid = structuredClone(result);
    invalid.summary.coverage[key] = -1;
    expect(() => validateQualityPage(invalid)).toThrow();
  }
  for (const change of [
    { method: 'guess' },
    { coverage: 'partial' },
    { findings: [] },
    { findings: [{ category: 'bug', originalIds: [] }] },
    { findings: [{ category: 'test', originalIds: [board + '/P9'] }] },
  ]) {
    const invalid = structuredClone(result);
    Object.assign(invalid.data[0].attribution, change);
    expect(() => validateQualityPage(invalid)).toThrow();
  }
});

it('keeps partially linked findings pending even when the cause and all known contributors are pinned', () => {
  const cause = { classification: 'integration', reason: 'private evidence', checkId: null };
  const work = piece(12);
  const make = (findings) => ({ ...repair(39, findings, 100), attribution: cause });
  const contexts = new Map([
    [
      workflowRunId,
      {
        history: {
          attempts: [
            { stepIndex: 0, attempt: 3, agentId: old, agentRevision: 1, teamId: board, teamRevision: 1 },
          ],
        },
      },
    ],
  ]);
  const assess = (job) =>
    qualityReport(
      [
        {
          source: validateQualitySource(raw([work, job]), selection),
          workflowRunId,
          requests: [],
          verified: true,
        },
      ],
      contexts,
      null,
    );
  const find = finding('test', [board + '/P12']);
  const partial = assess(make([find, finding('documentation', [], null)]));
  expect(partial.summary.accountability).toMatchObject({
    captured: 1,
    classified: 1,
    linked: 1,
    pinned: 1,
    unresolved: 1,
    complete: false,
  });
  expect(partial.rows[0].needsReview).toBe(true);
  const complete = assess(make([find]));
  expect(complete.summary.accountability).toMatchObject({ pinned: 1, unresolved: 0, complete: true });
  expect(validateQualityPage(page(complete)).data[0].attribution.coverage).toBe('complete');
});
