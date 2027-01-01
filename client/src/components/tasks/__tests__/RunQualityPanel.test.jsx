import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import RunQualityPanel from '../RunQualityPanel.jsx';
import * as pipelinesApi from '../../../utils/pipelinesApi';

const toast = vi.fn();
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  toast.mockReset();
});

describe('RunQualityPanel owner deferrals', () => {
  const quality = deferred => ({
    runId: 'run-9', coverage: null, lineage: null, blockers: {}, omissions: [], requirements: [], review: { steps: [] },
    deferrableChecks: [{ id: 'owner.release', kind: 'check', outcome: 'skip', note: 'Owner check', deferred }],
  });
  it('offers the checks the owner can defer and reads the run again once one is recorded', async () => {
    const qualityMock = vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValueOnce(quality(false)).mockResolvedValue(quality(true));
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({ data: [], page: { number: 0, size: 10, totalElements: 0, totalPages: 0 } });
    const defer = vi.spyOn(pipelinesApi, 'deferRunCheck').mockResolvedValue({ id: 'e1' });
    render(<RunQualityPanel runId="run-9" updatedAt="t1" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select owner.release' }));
    fireEvent.change(screen.getByLabelText('Why the selected checks are deferred'), { target: { value: 'After the commit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Defer 1 selected' }));
    await screen.findByText('Deferred by you');
    expect(defer).toHaveBeenCalledWith('run-9', { checkId: 'owner.release', reason: 'After the commit' });
    expect(qualityMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('checkbox', { name: 'Select owner.release' })).toBeNull();
  });
  it('shows no deferral list when the run has nothing to defer', async () => {
    vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValue({ ...quality(false), deferrableChecks: [] });
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({ data: [], page: { number: 0, size: 10, totalElements: 0, totalPages: 0 } });
    render(<RunQualityPanel runId="run-9" updatedAt="t1" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/ }));
    await screen.findByText(/Coverage/);
    expect(screen.queryByText('Checks you can defer')).toBeNull();
  });
});

