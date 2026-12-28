import React, { useCallback, useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { performanceCards, performanceRuns } from '../../../utils/performanceApi';
import { failureMessage } from '../definitionForm';
import { categoryLabel, performanceLevels as levels } from '../performanceLevels';
import { duration } from './ImprovementProposal';
import CrewPerformance, { CrewEffortDetails, QualityButton, QualityDetails } from './CrewPerformance';
import ComponentPerformance from './ComponentPerformance';
import ObjectivePerformance from './ObjectivePerformance';
import './improvements.css';
import './workflow-performance.css';

const localTime = (iso) => new Date(iso).toLocaleString();

const nothingFound = {
  'Crew runs': 'No local Crew runs recorded yet.',
  components: 'No matching components in the settled runs.',
  effort: 'No linked effort recorded.',
  workflows: 'No workflow runs recorded yet.',
  revisions: 'No runs in this time frame.',
  runs: 'No runs on this page.',
};

// Each expanded table owns its page. Poll after the last read settles so a slow
// response can neither overlap the next poll nor overwrite a different page.
export function Results({ load, label, children, includeEmpty = false }) {
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    async function read() {
      try {
        const next = await load({ page, size: 10, signal });
        if (signal.aborted) return;
        setResult(next);
        setError(null);
      } catch (failure) {
        if (!signal.aborted) setError(failureMessage(failure));
      } finally {
        if (!signal.aborted) timer = setTimeout(read, 10000);
      }
    }
    read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [load, page, retry]);

  function changePage(next) {
    setResult(null);
    setError(null);
    setPage(next);
  }
  const meta = result?.page;
  return (
    <>
      {error && (
        <div className="imp-actions" role="alert">
          {error} {result && 'Showing the last successful update.'}
          <button onClick={() => setRetry(retry + 1)}>Retry</button>
        </div>
      )}
      {!result && !error && <p role="status">Loading {label}…</p>}
      {result && (
        <>
          <div className="imp-heading">
            <small>
              Updated <time dateTime={result.asOf}>{localTime(result.asOf)}</time>
            </small>
            {(page > 0 || meta.hasNextPage) && (
              <nav className="imp-actions" aria-label={label + ' pages'}>
                <button disabled={page === 0} onClick={() => changePage(page - 1)}>
                  Previous {label}
                </button>
                <small>
                  {meta.currentPage + 1} / {meta.totalPages}
                </small>
                <button disabled={!meta.hasNextPage} onClick={() => changePage(page + 1)}>
                  Next {label}
                </button>
              </nav>
            )}
          </div>
          {result.data.length || includeEmpty ? (
            children(result.data, result.summary)
          ) : (
            <p>{nothingFound[label]}</p>
          )}
        </>
      )}
    </>
  );
}

