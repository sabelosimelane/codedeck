import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';
import { validateQualitySource, validateQualityPage, qualityDimensions } from '../../shared/crew-quality.mjs';
import { verifierIssueId } from '../pipelines/verifier-issue-id.js';
import * as verification from '../pipelines/verification-requests.js';

const uuid = n => '11df89a1-ab09-4028-bcca-' + String(n).padStart(12, '0');
const workflowRunId = uuid(1), board = uuid(2), later = uuid(3);
const time = n => new Date(Date.UTC(2026, 11, 26, 16, n)).toISOString();
const directory = mkdtempSync(path.join(tmpdir(), 'effort-review-'));
const file = path.join(directory, workflowRunId + '.json');
const endpoint = '/api/crew-performance/quality';
const cohort = { workflowId: uuid(5), revision: 1, purpose: 'work' };
const issue = (attempt, check) => verifierIssueId(workflowRunId, 1, attempt, check);
const checks = [
  ['advice.current', 'scheduler.js'], ['binding.folder', 'binder.js'],
  ['packet.recent', 'packet.js'], ['packet.correction', 'packet.js'], ['review-1-1-5', 'toast.js'],
  ['advice.capture', 'scheduler.js'], ['packet.replacement', 'packet.js'], ['later.check', 'later.js'],
];
const requests = checks.map(([checkId, location], i) => {
  const attempt = i < 5 ? 1 : i < 7 ? 2 : 3;
  return { checkId, location, attempt, stepIndex: 1, createdAt: time(attempt * 10), line: 1,
    impact: 'product', originals: [board + '/P1'],
    attribution: { classification: 'implementation', checkId, reason: 'reproduced' } };
});
const ids = requests.map(r => issue(r.attempt, r.checkId));
const owner = { memberId: 'm1', stepIndex: 0, attempt: 3, provider: 'claude', model: 'opus' };
const original = {
  workflowRunId, crewRunId: board, round: 6, pieceId: 'P1', commit: 'a'.repeat(40),
  owner, initialOwner: owner, effortMs: 400, units: ['T1'], changes: [], paths: ['packet.js'],
  requester: null, attribution: null, originalIds: [], internal: false, followUp: false,
  createdAt: time(2), mergedAt: time(4),
};
// Actual historical piece numbers, shared issues and measured turn durations. No private run IDs.
const work = [
  [58, 185709, 'implementation', [2, 3]], [59, 81773, 'implementation', [1]],
  [60, 242951, 'implementation', [0]], [61, 174997, 'implementation', [4]],
  [62, 299253, 'test', [4]], [63, 735020, 'test', [0, 1, 2, 3]],
  [65, 51904, 'implementation', [3]], [67, 166024, 'implementation', [5]],
  [68, 125604, 'implementation', [6]], [69, 407456, 'test', [5]],
  [70, 126310, 'test', [6]], [71, 136050, 'documentation', [5, 6]],
];
const historical = work.map(([n, effortMs, activity, targets]) => {
  const attempt = n < 67 ? 1 : 2;
  return { ...original, round: 6 + attempt, pieceId: 'P' + n, commit: String(n).repeat(20),
    followUp: true, effortMs, paths: [activity === 'implementation' ? checks[targets[0]][1] : 'other.js'],
    createdAt: time(10 * attempt + 1), mergedAt: time(10 * attempt + 2),
    owner: { ...owner, attempt: 3 + attempt } };
});
const native = Array.from({ length: 21 }, (_, i) => ({
  ...original, crewRunId: later, pieceId: 'P' + (i + 1), round: 1, followUp: true,
  createdAt: time(31), mergedAt: time(32), paths: ['later.js'], effortMs: 100,
  owner: { ...owner, attempt: 6 }, issueIds: [ids[7]], activity: 'implementation',
}));
const review = () => ({
  version: 1, workflowRunId,
  links: historical.map(({ crewRunId, pieceId, commit, round }, i) => ({
    crewRunId, pieceId, commit, round, activity: work[i][2],
    issueIds: work[i][3].map(index => ids[index]), reason: 'Private evidence for ' + pieceId,
  })),
});

