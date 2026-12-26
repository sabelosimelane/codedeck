import React, { useCallback, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { validateCrewEffortPage, validateCrewPerformancePage } from '../../../../../shared/crew-performance.mjs';
import { qualityDimensions, validateQualityPage } from '../../../../../shared/crew-quality.mjs';
import { Assignment, cost, qualityGroups, QualityReport } from './CrewQuality';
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
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <>
      <div className="imp-heading">
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          Crew effort <Chevron aria-hidden="true" size={15} />
        </button>
      </div>
      {open && <CrewEffortDetails Results={Results} scope={scope} runId={runId} />}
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

export function QualityButton({ open, onToggle, runId }) {
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <button aria-label={runId ? 'First-pass quality for ' + runId : undefined}
      aria-expanded={open} onClick={onToggle}>
      First-pass quality <Chevron aria-hidden="true" size={15} />
    </button>
  );
}

function matchesCrew(row, crewRunId) {
  if (row.source === 'work') return row.original.crewRunId === crewRunId;
  if (row.source === 'internal') {
    const fix = row.repair;
    if (!fix) return false;
    const local = fix.crewRunId === crewRunId;
    const origins = row.original ? [row.original, ...row.additionalOriginals] : [];
    if (local && origins.every(person => person.crewRunId === crewRunId)) return true;
    // The workflow can link a local repair to earlier boards. A saved review
    // also makes the repair visible on the boards named as sources.
    return row.workflowRunId !== null && row.link === 'explicit'
      && row.id === fix.crewRunId + '/' + fix.pieceId
      && (local || (row.reviewed && origins.some(person => person.crewRunId === crewRunId)));
  }
  // A verifier issue belongs to the board doing its explicit follow-ups.
  // Its source can be on a prior board or still awaiting a decision.
  if (row.source === 'verifier' && row.followUps?.length) {
    return (!row.repair || row.repair.crewRunId === crewRunId)
      && row.followUps.every(({ piece }) => piece.crewRunId === crewRunId);
  }
  if (row.source === 'verifier' && !row.original) return false;
  return (!row.original || row.original.crewRunId === crewRunId)
    && row.additionalOriginals.every(person => person.crewRunId === crewRunId);
}

export function QualityDetails({ Results, crewRunId, workflowRunId, workflowId, revision, purpose }) {
  const [source, setSource] = useState('');
  const [generation, setGeneration] = useState(0);
  const [saved, setSaved] = useState(false);
  const grouped = qualityDimensions.includes(source);
  const label = grouped ? 'groups' : source === 'work' ? 'originals' : 'repairs';
  function refresh(didSave) {
    setSaved(didSave);
    setGeneration(previous => previous + 1);
  }
  const load = useCallback(async ({ page, size, signal }) => {
    const scope = crewRunId ? { crewRunId } : workflowRunId ? { workflowRunId } : { workflowId, revision, purpose };
    const params = { page, size, sort: 'createdAt,desc', ...scope };
    if (source) params.source = source;
    const body = await request('/quality', params, signal);
    let result;
    try {
      result = validateQualityPage(body);
    } catch (error) {
      // Keep contract errors distinct from network TypeErrors in Results.
      throw new Error(error.message, { cause: error });
    }
    if (result.source !== (source || null)) throw new Error('Quality evidence has a different source');
    // Group rows are scoped by the query and can combine multiple runs.
    if (!grouped && result.data.some(row => (workflowRunId && row.workflowRunId !== workflowRunId)
      || (crewRunId && !matchesCrew(row, crewRunId)))) {
      throw new Error('Repair evidence belongs to a different run');
    }
    return result;
  }, [crewRunId, workflowRunId, workflowId, revision, purpose, source, grouped]);
  return (
    <section className="perf-quality" aria-label="First-pass quality">
      <div className="imp-heading">
        <h4>{crewRunId ? 'Crew run' : workflowId ? 'Latest 10 settled runs' : 'Workflow run'}</h4>
        <label>
          Show evidence{' '}
          <select value={source} onChange={event => { setSaved(false); setSource(event.target.value); }}>
            <option value="">All repairs</option>
            <option value="pending">Pending review</option>
            <option value="internal">Internal Crew repairs</option>
            <option value="verifier">Verifier requests</option>
            <option value="work">Original work</option>
            <optgroup label="Quality by">
              {qualityDimensions.map(value => (
                <option key={value} value={value}>{qualityGroups[value]}</option>
              ))}
            </optgroup>
          </select>
        </label>
      </div>
      {saved && <small role="status">Review saved.</small>}
      <Results key={source + generation} label={label} load={load} includeEmpty>
        {(rows, summary) => (
          <QualityReport rows={rows} summary={summary} local={!!crewRunId} source={source} onRefresh={refresh} />
        )}
      </Results>
    </section>
  );
}

function Run({ run, Results }) {
  const [quality, setQuality] = useState(false);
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
      <div className="imp-heading">
        <QualityButton open={quality} onToggle={() => setQuality(!quality)} />
      </div>
      {quality && <QualityDetails Results={Results} crewRunId={run.id} />}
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
