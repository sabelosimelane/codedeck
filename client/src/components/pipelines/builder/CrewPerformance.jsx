import React, { useCallback, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { validateCrewEffortPage, validateCrewPerformancePage } from '../../../../../shared/crew-performance.mjs';
import { validateCrewQualityPage } from '../../../../../shared/crew-quality.mjs';
import { duration } from './ImprovementProposal';

async function request(path, params, signal) {
  const response = await fetch('/api/crew-performance' + path + '?' + new URLSearchParams(params), { signal });
  const body = await response.json();
  if (!response.ok) {
    if (typeof body?.detail !== 'string' || !body.detail.trim()) {
      throw new Error('Invalid Crew performance error response (' + response.status + ')');
    }
    throw new Error(body.detail);
  }
  return body;
}

async function loadRuns({ page, size, signal }) {
  return validateCrewPerformancePage(await request('', { page, size }, signal));
}

const count = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
const cost = (usd) => usd > 0 && usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2);
const share = (part, total) => {
  if (total === 0) return 'No measured effort';
  const value = (100 * part) / total;
  return (value > 0 && value < 0.1 ? '<0.1' : Number(value.toFixed(1))) + '% of effort';
};

function Usage({ run }) {
  return (
    <>
      <span>{run.tokens === null ? 'Tokens unreported'
        : run.tokens.toLocaleString() + ' tokens · ' + run.tokenTurns + '/' + run.closed + ' turns'}</span>
      <span>{run.costUsd === null ? 'Cost unreported'
        : cost(run.costUsd) + ' · ' + run.costTurns + '/' + run.closed + ' turns'}</span>
    </>
  );
}

function Assignment({ type, id, name, revision }) {
  if (id === null) return <span>{type === 'Agent' ? 'Agent unknown' : 'No ' + type.toLowerCase() + ' recorded'}</span>;
  return <span title={id}>{name ?? type + ' ' + id.slice(0, 8)} · r{revision}</span>;
}

function MemberRow({ row }) {
  return (
    <tr>
      <th scope="row">
        <strong>{row.memberId}</strong>
        <small>Round {row.round}</small>
        <small>{row.model === null ? 'No model recorded'
          : [row.provider, row.model, row.effort ?? 'effort unreported'].join(' · ')}</small>
      </th>
      <td>{duration(row.effortMs)}</td>
      <td>{duration(row.errorMs)}<small>{share(row.errorMs, row.effortMs)}</small></td>
      <td>
        <span>{row.closed} closed · {row.unresolved} unresolved</span>
        <small>{row.failed} failed · {row.timedOut} timed out</small>
        <small>{row.stopped} stopped · {count(row.limited, 'usage limit')}</small>
      </td>
      <td><Usage run={row} /></td>
      <td>
        <span title={row.crewRunId}>Crew {row.crewRunId.slice(0, 8)}</span>
        {row.workflowRunId === null ? <small>Workflow unlinked</small> : (
          <>
            <small title={row.workflowRunId}>Workflow {row.workflowRunId.slice(0, 8)}</small>
            <small>Step {row.stepIndex + 1} · attempt {row.attempt}</small>
          </>
        )}
      </td>
      <td>
        <Assignment type="Agent" id={row.agentId} name={row.agentName} revision={row.agentRevision} />
        <Assignment type="Team" id={row.teamId} name={row.teamName} revision={row.teamRevision} />
      </td>
      <td>
        <Assignment type="Origin team" id={row.originTeamId} name={row.originTeamName} revision={row.originTeamRevision} />
      </td>
    </tr>
  );
}

// One member can be reconfigured or assigned to another attempt during the same round.
const memberKey = (row) => JSON.stringify([
  row.crewRunId, row.round, row.memberId, row.workflowRunId, row.stepIndex, row.attempt,
  row.provider, row.model, row.effort,
]);

export function CrewEffort({ Results, scope, runId }) {
  const [view, setView] = useState(null);
  function toggle(key, label) {
    const open = view === key;
    const Chevron = open ? ChevronUp : ChevronDown;
    return (
      <button aria-expanded={open} onClick={() => setView(open ? null : key)}>
        {label} <Chevron aria-hidden="true" size={15} />
      </button>
    );
  }
  return (
    <>
      <div className="imp-actions">
        {toggle('effort', 'Crew effort')}
        {toggle('quality', 'First-pass quality')}
      </div>
      {view === 'effort' && <CrewEffortDetails Results={Results} scope={scope} runId={runId} />}
      {view === 'quality' && <CrewQualityDetails Results={Results} scope={scope} runId={runId} />}
    </>
  );
}

