import { validateClosure } from '../../../../shared/closure-evidence.mjs';
import React, { useEffect, useRef, useState } from 'react';
import { getRunQuality, listRunQualityRecords } from '../../utils/pipelinesApi';
import RunDeferrals from './RunDeferrals.jsx';

// How a review step's scope reads to the owner (Spec §5.1, §7).
const SCOPE_REASONS = {
  phases_remaining: 'other phases still open',
  reopened: 'an earlier phase was reopened',
  last_phase: 'last outstanding phase',
  all_ticked: 'every task ticked',
  unphased: 'no phased plan',
  plan_unreadable: 'the required plan cannot be read',
  repairs: 'reviewed in full earlier; this round checked the repairs and what they affect',
  planned: 'the phases finished since the last passed check',
};

function reviewLine(step) {
  const scope = step.reason === 'planned' ? 'planned check' : step.scope === 'whole_change' ? 'whole change' : 'this phase';
  const phase = step.phase ? ` (Phase ${step.phase.number}${step.phase.title ? `: ${step.phase.title}` : ''})` : '';
  const reason = SCOPE_REASONS[step.reason];
  return `${step.stepName}: ${scope} — ${reason}${phase}`;
}

function reviewStatus(step) {
  if (step.scope !== 'whole_change') return 'phase review';
  if (!step.independent) return `not independent: ${step.limitation}`;
  return ['independent', step.initialRecorded ? 'first judgement recorded' : 'first judgement pending',
    step.reconciled ? 'reconciled' : 'not reconciled yet'].join(' · ');
}

const risks = new Set([
  'contract', 'current-support', 'retry-before', 'retry-after', 'disabled', 'boundary', 'recovery',
  'cancellation', 'permissions', 'concurrency', 'duplicates', 'stale', 'combination', 'suite',
]);
const text = value => typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f]/.test(value);
const strings = (item, keys) => keys.every(key => text(item?.[key]));
const digest = value => text(value) && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

// The timeline also carries legacy checks. Validate the structured fields before
// rendering a Test result, so broken evidence cannot be presented as a pass.
function validTestRecord({ actor, runId, body }) {
  const { proof, stepIndex, attempt, pass, candidateDigest, snapshotDigest } = body;
  if (!text(runId) || !(actor === 'server' || (text(actor) && /^agent:.+/.test(actor))) ||
      !Number.isSafeInteger(stepIndex) || stepIndex < 0 || !positive(attempt) || !positive(pass) ||
      !digest(candidateDigest) || !digest(snapshotDigest)) return false;
  if (!strings(proof, ['checkId', 'scenario', 'assertion', 'expectedFailure', 'observed', 'procedure', 'evidence']) ||
      !risks.has(proof.risk) || !['pass', 'fail', 'excluded', 'skip', 'flaky', 'baseline'].includes(proof.outcome) ||
      body.checkId !== proof.checkId || body.outcome !== proof.outcome) return false;
  const { contract, baseline, repair, disposition, outcome } = proof;
  if (!text(disposition) && !(disposition === null && outcome === 'pass')) return false;
  if (proof.risk === 'contract' && !(contract === null && ['skip', 'excluded'].includes(outcome))) {
    if (!strings(contract, ['version', 'source', 'mockDifference']) || !['local', 'round-trip'].includes(contract.level) ||
        typeof contract.validAccepted !== 'boolean' || typeof contract.invalidRefused !== 'boolean' ||
        (outcome === 'pass' && (!contract.validAccepted || !contract.invalidRefused))) return false;
  } else if (contract !== null) return false;
  if (outcome === 'baseline') {
    if (!strings(baseline, ['base', 'environment']) || baseline.checkId !== proof.checkId || baseline.failure !== proof.observed) return false;
  } else if (baseline !== null) return false;
  return repair === null || (strings(repair, ['path', 'before', 'after']) && repair.before !== repair.after);
}