describe('RunQualityPanel', () => {
  it('shows coverage, omissions, stale proof, corrupt record alert, filtering and pagination', async () => {
    const qualityMock = vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValue({
      runId: 'run-2',
      coverage: {
        status: 'complete',
        reason: null,
        originalCount: 2,
        currentCount: 1,
        metCount: 0,
        staleCount: 1,
        failedCount: 0,
        omittedCount: 1,
        deferredCount: 0,
      },
      lineage: {
        predecessorRunIds: ['run-1'],
        inheritedUncommitted: true,
        baseChanged: true,
      },
      blockers: {
        pendingDependencies: 1,
        corruptRecords: 1,
      },
      omissions: [{ id: 'AC-2', excerpt: 'Unauthorized returns 403' }],
      requirements: [
        { id: 'AC-1', excerpt: 'Export returns CSV', status: 'stale', staleReasons: ['source_changed', 'base_rebased'] },
      ],
    });

    const recordsMock = vi.spyOn(pipelinesApi, 'listRunQualityRecords')
      .mockResolvedValueOnce({
        data: [{ id: 'e1', seq: 1, kind: 'check', actor: 'agent:Tester', body: { checkId: 'AC-1', outcome: 'pass' } }],
        page: { currentPage: 0, size: 10, totalElements: 2, totalPages: 2, hasNextPage: true },
        corruptRecords: [],
      })
      .mockResolvedValueOnce({
        data: [{ id: 'e2', seq: 2, kind: 'plan_capture', actor: 'server', body: { status: 'captured' } }],
        page: { currentPage: 1, size: 10, totalElements: 2, totalPages: 2, hasNextPage: false },
        corruptRecords: [],
      });

    render(<RunQualityPanel runId="run-2" updatedAt="2026-12-16T09:30:00.000Z" />);
    expect(qualityMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/i }));

    await screen.findByText(/Coverage: complete/i);
    expect(screen.getByText(/Carries lineage from 1 prior run/i)).toBeTruthy();
    expect(screen.getByText(/Inherited uncommitted changes/i)).toBeTruthy();
    expect(screen.getByText(/Base rebased/i)).toBeTruthy();
    expect(screen.getByText(/1 malformed stored evidence record/i)).toBeTruthy();
    expect(screen.getByText(/1 critical dependency decision/i)).toBeTruthy();
    expect(screen.getByText(/AC-2 \(Unauthorized returns 403\)/i)).toBeTruthy();
    expect(screen.getByText(/stale: source_changed, base_rebased/i)).toBeTruthy();
    expect(screen.getByText(/Page 1 of 2/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText(/Page 2 of 2/i);
    expect(screen.getByText(/#2 plan_capture/i)).toBeTruthy();
    expect(recordsMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces load errors with a working retry button', async () => {
    vi.spyOn(pipelinesApi, 'getRunQuality')
      .mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValueOnce({
        runId: 'run-2',
        coverage: { status: 'missing', reason: 'Plan pending', originalCount: 0, currentCount: 0, metCount: 0, staleCount: 0, failedCount: 0, omittedCount: 0, deferredCount: 0 },
        lineage: { predecessorRunIds: [], inheritedUncommitted: false, baseChanged: false },
        blockers: { pendingDependencies: 0, corruptRecords: 0 },
        omissions: [],
        requirements: [],
      });
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({
      data: [],
      page: { currentPage: 0, size: 10, totalElements: 0, totalPages: 0, hasNextPage: false },
      corruptRecords: [],
    });

    render(<RunQualityPanel runId="run-2" updatedAt="2026-12-16T09:30:00.000Z" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/i }));

    await screen.findByRole('alert');
    expect(screen.getByText(/Service unavailable/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText(/Plan pending/i)).toBeTruthy());
  });

  it('shows each review step\'s scope, independence, findings and invalidation in words (Spec §7)', async () => {
    vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValue({
      runId: 'run-3',
      coverage: { status: 'complete', reason: null, originalCount: 1, currentCount: 1, metCount: 1, staleCount: 0, failedCount: 0, omittedCount: 0, deferredCount: 0 },
      lineage: { predecessorRunIds: [], inheritedUncommitted: false, baseChanged: false },
      blockers: { pendingDependencies: 0, corruptRecords: 0 },
      omissions: [],
      requirements: [],
      review: { steps: [
        { stepIndex: 1, stepName: 'Review', attempt: 2, capability: 'independent', scope: 'whole_change', reason: 'last_phase', completionBlocked: false,
          phase: { number: 3, title: 'Export' }, independent: true, context: 'fresh', limitation: null, candidateDigest: 'a'.repeat(64),
          initialRecorded: true, reconciled: true, invalidated: true,
          findings: [{ severity: 'high', location: 'src/api.js:40', consequence: 'refuses a valid report', check: 'post a report with an extra field' }] },
        { stepIndex: 3, stepName: 'Review & Test', attempt: 1, capability: 'combined', scope: 'whole_change', reason: 'unphased', completionBlocked: false,
          phase: null, independent: false, context: 'reused', limitation: 'The agent context could not be reset before this review, so it is not independent.',
          candidateDigest: null, initialRecorded: false, reconciled: false, invalidated: null, findings: [] },
        { stepIndex: 4, stepName: 'Verify', attempt: 2, capability: 'combined', scope: 'whole_change', reason: 'repairs', completionBlocked: false,
          phase: null, independent: true, context: 'fresh', limitation: null, candidateDigest: 'b'.repeat(64),
          initialRecorded: true, reconciled: true, invalidated: false, findings: [] },
        { stepIndex: 4, stepName: 'Verify', attempt: 1, capability: 'combined', scope: 'phase', reason: 'planned', completionBlocked: false,
          phase: null, independent: false, context: 'fresh', limitation: null, candidateDigest: null,
          initialRecorded: false, reconciled: false, invalidated: null, findings: [] },
      ] },
    });
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({ data: [], page: { currentPage: 0, size: 10, totalElements: 0, totalPages: 0, hasNextPage: false }, corruptRecords: [] });
    render(<RunQualityPanel runId="run-3" updatedAt="2026-12-16T09:30:00.000Z" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/i }));
    const list = await screen.findByRole('list', { name: 'Review scope' });
    expect(list.textContent).toMatch(/Review: whole change — last outstanding phase \(Phase 3: Export\)/);
    expect(list.textContent).toMatch(/independent · first judgement recorded · reconciled/);
    expect(list.textContent).toMatch(/high · src\/api\.js:40 · refuses a valid report · check: post a report with an extra field/);
    expect(list.textContent).toMatch(/The change moved after this review: it no longer covers the current files\./);
    expect(list.textContent).toMatch(/Review & Test: whole change — no phased plan/);
    expect(list.textContent).toMatch(/Verify: whole change — reviewed in full earlier; this round checked the repairs/);
    expect(list.textContent).toMatch(/Verify: planned check — the phases finished since the last passed check/);
    expect(list.textContent).toMatch(/not independent: The agent context could not be reset/);
  });

  it('shows no review section for a run without review steps', async () => {
    vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValue({ runId: 'run-4', coverage: null, requirements: [], review: { steps: [] } });
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({ data: [], page: { currentPage: 0, size: 10, totalElements: 0, totalPages: 0, hasNextPage: false }, corruptRecords: [] });
    render(<RunQualityPanel runId="run-4" updatedAt="2026-12-16T09:30:00.000Z" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/i }));
    await screen.findByText(/Coverage: unknown/i);
    expect(screen.queryByRole('list', { name: 'Review scope' })).toBeNull();
  });
});

