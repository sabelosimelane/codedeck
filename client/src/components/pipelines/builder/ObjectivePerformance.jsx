import React, { useCallback, useId, useState } from 'react';
import { objectiveCohort } from '../../../utils/objectiveCohortApi';

const minutes = (ms) => (ms / 60000).toLocaleString(undefined, { maximumFractionDigits: 3 });
const coverage = ({ observed, eligible }) => observed + ' / ' + eligible;
const ownerLabels = { accepted: 'Accepted', withdrawn: 'Withdrawn', unknown: 'Not recorded' };
const verificationLabels = { verified: 'Verified', deferred: 'Deferred', blocked: 'Blocked', none: 'Not recorded' };
const stateLabels = { open: 'Open', complete: 'Complete', failed: 'Failed', stopped: 'Stopped', refused: 'Refused' };
const ratioLabels = {
  undefined: 'Undefined. No qualifying objectives.',
  incomplete: 'Incomplete. Timing evidence is missing.',
  immature: 'Immature. The observation window is still open.',
};

function CohortSummary({ summary, evaluation }) {
  const { ratio } = summary;
  const metrics = [
    ['Eligible objectives', summary.eligible, 'objective-eligible'],
    ['Verified', summary.verified],
    ['Owner accepted', summary.ownerAccepted],
    ['Owner withdrawn', summary.ownerWithdrawn],
    ['Owner acceptance not recorded', summary.ownerUnknown],
    ['Reopened', summary.reopened],
    ['Unsuccessful', summary.unsuccessful],
    ['Unfinished', summary.unfinished],
    ['Items met', summary.items.met],
    ['Items missed', summary.items.missed],
    ['Items unverified', summary.items.unverified],
    ['Observed active minutes', minutes(summary.activeMs)],
    ['Timing coverage', coverage(summary.timingCoverage)],
    ['Token coverage', coverage(summary.tokenCoverage)],
    ['Observed tokens', summary.totalTokens === null ? 'Not recorded' : summary.totalTokens.toLocaleString()],
    ['Follow-up coverage', coverage({ observed: ratio.mature, eligible: ratio.eligible })],
  ];
  return (
    <>
      <p>{evaluation ? 'Evaluation objectives' : 'Work objectives'}</p>
      <div data-testid="objective-ratio">
        <strong>
          {ratio.status === 'complete'
            ? minutes(ratio.agentMsPerAccepted) + ' agent-minutes per accepted objective'
            : ratioLabels[ratio.status]}
        </strong>
        <p>
          {minutes(ratio.numeratorMs)} agent-minutes ÷ {ratio.denominator} qualifying{' '}
          {ratio.denominator === 1 ? 'objective' : 'objectives'}
        </p>
      </div>
      <dl className="perf-metrics">
        {metrics.map(([label, value, testId]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd data-testid={testId}>{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function ObjectiveTable({ rows }) {
  return (
    <div className="imp-table" tabIndex={0} role="region" aria-label="Objective results">
      <table>
        <thead>
          <tr>
            <th>Objective</th>
            <th>Registered</th>
            <th>State</th>
            <th>Verification</th>
            <th>Owner acceptance</th>
            <th>Reopenings</th>
            <th>Agent-minutes</th>
            <th>Timing coverage</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.objectiveId}>
              <th scope="row">{row.objectiveId}<small>{row.project}</small></th>
              <td><time dateTime={row.registeredAt}>{new Date(row.registeredAt).toLocaleString()}</time></td>
              <td>{stateLabels[row.state]}</td>
              <td>{verificationLabels[row.outcome.verification.status]}</td>
              <td>{ownerLabels[row.outcome.owner.decision]}</td>
              <td>{row.outcome.reopenings.length}</td>
              <td>{minutes(row.agentMs)}</td>
              <td>{coverage(row.timingCoverage)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ObjectivePerformance({ Results, workflowId, purpose }) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  // A cohort always represents a single purpose, including when the workflows show all runs.
  const cohortPurpose = purpose || 'work';
  const load = useCallback(
    (options) => objectiveCohort({ ...options, workflowId, purpose: cohortPurpose }),
    [workflowId, cohortPurpose],
  );

  return (
    <section className="perf-card" aria-label="Objectives">
      <div>
        <button type="button" aria-controls={contentId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          Objectives
        </button>
      </div>
      <div id={contentId} hidden={!expanded}>
        {expanded && (
          <Results key={[workflowId, cohortPurpose].join('/')} load={load} label="objectives" includeEmpty>
            {(rows, summary) => (
              <div className="perf-card">
                <CohortSummary summary={summary} evaluation={cohortPurpose === 'eval'} />
                {rows.length > 0 && <ObjectiveTable rows={rows} />}
                {rows.length === 0 && (
                  <p>{summary.eligible === 0 ? 'No objectives in this cohort.' : 'No objectives on this page.'}</p>
                )}
              </div>
            )}
          </Results>
        )}
      </div>
    </section>
  );
}