export function CrewEffortDetails({ Results, scope, runId }) {
  const load = useCallback(async ({ page, size, signal }) => {
    const params = { page, size, sort: 'errorMs,desc', [scope]: runId };
    const result = validateCrewEffortPage(await request('/effort', params, signal));
    if (result.data.some((row) => row[scope] !== runId)) throw new Error('Crew effort belongs to a different run');
    return result;
  }, [scope, runId]);
  return (
    <>
      <p>
        Members by round, attempt and model, ordered by time in failed or timed-out turns.
        Only closed turns contribute time and usage. These outcomes alone cannot establish
        how much work was lost or who caused a failure.
      </p>
      <Results label="effort" load={load}>
        {(rows) => (
          <div className="imp-table perf-comparison perf-effort" tabIndex={0} role="region"
            aria-label="Member effort by round">
            <table aria-label="Crew member effort">
              <thead>
                <tr>
                  {['Member', 'Effort', 'Failed or timed out', 'Turns', 'Reported usage', 'Runs',
                    'Assigned agent / team', 'Workflow origin team']
                    .map((label) => <th key={label} scope="col">{label}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => <MemberRow key={memberKey(row)} row={row} />)}
              </tbody>
            </table>
          </div>
        )}
      </Results>
    </>
  );
}

function qualitySummary({ originals, affected, internal, verifier, unlinked, repairMs, measured }) {
  return (
    <>
      <dl className="perf-metrics">
        <div>
          <dt>Original pieces without linked repairs</dt>
          <dd>{originals ? (originals - affected) + ' / ' + originals : 'No original pieces'}</dd>
          <small>Provisional until verified</small>
        </div>
        <div><dt>Internal Crew repairs</dt><dd>{internal}</dd></div>
        <div><dt>Verifier requests</dt><dd>{verifier}</dd></div>
        <div>
          <dt>Crew repair effort</dt>
          <dd>{measured ? duration(repairMs) : 'Unavailable'}</dd>
          <small>{measured} of {internal} repairs timed</small>
        </div>
      </dl>
      {unlinked > 0 && (
        <p className="perf-issue">{count(unlinked, 'repair')} without a unique link. First-pass results may be overstated.</p>
      )}
    </>
  );
}

const matchLabel = {
  explicit: 'Explicit link', path: 'Path match', assignment: 'Assignment only',
  ambiguous: 'Multiple candidates', unknown: 'Unknown origin', original: 'Original',
};

function OriginalWork({ origin }) {
  if (!origin) return <td colSpan={3}>Unattributed</td>;
  const { pieceId, memberId, round, provider, model, effort, workflowRunId, crewRunId } = origin;
  return (
    <>
      <td>
        {pieceId && <span>{pieceId} · {memberId ?? 'Member unknown'}</span>}
        {round !== null && <small>Round {round}</small>}
        {model && <small>{[provider, model, effort].filter(Boolean).join(' · ')}</small>}
        {crewRunId && <small title={crewRunId}>Crew {crewRunId.slice(0, 8)}</small>}
        {workflowRunId && <small title={workflowRunId}>Workflow {workflowRunId.slice(0, 8)}</small>}
        {origin.stepIndex !== null && <small>Step {origin.stepIndex + 1} · {origin.attempt === null ? 'multiple attempts' : 'attempt ' + origin.attempt}</small>}
      </td>
      <td><Assignment type="Agent" id={origin.agentId} name={origin.agentName} revision={origin.agentRevision} /></td>
      <td><Assignment type="Team" id={origin.teamId} name={origin.teamName} revision={origin.teamRevision} /></td>
    </>
  );
}