describe('structured Test evidence', () => {
  const proof = {
    checkId: 'report-schema', risk: 'contract', scenario: 'Submit a report', assertion: 'Validator accepts the report',
    expectedFailure: 'Unexpected field rejected', observed: 'Report refused', outcome: 'fail',
    procedure: 'Submit the valid and invalid samples', evidence: 'evidence/report.txt', disposition: 'Return to Develop',
    contract: { version: 'v2', source: 'fixtures/consumer.json', level: 'local', validAccepted: false,
      invalidRefused: true, mockDifference: 'Fake allows unknown fields' },
    baseline: null, repair: null,
  };

  async function show(patch, actor = 'agent:Test', bodyPatch = {}) {
    const item = { ...proof, ...patch };
    const body = { protocol: 'test-v1', stepIndex: 1, attempt: 2, pass: 3, candidateDigest: 'a'.repeat(64),
      snapshotDigest: 'b'.repeat(64), checkId: item.checkId, outcome: item.outcome, proof: item, ...bodyPatch };
    vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValue({ runId: 'run-5', requirements: [] });
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({
      data: [{ id: 'event', runId: 'prior-run', seq: 3, kind: 'check', actor, body }],
      page: { currentPage: 0, size: 10, totalElements: 1, totalPages: 1, hasNextPage: false },
    });
    render(<RunQualityPanel runId="run-5" updatedAt="2026-12-16T09:30:00.000Z" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/i }));
    return screen.findByRole('list', { name: 'Evidence timeline' });
  }

  it('identifies the reported scope and disagreement, with a readable failure trace', async () => {
    const list = await show({});
    expect(list.querySelector('summary').textContent).toMatch(/Agent claim · Local compatibility only/);
    expect(list.textContent).toContain('prior-run · Step 2 · Attempt 2 · Pass 3');
    for (const value of [proof.scenario, proof.assertion, proof.expectedFailure, proof.observed, proof.procedure,
      proof.evidence, proof.contract.source, proof.contract.version, proof.contract.mockDifference,
      'Valid sample rejected', 'Invalid sample refused', 'a'.repeat(64)]) expect(list.textContent).toContain(value);
  });

  it('distinguishes a round trip from a local contract check and shows test repair evidence', async () => {
    const list = await show({ outcome: 'pass', disposition: null, observed: 'Report saved', contract: { ...proof.contract, validAccepted: true, level: 'round-trip' },
      repair: { path: 'tests/report.test.js', before: 'Missed mismatch', after: 'Rejected mismatch' } });
    expect(list.textContent).toContain('Agent claim · Round trip');
    expect(list.textContent).toContain('tests/report.test.js');
    expect(list.textContent).toContain('Missed mismatch');
    expect(list.textContent).toContain('Rejected mismatch');
  });

  it('shows the matching baseline and the reason it was recorded', async () => {
    const list = await show({ risk: 'suite', contract: null, outcome: 'baseline', disposition: 'Already fails on main',
      baseline: { base: 'c'.repeat(40), checkId: proof.checkId, environment: 'node-22', failure: proof.observed } });
    for (const value of ['Already fails on main', 'c'.repeat(40), 'node-22']) expect(list.textContent).toContain(value);
  });

  it.each(['excluded', 'skip', 'flaky'])('shows disposition for %s', async outcome => {
    const list = await show({ risk: 'suite', contract: null, outcome, disposition: 'No local device' });
    expect(list.textContent).toContain('No local device');
  });

  it.each(['skip','excluded'])('displays a contract %s without inventing an observed contract', async outcome => {
    const list = await show({outcome, contract:null, disposition:'No applicable exchange'});
    expect(list.textContent).toContain('No applicable exchange');
    expect(list.textContent).not.toContain('Round trip');
    expect(list.textContent).not.toContain('Invalid Test evidence');
  });

  it('labels server observations separately from agent claims', async () => {
    const list = await show({}, 'server');
    expect(list.textContent).toContain('Server observation');
    expect(list.textContent).not.toContain('Agent claim');
  });

  it.each([{ candidateDigest: null }, { proof: { ...proof, disposition: null } }, { attempt: -1 },
    { proof: { ...proof, contract: { ...proof.contract, invalidRefused: 'true' } } }, { outcome: 'pass' }, { proof: { ...proof, scenario: {} } }])('rejects malformed proof %j', async patch => {
    const list = await show({}, 'agent:Test', patch);
    expect(list.textContent).toContain('Invalid Test evidence');
    expect(list.textContent).not.toContain('Agent claim');
  });
});

