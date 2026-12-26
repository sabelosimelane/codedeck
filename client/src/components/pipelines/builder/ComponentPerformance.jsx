import React, { useCallback, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { componentKinds } from '../../../../../shared/component-performance.mjs';
import { performanceComponents } from '../../../utils/performanceApi';
import { duration } from './ImprovementProposal';
import { categoryLabel } from '../performanceLevels';
import { CrewEffort } from './CrewPerformance';

function Outcome({ count, settled }) {
  return (
    <td>
      {count}/{settled}
      <span aria-hidden="true" className="perf-fraction">
        <span style={{ width: (100 * count) / settled + '%' }} />
      </span>
    </td>
  );
}

function ComponentRow({ row, inspect }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <>
      <tr>
        <th scope="row">
          <small>{categoryLabel(row.kind)}</small>
          <button aria-expanded={open} aria-label={(open ? 'Hide' : 'Show') + ' run IDs for ' + row.name}
            onClick={() => setOpen(!open)}>
            {row.name}
            <Chevron aria-hidden="true" size={14} />
          </button>
        </th>
        <Outcome count={row.completed} settled={row.settled} />
        <Outcome count={row.verified} settled={row.settled} />
        <td>{row.risks} flagged<small>{row.unknown} unknown</small></td>
        <td>{row.errors}/{row.settled}</td>
        <td>{row.repeated}/{row.settled}</td>
        <td>{duration(row.medianActiveMs)}</td>
        <td>{duration(row.medianWaitMs)}</td>
        <td>{row.timed}/{row.settled}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={9}>
            <small>Supporting run IDs</small>
            {row.runIds.map((id) => (
              <div key={id}>
                <button aria-label={'Inspect run ' + id} onClick={() => inspect(id)}>
                  <code>{id}</code>
                </button>
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}

export default function ComponentPerformance({ card, Results }) {
  const [runId, setRunId] = useState(null);
  function inspect(id) {
    setKind('');
    setRunId(id);
  }
  const [kind, setKind] = useState('');
  const { workflowId, revision, purpose } = card;
  const load = useCallback(
    (options) => performanceComponents({ workflowId, revision, purpose, kind, runId, ...options }),
    [workflowId, revision, purpose, kind, runId],
  );
  return (
    <>
      <div className="imp-heading">
        <h4>Component comparison</h4>
        <label>
          Component type{' '}
          <select value={kind} onChange={(event) => setKind(event.target.value)}>
            <option value="">All types</option>
            {componentKinds.map((type) => <option key={type} value={type}>{categoryLabel(type)}</option>)}
          </select>
        </label>
      </div>
      <p>
        Each row counts the runs that included that component among the latest 10 settled runs
        for this revision and purpose. Completion and verification describe the whole workflow.
        A run can include multiple executors and teams, so do not add rows or infer who caused the outcome.
        Select a name, then a run ID to inspect that instance.
      </p>
      <details className="perf-policy">
        <summary>How assignments, retries and timing are counted</summary>
        <p>
          Team rows require actual team assignments. Older assignments with an unconfirmed type appear
          as Executor. Missing assignments appear as Unattributed. Open Crew for local diagnostics across
          workflows.
        </p>
        <p>
          Every fraction uses the row’s settled runs as its denominator. Errors include runs with an
          error or non-user stop on the component. Repeats count runs where the component handled
          a later attempt of the same step. Each run counts once per row for each measure.
        </p>
        <p>
          Medians use only this component’s intervals in runs with complete timing, including failures.
          The Timed column shows coverage. Flagged and unknown counts describe completed runs.
        </p>
      </details>
      {runId && (
        <div className="imp-heading">
          <span>Inspecting run <code>{runId}</code></span>
          <button onClick={() => inspect(null)}>All settled runs</button>
        </div>
      )}
      {runId && <CrewEffort key={runId} Results={Results} scope="workflowRunId" runId={runId} />}
      <Results key={kind + '/' + runId} load={load} label="components">
        {(rows) => (
          <div className="imp-table perf-comparison" tabIndex={0} role="region" aria-label="Component results">
            <table aria-label="Component comparison">
              <thead>
                <tr>
                  {['Component', 'Completed', 'Verified', 'Quality', 'Errors', 'Repeats', 'Median active',
                    'Median wait', 'Timed'].map((label) => <th key={label} scope="col">{label}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => <ComponentRow key={row.id} row={row} inspect={inspect} />)}
              </tbody>
            </table>
          </div>
        )}
      </Results>
    </>
  );
}