function TestRecord({ event }) {
  if (!validTestRecord(event)) return <span role="alert" className="pipeline-run-danger">Invalid Test evidence</span>;
  const { stepIndex, attempt, pass, candidateDigest, proof } = event.body;
  const { contract, disposition, baseline, repair } = proof;
  const origin = event.actor === 'server' ? 'Server observation' : 'Agent claim';
  const scope = contract ? (contract.level === 'local' ? 'Local compatibility only' : 'Round trip') : proof.risk;
  return (
    <details style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
      <summary>{origin} · {scope} · {proof.checkId} · {proof.outcome}</summary>
      <p>{event.runId} · Step {stepIndex + 1} · Attempt {attempt} · Pass {pass}</p>
      <p><strong>Candidate</strong> <code>{candidateDigest}</code></p>
      <p><strong>Scenario</strong> {proof.scenario}</p>
      <p><strong>Procedure</strong> {proof.procedure}</p>
      <p><strong>Assertion</strong> {proof.assertion}</p>
      <p><strong>Expected failure</strong> {proof.expectedFailure}</p>
      <p><strong>Observed</strong> {proof.observed}</p>
      {disposition && <p><strong>Disposition</strong> {disposition}</p>}
      {contract && <>
        <p><strong>Contract</strong> {contract.source} · {contract.version}</p>
        <p>{contract.validAccepted ? 'Valid sample accepted' : 'Valid sample rejected'} · {contract.invalidRefused ? 'Invalid sample refused' : 'Invalid sample accepted'}</p>
        <p><strong>Mock difference</strong> {contract.mockDifference}</p>
      </>}
      {baseline && <p><strong>Same failure on base</strong> {baseline.base} · {baseline.environment} · {baseline.failure}</p>}
      {repair && <p><strong>Test repair</strong> {repair.path} · {repair.before} → {repair.after}</p>}
      <p><strong>Evidence</strong> <code>{proof.evidence}</code></p>
    </details>
  );
}

const routeLabels = {
  repair: 'Return to Develop or Fix', review: 'Return to Review',
  test: 'Return to Test or Verify', owner: 'Owner input required',
};
const stageLabels = { test: 'Test', commit: 'Before Commit', completion: 'Completion', limit: 'Limit reached' };
const successfulStages = { test: 'Test passed', commit: 'Ready for Commit', completion: 'Completion verified' };

function ClosureDecision({ body }) {
  try {
    validateClosure(body);
  } catch {
    return <p role="alert" className="pipeline-run-danger">Invalid closure evidence</p>;
  }
  const { stage, status, reasons, deferrals, route, candidateDigest, knownFailures, unverified = [] } = body;
  let title = successfulStages[stage];
  if (status === 'blocked') title = stageLabels[stage] + ' · Blocked';
  if (status === 'deferred') {
    const open = [deferrals.length ? 'owner deferrals' : null, unverified.length ? 'checks left for you' : null].filter(Boolean).join(' and ');
    title = stage === 'completion' ? 'Complete with ' + open : stageLabels[stage] + ' · ' + open[0].toUpperCase() + open.slice(1);
  }
  return (
    <div style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
      <strong>{title}</strong>
      <p>Step {body.stepIndex + 1} · Attempt {body.attempt}</p>
      {route && <p>{routeLabels[route]}</p>}
      {reasons.length > 0 && <ul aria-label="Decision reasons">
        {reasons.map((reason, i) => <li key={i}>{reason}</li>)}
      </ul>}
      {deferrals.length > 0 && <>
        <p>Original scope unverified</p>
        <ul aria-label="Owner deferrals">{deferrals.map((item, i) => <li key={i}>{item}</li>)}</ul>
      </>}
      {unverified.length > 0 && <>
        <p>Checks left for you. No agent could settle them, and none was counted as passed.</p>
        <ul aria-label="Checks left for you">{unverified.map(({ id, outcome, reason }) => <li key={id}>{id} ({outcome}): {reason}</li>)}</ul>
      </>}
      {knownFailures && <>
        <p>Failures that predate this change</p>
        <ul aria-label="Failures that predate this change">{knownFailures.map(({ id, observed }) => <li key={id}>{id}: {observed}</li>)}</ul>
      </>}
      {candidateDigest && <p>Candidate <code>{candidateDigest}</code></p>}
    </div>
  );
}

const KIND_OPTIONS = [
  { value: '', label: 'All evidence' },
  { value: 'plan_capture', label: 'Plan capture' },
  { value: 'check', label: 'Checks' },
  { value: 'finding', label: 'Findings' },
  { value: 'closure', label: 'Completion decisions' },
  { value: 'disposition', label: 'Owner decisions' },
];