function QualityRows({ rows, work }) {
  return (
    <div className="imp-table perf-comparison perf-effort" tabIndex={0} role="region" aria-label="First-pass evidence">
      <table aria-label={work ? 'Original work' : 'Repair attribution'}>
        <thead>
          <tr>
            {[work ? 'Linked repairs' : 'Repair', 'Original work', 'Original agent', 'Original team']
              .map((label) => <th key={label} scope="col">{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <th scope="row">
                {work ? <strong>{row.internal} Crew · {row.verifier} Verify</strong> : (
                  <>
                    <strong>{row.source === 'internal' ? 'Crew' : 'Verify'} · {row.reference}</strong>
                    {row.stepIndex !== null && <small>Step {row.stepIndex + 1} · attempt {row.attempt}</small>}
                    {row.source === 'internal' && <small>{duration(row.effortMs)}</small>}
                    <small>{matchLabel[row.match]}</small>
                  </>
                )}
              </th>
              <OriginalWork origin={row.origin} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CrewQualityDetails({ Results, scope, runId }) {
  const [source, setSource] = useState('');
  const load = useCallback(async ({ page, size, signal }) => {
    const params = { page, size, [scope]: runId };
    if (source) params.source = source;
    const result = validateCrewQualityPage(await request('/quality', params, signal));
    if (result[scope] !== runId) throw new Error('Quality evidence belongs to a different run');
    if (result.data.some((row) => source ? row.source !== source : row.source === 'work')) {
      throw new Error('Quality evidence has a different source');
    }
    return result;
  }, [scope, runId, source]);
  return (
    <>
      <div className="imp-heading">
        <h4>First-pass quality</h4>
        <label>
          Show evidence{' '}
          <select value={source} onChange={(event) => setSource(event.target.value)}>
            <option value="">All repairs</option>
            <option value="internal">Internal Crew repairs</option>
            <option value="verifier">Verifier requests</option>
            <option value="work">Original work</option>
          </select>
        </label>
      </div>
      <p>
        Totals cover the whole run. A repair linked to multiple pieces appears once per original and counts
        once in the totals. A shared path or assignment alone cannot establish who caused a defect.
      </p>
      <Results key={source} load={load} label="quality" renderSummary={qualitySummary}>
        {(rows) => <QualityRows rows={rows} work={source === 'work'} />}
      </Results>
    </>
  );
}

function Run({ run, Results }) {
  const phase = run.phase ?? 'Run ' + run.id.slice(0, 8);
  return (
    <section className="perf-card" aria-label={phase}>
      <header className="imp-heading">
        <div>
          <h3>{phase}</h3>
          <small>
            <code title={run.id}>{run.id.slice(0, 8)}</code> ·{' '}
            <time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString()}</time> ·{' '}
            {run.staffing === 'self' ? 'Agents decide' : 'Fixed team'} · {count(run.rounds, 'round')}
          </small>
        </div>
        <strong className="perf-level">{run.status}</strong>
      </header>
      <dl className="perf-metrics">
        <div>
          <dt>Pieces merged</dt>
          <dd>{run.merged} / {run.pieces}</dd>
          <small>Across all rounds</small>
        </div>
        <div>
          <dt>Active time</dt>
          <dd>{duration(run.activeMs)}</dd>
          <small>{duration(run.parallelMs)} parallel · peak {run.peak}</small>
        </div>
        <div>
          <dt>Agent effort</dt>
          <dd>{duration(run.effortMs)}</dd>
          <small>Summed across agents</small>
        </div>
        <div>
          <dt>Failed or timed out</dt>
          <dd className={run.errorMs > 0 ? 'perf-issue' : undefined}>{duration(run.errorMs)}</dd>
          <small>{share(run.errorMs, run.effortMs)}</small>
        </div>
      </dl>
      <dl className="perf-evidence">
        <dt>Turns</dt>
        <dd>
          <span>{run.closed} closed · {run.unresolved} unresolved</span>
          <span>{run.failed} failed</span>
          <span>{run.timedOut} timed out</span>
          <span>{run.stopped} stopped</span>
          <span>{count(run.limited, 'usage limit')}</span>
        </dd>
        <dt>Checks &amp; rework</dt>
        <dd>
          <span>{count(run.checkFailures, 'failed check')}</span>
          <span>{count(run.repairs, 'repair piece')}</span>
          <span>{count(run.releases, 'release')}</span>
          <span>{count(run.conflicts, 'conflict')}</span>
          <span>{count(run.reopenings, 'reopening')}</span>
          <span>{count(run.finishRefusals, 'finish refusal')}</span>
        </dd>
        <dt>Reported usage</dt>
        <dd>
          <Usage run={run} />
        </dd>
      </dl>
      <CrewEffort Results={Results} scope="crewRunId" runId={run.id} />
    </section>
  );
}

export default function CrewPerformance({ Results }) {
  return (
    <>
      <p>
        Local runs across all rounds, newest first. Each title shows the latest phase.
        Unresolved turns may be active or interrupted and are excluded from timing and usage.
        Refreshes every 10 seconds.
      </p>
      <details className="perf-policy">
        <summary>How to read the numbers</summary>
        <p>
          Active time counts overlapping turns once. Agent effort adds every closed turn, including
          the reporter. Parallel time counts periods with at least two developers working together.
          Peak counts simultaneous developers. Both exclude the reporter.
        </p>
        <p>
          Failed and timed-out turns may still produce useful work. Their share of effort highlights
          possible waste. Stops and usage limits are separate. Check failures and rework can overlap.
        </p>
        <p>
          Pieces include repairs and exclude planning splits. Merges alone cannot establish delivery quality
          or speedup. Compare similar work with a single developer and check the workflow’s Verify results.
          Usage totals cover only the indicated closed turns with reported cost or both token counts.
        </p>
      </details>
      <Results load={loadRuns} label="Crew runs">
        {(runs) => runs.map((run) => <Run key={run.id} run={run} Results={Results} />)}
      </Results>
    </>
  );
}