describe('closure decisions', () => {
  const valid = { version: 1, stepIndex: 0, attempt: 1, stage: 'completion', status: 'verified',
    candidateDigest: 'a'.repeat(64), route: null, reasons: [], deferrals: [] };

  async function open(closure, lastVerifiedDigest = 'b'.repeat(64)) {
    vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValue({ closure, lastVerifiedDigest });
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({ data: [] });
    render(<RunQualityPanel runId="run" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/i }));
    await screen.findByText(/No evidence events/i);
  }

  it('labels earlier Commit checks in the timeline and rejects agent-authored closure records', async () => {
    vi.spyOn(pipelinesApi, 'getRunQuality').mockResolvedValue({ closure: null, lastVerifiedDigest: 'bad' });
    vi.spyOn(pipelinesApi, 'listRunQualityRecords').mockResolvedValue({ data: [
      { id: '1', kind: 'closure', seq: 1, actor: 'server', body: { ...valid, stage: 'commit' } },
      { id: '2', kind: 'closure', seq: 2, actor: 'agent:Tester', body: valid },
    ] });
    render(<RunQualityPanel runId="run" />);
    fireEvent.click(screen.getByRole('button', { name: /Requirements & evidence/i }));
    expect(await screen.findByText(/Invalid closure candidate digest/)).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Completion decisions' })).toBeTruthy();
    expect(screen.getByText('Ready for Commit')).toBeTruthy();
    expect(screen.getByText(/Invalid closure actor/)).toBeTruthy();
    expect(screen.queryByText('Completion verified')).toBeNull();
  });

  it('shows blocked work and previous final candidate separately', async () => {
    await open({ ...valid, stage: 'limit', status: 'blocked', candidateDigest: null, reasons: ['A04 missing'], route: 'test' });
    expect(screen.getByText(/Limit reached · Blocked/)).toBeTruthy();
    expect(screen.getByText('A04 missing')).toBeTruthy();
    expect(screen.getByText(/Return to Test or Verify/)).toBeTruthy();
    expect(screen.getByText('b'.repeat(64))).toBeTruthy();
  });

  it('clearly marks owner deferrals on completion', async () => {
    await open({ ...valid, status: 'deferred', deferrals: ['A-4 report'] }, null);
    expect(screen.getByText(/Complete with owner deferrals/)).toBeTruthy();
    expect(screen.getByText(/Original scope unverified/)).toBeTruthy();
    expect(screen.getByText('A-4 report')).toBeTruthy();
  });

  it('says which checks nobody could settle, and never calls such a completion verified', async () => {
    const unverified = [{ id: 'export.printer', outcome: 'skip', reason: 'No printer on this machine' }];
    await open({ ...valid, status: 'deferred', unverified }, null);
    expect(screen.getByText('Complete with checks left for you')).toBeTruthy();
    expect(screen.queryByText('Completion verified')).toBeNull();
    expect(screen.getByRole('list', { name: 'Checks left for you' }).textContent).toBe('export.printer (skip): No printer on this machine');
    expect(screen.queryByRole('list', { name: 'Owner deferrals' })).toBeNull();
    cleanup();
    await open({ ...valid, status: 'deferred', deferrals: ['A-4 report'], unverified }, null);
    expect(screen.getByText('Complete with owner deferrals and checks left for you')).toBeTruthy();
    cleanup();
    await open({ ...valid, stage: 'test', status: 'deferred', unverified }, null);
    expect(screen.getByText('Test · Checks left for you')).toBeTruthy();
  });

  it('lists the test failures the run did not cause beside a verified completion', async () => {
    await open({ ...valid, knownFailures: [{ id: 'suite.app', observed: '2 tests fail: export.retry, export.timeout' }] });
    expect(screen.getByText('Completion verified')).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Failures that predate this change' }).textContent)
      .toBe('suite.app: 2 tests fail: export.retry, export.timeout');
  });

  it.each([['test', 'Test passed'], ['commit', 'Ready for Commit'], ['completion', 'Completion verified']])(
    'distinguishes %s from other closure stages', async (stage, expected) => {
      await open({ ...valid, stage });
      expect(screen.getByText(expected)).toBeTruthy();
    });

  it.each([{ version: 3 }, { stepIndex: -1 }, { attempt: 0 }, { stage: 'done' }, { status: 'ok' },
    { candidateDigest: null }, { route: 'repair' }, { reasons: [null] }, { deferrals: ['open'] }, { stray: 2 }])(
    'flags malformed %j without reporting verification', async patch => {
      await open({ ...valid, ...patch });
      expect(screen.getByRole('alert').textContent).toMatch(/Invalid closure/);
      expect(screen.queryByText('Completion verified')).toBeNull();
    });
});