function harness({ pieces = [original, ...historical, ...native], obligations = [], configured = true } = {}) {
  vi.spyOn(verification, 'verificationRequests').mockReturnValue(requests);
  const read = scope => validateQualitySource({
    pieces: pieces.filter(p => !scope.crewRunId || p.crewRunId === scope.crewRunId),
    closed: 1, unresolved: 0, costUsd: null, costTurns: 0,
  }, scope);
  const service = { read() {}, save() {}, models() {}, effort() {}, performance() {},
    quality: async scope => Array.isArray(scope) ? scope.map(read) : read(scope) };
  const api = supertest(express().use(createCrewSettingsRouter({
    service, effortReviewDirectory: configured === 'relative' ? '.' : configured ? directory : undefined,
    pipelineRunStore: {
      get: () => ({ id: workflowRunId, definition: { steps: [] }, updatedAt: time(40), status: 'complete' }),
      participation: () => ({ teamId: uuid(7), teamName: 'Team', teamRevision: 1,
        attempts: [3, 4, 5, 6].map(attempt => ({ attempt, stepIndex: 0, source: 'override',
          agentId: uuid(10 + attempt), agentRevision: 1, teamId: null, teamRevision: null })) }),
    },
    noteStore: { verificationObligations: () => obligations },
    performanceMonitor: { read: () => ({ asOf: time(41), groups: [{ card: cohort, runs: [
      { id: workflowRunId, window: 'current', status: 'complete', quality: 'verified', updatedAt: time(40) },
    ] }] }) },
  })));
  return (query = { workflowRunId }) => api.get(endpoint).query({ size: 100, ...query });
}
afterEach(() => vi.restoreAllMocks());
const save = data => writeFileSync(file, JSON.stringify(data));

it('links all twelve historical pieces exactly once alongside 21 native links across workflow, board and cohort', async () => {
  const before = (await harness({ configured: false })().expect(200)).body.summary;
  expect(before.traceability).toMatchObject({ linkedPieces: 21, followUpPieces: 33, unallocatedMs: 2733051 });
  expect(before.repairMs).toBe(791349 + 2100);
  save(review());
  const get = harness();
  for (const scope of [{ workflowRunId }, cohort, { crewRunId: board }, { workflowRunId, source: 'verifier', size: 1 }]) {
    const { body, text } = await get(scope).expect(200);
    const count = scope.crewRunId ? 12 : 33, extra = scope.crewRunId ? 0 : 2100;
    expect(body.summary.traceability).toMatchObject({
      linkedPieces: count, followUpPieces: count, unallocatedMs: 0,
      implementationMs: 1028962 + extra, supportingMs: 1704089,
    });
    expect(body.summary).toMatchObject({ repairPieces: count, repairMs: 2733051 + extra,
      firstPass: before.firstPass, accountability: { duplicateMs: 0 } });
    expect(text).not.toContain('Private evidence');
    if (!scope.size) {
      const packet = body.data.find(r => r.checkId === 'packet.correction');
      expect(packet.followUps.map(f => f.piece.pieceId)).toEqual(['P58', 'P63', 'P65']);
      expect(packet.original.agentId).toBe(uuid(13));
      expect(packet.followUps[0].piece.agentId).toBe(uuid(14));
    }
  }
  expect((await get().expect(200)).body.summary.repairMs - before.repairMs).toBe(1941702);
  expect(historical[0]).not.toHaveProperty('issueIds');
});

it('rejects damaged, stale, ambiguous or foreign effort links before paging instead of publishing a partial result', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const get = harness();
  const bad = async () => {
    const result = await get({ workflowRunId, size: 1, source: 'work' }).expect(500);
    expect(result.body.traceId).toBeTruthy();
    expect(result.text).not.toContain('Private evidence');
  };
  for (const change of [{ version: 2 }, { workflowRunId: uuid(9) }, { links: [] }, { links: null }, { extra: true }]) {
    save({ ...review(), ...change });
    await bad();
  }
  for (const change of [
    { crewRunId: uuid(8) }, { pieceId: 'P1' }, { round: 8 }, { commit: 'e'.repeat(40) }, { activity: 'other' },
    { issueIds: [] }, { issueIds: null }, { issueIds: [ids[5]] }, { issueIds: [ids[3], ids[3]] },
    { issueIds: ['f'.repeat(64)] }, { issueIds: [ids[2], ids[5]] }, { reason: ' ' }, { reason: null },
    { reason: 'x'.repeat(1001) }, { effortMs: 0 },
  ]) {
    const value = review();
    Object.assign(value.links[0], change);
    save(value);
    await bad();
  }
  const duplicate = review();
  duplicate.links.push(duplicate.links[0]);
  save(duplicate);
  await bad();
  const stale = review();
  stale.links.at(-1).issueIds = [ids[2]];
  save(stale);
  await bad();
  writeFileSync(file, '{');
  await bad();
});

it('never replaces a native link or assigns internal, unmerged or unmeasured work as a historical follow-up', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  save(review());
  for (const fields of [
    { issueIds: [ids[2]], activity: 'implementation' }, { internal: true }, { mergedAt: null },
    { effortMs: null }, { followUp: false }, { createdAt: null },
  ]) {
    const pieces = [original, { ...historical[0], ...fields }, ...historical.slice(1), ...native];
    await harness({ pieces })().expect(500);
  }
});

