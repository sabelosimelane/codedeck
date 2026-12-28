import React, { useCallback, useEffect, useRef, useState } from 'react';
import { REASON_MAX, ROLE_NAMES, getRunObjective, recordAcceptance } from '../../utils/objectiveApi';
import { useToast } from '../ToastContext';
import './run-objective.css';

const VERIFICATION = { verified: 'Verified', deferred: 'Deferred', blocked: 'Blocked', none: 'Not verified yet' };
const DECISION = { accepted: 'Accepted', withdrawn: 'Withdrawn', unknown: 'Not recorded' };

function duration(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

const turns = ({ observed, eligible }) => `${observed} of ${eligible} ${eligible === 1 ? 'turn' : 'turns'}`;

/** A summed figure with its coverage: null is nothing observed, never zero. A sum can come from turns that each left a counter out. */
function total(value, coverage) {
  if (value === null) return `Not recorded (${turns(coverage)})`;
  return coverage.observed < coverage.eligible ? `${value}, incomplete (${turns(coverage)})` : `${value}`;
}

function Figures({ data }) {
  const { timingCoverage: timing, tokenCoverage, costCoverage, costs } = data;
  const timed = timing.observed > 0;
  const tokens = data.totalTokens === null || tokenCoverage.observed < tokenCoverage.eligible
    ? total(data.totalTokens, tokenCoverage) : `${data.totalTokens} (${turns(tokenCoverage)})`;
  const cost = costs.length === 0 ? `Not recorded (${turns(costCoverage)})`
    : total(costs.map(item => `${item.amount} ${item.currency}`).join(' + '), costCoverage);
  return (
    <>
      <div>{`Items: ${data.required} required · ${data.verified} verified · ${data.missed} missed · ${data.unverified} unverified`}</div>
      <div className="task-objective-figures">
        <span>{`Agent time: ${total(timed ? duration(data.agentMs) : null, timing)}`}</span>
        <span>{`Wall time: ${data.wallMs === null ? 'Not recorded' : duration(data.wallMs)}`}</span>
        <span>{`Active time: ${total(timed ? duration(data.activeMs) : null, timing)}`}</span>
        <span>{`Waiting for you: ${duration(data.ownerWaitMs)}`}</span>
        <span>{`Tokens: ${tokens}`}</span>
        <span>{`Cost: ${cost}`}</span>
      </div>
      {timed && (
        <div className="task-objective-figures" aria-label="Agent time by role">
          {timing.observed < timing.eligible && <span className="pipeline-run-warning">Roles, incomplete:</span>}
          {ROLE_NAMES.map(role => <span key={role}>{`${role[0].toUpperCase()}${role.slice(1)} ${duration(data.roles[role])}`}</span>)}
        </div>
      )}
      {!data.complete && <div className="pipeline-run-warning">Incomplete: some of this objective was not measured.</div>}
      {data.gaps.length > 0 && (
        <ul aria-label="Data gaps">
          {data.gaps.map((gap, i) => <li key={i}>{`${gap.reason.replaceAll('_', ' ')} (${gap.field} of ${gap.sourceId})`}</li>)}
        </ul>
      )}
    </>
  );
}

/**
 * The measured result of one run's objective. Verification, the owner's acceptance and reopenings
 * are three separate facts. Accepting never changes the run or its verdict.
 */
export default function RunObjectivePanel({ runId, updatedAt }) {
  const { showToast } = useToast();
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const latest = useRef(0);
  // One operation id per attempt, kept while its answer is unknown so a repeat cannot record twice.
  const attempt = useRef(null);

  const load = useCallback(async () => {
    const request = ++latest.current;
    setState(previous => ({ ...previous, loading: true }));
    try {
      const data = await getRunObjective(runId);
      if (request === latest.current) setState({ data, error: null, loading: false });
    } catch (error) {
      if (request === latest.current) setState(previous => ({ data: previous.data, error: error.message, loading: false }));
    }
  }, [runId]);
  useEffect(() => { load(); }, [load, updatedAt]);

  const { data, error, loading } = state;

  const decide = async decision => {
    const body = {
      verificationId: data.outcome.verification.id, revision: data.revision, decision,
      ...(decision === 'withdrawn' ? { reason: reason.trim() } : {}),
    };
    const key = JSON.stringify(body);
    if (attempt.current?.key !== key) attempt.current = { key, operationId: crypto.randomUUID() };
    setBusy(true);
    try {
      await recordAcceptance(runId, { operationId: attempt.current.operationId, ...body });
      attempt.current = null;
      setReason('');
      showToast({ type: 'success', message: decision === 'accepted' ? 'Result accepted' : 'Acceptance withdrawn' });
      await load();
    } catch (failure) {
      if (failure.status >= 400 && failure.status < 500) attempt.current = null;
      const action = decision === 'accepted' ? 'accept the result' : 'withdraw acceptance';
      showToast({ type: 'error', message: `Could not ${action}: ${failure.message}` });
      if (failure.status === 409) await load();
    } finally {
      setBusy(false);
    }
  };

  const verification = data?.outcome.verification;
  const owner = data?.outcome.owner;
  const reopenings = data?.outcome.reopenings;
  const verified = verification?.status === 'verified' && verification.id !== null;
  const blocked = busy || loading || error !== null;

  return (
    <section aria-label="Objective result" className="task-objective" data-stale={(data !== null && error !== null) || undefined}>
      <div className="task-objective-head">
        <strong>Objective result</strong>
        <button type="button" disabled={loading} onClick={load}>Refresh</button>
      </div>
      {error !== null && (
        <div role="alert" className="pipeline-run-danger">
          {data === null ? `The objective result could not be loaded: ${error}` : `The data shown may be out of date: ${error}`}
        </div>
      )}
      {data === null && loading && <span role="status" className="pipeline-run-muted">Loading…</span>}
      {data !== null && (
        <>
          <div className="task-objective-rows">
            <span data-testid="objective-verified">{`Verification: ${VERIFICATION[verification.status]}`}</span>
            <span data-testid="objective-accepted">{`Owner acceptance: ${DECISION[owner.decision]}${owner.reason === null ? '' : ` · ${owner.reason}`}`}</span>
            <span data-testid="objective-reopened">
              {reopenings.length === 0 ? 'Reopened: no confirmed reopening'
                : `Reopened: ${reopenings.length} confirmed ${reopenings.length === 1 ? 'reopening' : 'reopenings'} (${reopenings.map(item => `${item.severity}, run ${item.sourceRun}, ${item.at.slice(0, 10)}`).join('; ')})`}
            </span>
          </div>
          <Figures data={data} />
          {verified && (
            <div className="task-objective-actions">
              {owner.decision === 'accepted' ? (
                <>
                  <textarea aria-label="Reason for withdrawal" placeholder="Reason for withdrawal" rows={2} maxLength={REASON_MAX}
                    value={reason} disabled={blocked} onChange={event => setReason(event.target.value)} />
                  <button type="button" disabled={blocked || reason.trim() === ''} onClick={() => decide('withdrawn')}>Withdraw acceptance</button>
                </>
              ) : (
                <button type="button" disabled={blocked} onClick={() => decide('accepted')}>Accept result</button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