export default function RunQualityPanel({ runId, updatedAt }) {
  const [open, setOpen] = useState(false);
  const [quality, setQuality] = useState({ status: 'idle', data: null, error: null });
  const [records, setRecords] = useState({ status: 'idle', data: [], page: null, error: null });
  const [pageIndex, setPageIndex] = useState(0);
  const [kindFilter, setKindFilter] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const qualitySeqRef = useRef(0);
  const recordsSeqRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    const reqId = ++qualitySeqRef.current;
    const controller = new AbortController();
    setQuality((prev) => ({ status: 'loading', data: prev.data, error: null }));

    getRunQuality(runId, { signal: controller.signal }).then(
      (qData) => {
        if (reqId !== qualitySeqRef.current) return;
        setQuality({ status: 'ready', data: qData, error: null });
      },
      (err) => {
        if (reqId !== qualitySeqRef.current || err?.name === 'AbortError') return;
        setQuality({ status: 'error', data: null, error: err?.message || 'Could not load requirements and evidence.' });
      },
    );

    return () => controller.abort();
  }, [open, runId, updatedAt, reloadNonce]);

  useEffect(() => {
    if (!open) return;
    const reqId = ++recordsSeqRef.current;
    const controller = new AbortController();
    setRecords((prev) => ({ status: 'loading', data: prev.data, page: prev.page, error: null }));

    listRunQualityRecords(runId, {
      page: pageIndex,
      size: 10,
      sort: 'seq,asc',
      kind: kindFilter || undefined,
      includeLinked: true,
      signal: controller.signal,
    }).then(
      (rData) => {
        if (reqId !== recordsSeqRef.current) return;
        setRecords({
          status: 'ready',
          data: Array.isArray(rData?.data) ? rData.data : [],
          page: rData?.page ?? null,
          error: null,
        });
      },
      (err) => {
        if (reqId !== recordsSeqRef.current || err?.name === 'AbortError') return;
        setRecords({ status: 'error', data: [], page: null, error: err?.message || 'Could not load evidence timeline.' });
      },
    );

    return () => controller.abort();
  }, [open, runId, updatedAt, pageIndex, kindFilter, reloadNonce]);

  const data = quality.data;
  const coverage = data?.coverage;
  const lineage = data?.lineage;
  const blockers = data?.blockers;

  return (
    <section aria-label="Requirements and evidence" className="task-step-records">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="task-step-records-toggle"
      >
        Requirements &amp; evidence
      </button>

      {open && (
        <div className="task-quality-panel" data-testid="run-quality-panel">
          {quality.status === 'loading' && !data && (
            <p className="pipeline-run-muted" role="status">Loading requirements and evidence…</p>
          )}

          {quality.status === 'error' && (
            <div role="alert" className="pipeline-run-danger">
              <span>{quality.error}</span>{' '}
              <button type="button" onClick={() => setReloadNonce((n) => n + 1)}>Retry</button>
            </div>
          )}

          {data && (
            <>
              {data.closure != null && <ClosureDecision body={data.closure} />}
              {data.deferrableChecks?.length > 0 && (
                <RunDeferrals runId={runId} checks={data.deferrableChecks} onRecorded={() => setReloadNonce((n) => n + 1)} />
              )}
              {data.lastVerifiedDigest != null && (digest(data.lastVerifiedDigest)
                ? <p style={{ overflowWrap: 'anywhere' }}>Last verified candidate <code>{data.lastVerifiedDigest}</code></p>
                : <p role="alert" className="pipeline-run-danger">Invalid closure candidate digest</p>)}
              <div className="task-quality-summary">
                <strong>Coverage: {coverage?.status ?? 'unknown'}</strong>
                {coverage && (
                  <span className="pipeline-run-muted">
                    {` · ${coverage.metCount}/${coverage.currentCount} met`}
                    {coverage.originalCount !== coverage.currentCount ? ` (${coverage.originalCount} original)` : ''}
                    {coverage.staleCount > 0 ? ` · ${coverage.staleCount} stale` : ''}
                    {coverage.failedCount > 0 ? ` · ${coverage.failedCount} failed` : ''}
                    {coverage.omittedCount > 0 ? ` · ${coverage.omittedCount} omitted` : ''}
                    {coverage.deferredCount > 0 ? ` · ${coverage.deferredCount} deferred` : ''}
                  </span>
                )}
              </div>

              {coverage?.reason && (
                <p className="pipeline-run-warning">{coverage.reason}</p>
              )}

              {lineage && (lineage.predecessorRunIds?.length > 0 || lineage.baseChanged || lineage.inheritedUncommitted) && (
                <p className="pipeline-run-muted">
                  {[
                    lineage.predecessorRunIds?.length > 0 ? `Carries lineage from ${lineage.predecessorRunIds.length} prior run(s)` : null,
                    lineage.inheritedUncommitted ? 'Inherited uncommitted changes' : null,
                    lineage.baseChanged ? 'Base rebased (upstream commits separated)' : null,
                  ].filter(Boolean).join(' · ')}
                </p>
              )}

              {blockers?.corruptRecords > 0 && (
                <p className="pipeline-run-danger" role="alert">
                  {`${blockers.corruptRecords} malformed stored evidence record(s) detected and retained for inspection.`}
                </p>
              )}

              {blockers?.pendingDependencies > 0 && (
                <p className="pipeline-run-warning" role="status">
                  {`${blockers.pendingDependencies} critical dependency decision(s) pending owner review.`}
                </p>
              )}

              {data.omissions?.length > 0 && (
                <div className="pipeline-run-warning">
                  <strong>Omitted requirements:</strong>{' '}
                  {data.omissions.map((o) => `${o.id} (${o.excerpt})`).join('; ')}
                </div>
              )}

              {data.requirements?.length > 0 && (
                <ul aria-label="Tracked requirements" className="pipeline-run-list">
                  {data.requirements.map((req) => (
                    <li key={req.id} className="pipeline-run-list-item">
                      <strong className="pipeline-run-primary-text">{req.id}</strong>{' '}
                      <span>{req.excerpt}</span>{' '}
                      <span className="pipeline-run-muted">{`[${req.status}]`}</span>
                      {req.staleReasons?.length > 0 && (
                        <span className="pipeline-run-warning">{` · stale: ${req.staleReasons.join(', ')}`}</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {data.review?.steps?.length > 0 && (
                <ul aria-label="Review scope" className="pipeline-run-list">
                  {data.review.steps.map((step) => (
                    <li key={step.stepIndex} className="pipeline-run-list-item">
                      <strong className="pipeline-run-primary-text">{reviewLine(step)}</strong>{' '}
                      <span className="pipeline-run-muted">{reviewStatus(step)}</span>
                      {step.completionBlocked && (
                        <p className="pipeline-run-warning">Completion cannot be claimed until the plan can be read.</p>
                      )}
                      {step.invalidated === true && (
                        <p className="pipeline-run-warning" role="status">The change moved after this review: it no longer covers the current files.</p>
                      )}
                      {step.findings.length > 0 && (
                        <ul aria-label={`${step.stepName} findings`} className="pipeline-run-list">
                          {step.findings.map((finding, index) => (
                            <li key={index}>{`${finding.severity} · ${finding.location} · ${finding.consequence} · check: ${finding.check}`}</li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              <div className="task-quality-timeline">
                <label>
                  Filter evidence{' '}
                  <select
                    aria-label="Filter evidence kind"
                    value={kindFilter}
                    onChange={(e) => {
                      setKindFilter(e.target.value);
                      setPageIndex(0);
                    }}
                  >
                    {KIND_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>

                {records.status === 'error' && (
                  <p className="pipeline-run-danger" role="alert">{records.error}</p>
                )}

                {records.status === 'ready' && records.data.length === 0 && (
                  <p className="pipeline-run-muted">No evidence events recorded yet.</p>
                )}

                {records.data.length > 0 && (
                  <ul aria-label="Evidence timeline" className="pipeline-run-list">
                    {records.data.map((ev) => (
                      <li key={ev.id} className="pipeline-run-list-item">
                        <strong>{`#${ev.seq} ${ev.kind}`}</strong>{' '}
                        <span className="pipeline-run-muted">{ev.actor}</span>
                        {ev.kind === 'closure' ? (
                          ev.actor === 'server' ? <ClosureDecision body={ev.body} />
                            : <span role="alert" className="pipeline-run-danger">Invalid closure actor</span>
                        ) : ev.kind === 'check' && ev.body?.protocol === 'test-v1' ? (
                          <TestRecord event={ev} />
                        ) : <>
                          {ev.body?.checkId && <span>{` · ${ev.body.checkId}`}</span>}
                          {(ev.body?.outcome || ev.body?.status) && (
                            <span>{` · ${ev.body.outcome ?? ev.body.status}`}</span>
                          )}
                        </>}
                      </li>
                    ))}
                  </ul>
                )}

                {records.page && records.page.totalPages > 1 && (
                  <div className="task-quality-pager">
                    <button
                      type="button"
                      disabled={pageIndex === 0}
                      onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                    >
                      Previous page
                    </button>
                    <span className="pipeline-run-muted">
                      {`Page ${records.page.currentPage + 1} of ${records.page.totalPages}`}
                    </span>
                    <button
                      type="button"
                      disabled={!records.page.hasNextPage}
                      onClick={() => setPageIndex((p) => p + 1)}
                    >
                      Next page
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