it('requires a complete reviewed round and all its canonical issues, even when querying a different board', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const get = harness(), value = review();
  value.links.pop();
  save(value);
  await get({ crewRunId: later }).expect(500);
  const omitted = review();
  omitted.links[0].issueIds = [ids[3]];
  omitted.links[5].issueIds = [ids[0], ids[1], ids[3]];
  save(omitted);
  await get().expect(500);
});

it('refuses a file claiming work created before dispatch and a review outside a configured absolute directory', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  save(review());
  const obligations = requests.map(r => ({ ...r, canonicalCheckId: r.checkId, dispatchedAt: time(14) }));
  await harness({ obligations })().expect(500);
  await harness({ configured: 'relative' })().expect(500);
});

it('rejects oversized review files and unknown fields without accepting time or source overrides', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const get = harness();
  writeFileSync(file, JSON.stringify(review()) + ' '.repeat(4194304));
  await get().expect(500);
  for (const field of ['pieceId', 'crewRunId', 'reason', 'commit', 'activity', 'round', 'issueIds']) {
    const data = review();
    delete data.links[0][field];
    save(data);
    await get().expect(500);
  }
});

it('never substitutes an unrelated same-file turn on the original board for a reviewed fix elsewhere', async () => {
  const fixingBoard = uuid(20);
  const moved = historical.map(piece => ({ ...piece, crewRunId: fixingBoard }));
  const value = review();
  for (const link of value.links) link.crewRunId = fixingBoard;
  save(value);
  const other = { ...historical[1], pieceId: 'P99', effortMs: 999 };
  const get = harness({ pieces: [original, other, ...moved, ...native] });
  const { body } = await get({ crewRunId: board }).expect(200);
  expect(body.data.find(r => r.checkId === 'binding.folder').repair).toBeNull();
  expect(body.summary).toMatchObject({ repairMs: 0, traceability: { unallocatedMs: 999 } });
  const fixed = await get({ crewRunId: fixingBoard }).expect(200);
  expect(fixed.body.summary.repairMs).toBe(2733051);
});

it('pages reconciled quality by author and performer in every quality scope', async () => {
  save(review());
  const get = harness();
  expect(qualityDimensions).toEqual(['crew', 'team', 'agent', 'member', 'model']);
  for (const scope of [{ workflowRunId }, cohort, { crewRunId: board }]) {
    for (const source of qualityDimensions) {
      const { body } = await get({ ...scope, source }).expect(200);
      const extra = scope.crewRunId ? 0 : 2100;
      expect(body.summary.metrics).toEqual({
        crewMs: null, implementationMs: 1028962 + extra, repeatMs: 0, repairMs: 2733051 + extra,
        linkedRepeatMs: 0, linkedRepairMs: 2733051 + extra,
      });
      for (const field of ['repairMs', 'implementationMs', 'linkedRepairMs'])
        expect(body.data.reduce((sum, r) => sum + r.metrics[field], 0)).toBe(body.summary.metrics[field]);
      if (source === 'team') expect(body.data.map(r => r.label)).toEqual(['Individual override']);
      if (source === 'agent') {
        expect(body.data.find(r => r.originals)).toMatchObject({
          firstPass: 0, metrics: { repairMs: 0, linkedRepairMs: 2733051 + extra },
        });
        const page = (await get({ ...scope, source, page: 1, size: 1 }).expect(200)).body;
        expect(page.data).toEqual([body.data[1]]);
        expect(page.summary).toEqual(body.summary);
      }
    }
  }
});

it('rejects corrupt dimension identities, counts, durations and inconsistent summary totals', async () => {
  save(review());
  const { body } = await harness()({ workflowRunId, source: 'team' }).expect(200);
  const bad = change => {
    const copy = structuredClone(body);
    change(copy.data[0], copy.summary);
    expect(() => validateQualityPage(copy)).toThrow();
  };
  for (const field of ['source', 'id', 'createdAt', 'label', 'originals', 'firstPass', 'metrics'])
    bad(r => { delete r[field]; });
  for (const field of Object.keys(body.summary.metrics)) {
    bad(r => { r.metrics[field] = -1; });
    bad((_, s) => { delete s.metrics[field]; });
  }
  bad(r => { r.firstPass = r.originals + 1; });
  bad(r => { r.metrics.crewMs = r.metrics.repairMs - 1; });
  bad((_, s) => { s.metrics.crewMs = s.metrics.repairMs - 1; });
  bad(r => { r.metrics.repeatMs = r.metrics.implementationMs + 1; });
  bad(r => { r.metrics.implementationMs = r.metrics.repairMs + 1; });
  bad(r => { r.metrics.linkedRepeatMs = r.metrics.linkedRepairMs + 1; });
  bad((_, s) => { delete s.metrics; });
  bad((_, s) => { s.metrics.repairMs++; });
  bad((_, s) => { s.metrics.linkedRepairMs++; });
});