export function RunTable({ runs }) {
  const [selected, setSelected] = useState(null);
  const [quality, setQuality] = useState(null);
  return (
    <div className="imp-table perf-runs">
      <table aria-label="Run evidence">
        <thead>
          <tr>
            {[
              'Run · updated',
              'Outcome window',
              'Timing window',
              'Status',
              'Quality',
              'Active',
              'Owner wait',
              'Loops',
            ].map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <React.Fragment key={run.id}>
              <tr>
                <td>
                  <code>{run.id}</code>
                  <small>{localTime(run.updatedAt)}</small>
                  <button aria-expanded={selected === run.id} aria-label={'Crew effort for ' + run.id}
                    onClick={() => setSelected(selected === run.id ? null : run.id)}>
                    {selected === run.id ? 'Hide Crew effort' : 'Crew effort'}
                  </button>
                  <div>
                    <QualityButton open={quality === run.id} runId={run.id}
                      onToggle={() => setQuality(quality === run.id ? null : run.id)} />
                  </div>
                  {run.issue && <span className="perf-issue">{run.issue}</span>}
                </td>
                <td>{run.window}</td>
                <td>{run.timingWindow}</td>
                <td>
                  {run.status.replaceAll('_', ' ')}
                  {run.stopReason && <small>{run.stopReason.replaceAll('_', ' ')}</small>}
                  {run.reportDelivered && <small>Report delivered</small>}
                </td>
                <td>
                  {run.quality}
                  {run.findings > 0 && (
                    <small>
                      {run.findings} high or critical {run.findings === 1 ? 'finding' : 'findings'}
                    </small>
                  )}
                  {run.exceptions.map(({ id, label, kind, state }) => (
                    <small className="perf-exception" key={id} title={id}>
                      {categoryLabel(state)} · {categoryLabel(kind)} · {label}
                    </small>
                  ))}
                </td>
                <td>{duration(run.activeMs)}</td>
                <td>{duration(run.waitMs)}</td>
                <td>{run.loops}</td>
              </tr>
              {quality === run.id && (
                <tr>
                  <td colSpan={8}>
                    <div className="perf-run-effort">
                      <QualityDetails Results={Results} workflowRunId={run.id} />
                    </div>
                  </td>
                </tr>
              )}
              {selected === run.id && (
                <tr>
                  <td colSpan={8}>
                    <div className="perf-run-effort">
                      <CrewEffortDetails Results={Results} scope="workflowRunId" runId={run.id} />
                    </div>
                  </td>
                </tr>
              )}
            </React.Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Card({ card }) {
  const [open, setOpen] = useState(false);
  const [compare, setCompare] = useState(false);
  const [quality, setQuality] = useState(false);
  const heading = useId();
  const { workflowId, revision, purpose } = card;
  const load = useCallback(
    (options) => performanceRuns({ workflowId, revision, purpose, ...options }),
    [workflowId, revision, purpose],
  );
  const Chevron = open ? ChevronUp : ChevronDown;
  const reports = card.mode === 'report' || card.mode === 'replay';
  return (
    <section aria-labelledby={heading} className="perf-card" data-level={card.level}>
      <header className="imp-heading">
        <div className="imp-actions">
          <h3 id={heading}>{card.name}</h3>
          <small>
            Revision {revision} · {purpose === 'eval' ? 'Evaluation' : 'Work'}
          </small>
          <small>{card.currentRevision ? 'Current' : 'Historical'}</small>
        </div>
        <strong className="perf-level">{levels[card.level]}</strong>
      </header>
      <div>
        <strong>{card.reason}</strong>
        <p>{card.action}</p>
      </div>
      {reports && (
        <div>
          {card.mode === 'replay' && <p>A replay can deliver its report before the run is stopped.</p>}
          {card.mode === 'report' && (
            <p>{card.findings} high or critical findings across reports. The same finding can repeat.</p>
          )}
        </div>
      )}
      {(card.openExceptions > 0 || card.resolvedExceptions > 0) && (
        <p>
          Exceptions · {card.openExceptions} open · {card.resolvedExceptions} resolved
        </p>
      )}
      {card.incidents.length > 0 && (
        <ul className="perf-incidents" aria-label="Run issues">
          {card.incidents.map(({ runId, step, reason, action, live, cause }) => (
            <li key={JSON.stringify([runId, step, reason])}>
              <small>
                {live ? 'Live' : 'Recorded'} · {categoryLabel(cause)} · {step} · Run <code>{runId}</code>
              </small>
              <strong>{reason}</strong>
              <p>{action}</p>
            </li>
          ))}
        </ul>
      )}
      <details className="perf-policy">
        <summary>Revision comparison · {card.kaizen.verdict}</summary>
        <p>{card.kaizen.assessment}</p>
        <p>{card.kaizen.followUp}</p>
        <p>{card.kaizen.hypothesis}</p>
        <p>{card.kaizen.target}</p>
      </details>
      <dl className="perf-metrics">
        <div>
          <dt>{card.mode === 'replay' ? 'Replay reports' : 'Completed'}</dt>
          <dd>
            {card.completed} / {card.settled}
          </dd>
          <small>{card.looped} runs with loops</small>
        </div>
        <div>
          <dt>{reports ? 'Verified reports' : 'Verified completions'}</dt>
          <dd>
            {card.verified} / {card.completed}
          </dd>
          <small>
            {card.risks} flagged · {card.unknown} unknown
          </small>
        </div>
        <div>
          <dt>Median active time</dt>
          <dd>{duration(card.medianActiveMs)}</dd>
          <small>Prior median · {duration(card.baselineMs)}</small>
        </div>
        <div>
          <dt>Median owner wait</dt>
          <dd>{duration(card.medianWaitMs)}</dd>
          <small>
            {card.timed} of {card.completed} timed
          </small>
        </div>
      </dl>
      <div className="imp-heading">
        <p>
          {card.total} total · {card.active} active · {card.waiting} waiting · {card.interrupted} interrupted
          · {card.userStops} user stops
        </p>
        <div className="imp-actions">
          <QualityButton open={quality} onToggle={() => setQuality(!quality)} />
          <button className="perf-compare" aria-expanded={compare} onClick={() => setCompare(!compare)}>
            Compare components
            {compare ? <ChevronUp aria-hidden="true" size={15} /> : <ChevronDown aria-hidden="true" size={15} />}
          </button>
          <button aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide runs' : 'Show runs'} <Chevron aria-hidden="true" size={15} />
          </button>
        </div>
      </div>
      {quality && (
        <QualityDetails Results={Results} workflowId={workflowId} revision={revision} purpose={purpose} />
      )}
      {compare && <ComponentPerformance card={card} Results={Results} />}
      {open && (
        <Results load={load} label="runs">
          {(runs) => <RunTable runs={runs} />}
        </Results>
      )}
    </section>
  );
}

export default function WorkflowPerformance({ workflows }) {
  const [crew, setCrew] = useState(false);
  const [workflowId, setWorkflowId] = useState('');
  const [purpose, setPurpose] = useState('work');
  const [scope, setScope] = useState('current');
  const [level, setLevel] = useState('');
  const load = useCallback(
    (options) => performanceCards({ ...options, workflowId, purpose, level, scope }),
    [workflowId, purpose, level, scope],
  );
  const workflowView = (
    <>
        <header>
          <p>
            Select Compare components on a revision to compare runs, steps, agents, crews and teams.
            Open Crew for local diagnostics. Refreshes every 10 seconds.
          </p>
          <p>
            Current view includes older revisions with live issues. Choose Evaluation under Purpose for
            replays.
          </p>
          <p>
            Completion covers the latest 10 completed runs, errors or non-user stops by update time. Medians
            use the latest 5 timed completions in that window. The prior median uses the preceding 5 timed
            completions.
          </p>
        </header>
        <details className="perf-policy">
          <summary>How the signals work</summary>
          <p>
            When checks left for you are the only issue, the signal is “{levels.deferred}”. Those completions
            stay flagged and unverified. Other quality risks or a completion rate below 80% across at least 5
            settled runs trigger “Action needed”.
          </p>
          <p>
            Verified delivery requires a final decision for the latest snapshot. Missing verification stays
            unknown unless the workflow required it. Accepted limits with only owner checks or baseline
            exceptions count as deferred. Confirmed escapes remain risks.
          </p>
          <p>
            Reviews are assessed on report delivery and evidence consistency. High or critical findings belong
            to the reviewed work. Replay completion counts submitted reports. For other evaluations, execution
            and verification are measured separately from the evaluation rubric.
          </p>
          <p>
            Watch for a 50% rise in median active time, a live run at twice the median, or median owner wait
            longer than execution. Each timing window needs 5 measured completions.
          </p>
          <p>
            Without a usable timing baseline, a run raises a warning after 2 hours of active time. Check a
            step after 3 consecutive attempts or 2 errors on the same step in the last 5 settled outcomes.
            Screen stalls and reports of no progress also trigger warnings.
          </p>
          <p>
            Errors, non-user stops, interruptions, pending decisions and two user stops in the latest five
            runs also warrant review. Check repeated attempts for progress before intervening.
          </p>
        </details>
        <div className="imp-filters">
          <label>
            Workflow
            <select value={workflowId} onChange={(e) => setWorkflowId(e.target.value)}>
              <option value="">All workflows</option>
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Revisions
            <select value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="current">Current + live issues</option>
              <option value="history">History</option>
              <option value="">All revisions</option>
            </select>
          </label>
          <label>
            Purpose
            <select value={purpose} onChange={(e) => setPurpose(e.target.value)}>
              <option value="">All runs</option>
              <option value="work">Work</option>
              <option value="eval">Evaluation</option>
            </select>
          </label>
          <label>
            Attention
            <select value={level} onChange={(e) => setLevel(e.target.value)}>
              <option value="">All signals</option>
              {Object.entries(levels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <ObjectivePerformance Results={Results} workflowId={workflowId} purpose={purpose} />
        <Results key={[workflowId, purpose, level, scope].join('/')} load={load} label="workflows">
          {(cards) =>
            cards.map((card) => (
              <Card key={[card.workflowId, card.revision, card.purpose].join('/')} card={card} />
            ))
          }
        </Results>
    </>
  );
  return (
    <div className="imp-page">
      <div className="imp-inner perf-inner">
        <header className="imp-heading">
          <h2>{crew ? 'Crew performance' : 'Workflow performance'}</h2>
          <nav className="workflow-views" aria-label="Performance views">
            <button aria-pressed={!crew} onClick={() => setCrew(false)}>Workflows</button>
            <button aria-pressed={crew} onClick={() => setCrew(true)}>Crew</button>
          </nav>
        </header>
        {crew ? <CrewPerformance Results={Results} /> : workflowView}
      </div>
    </div>
  );
}
