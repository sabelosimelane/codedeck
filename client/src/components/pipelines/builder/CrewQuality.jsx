import React from 'react';
import { duration } from './ImprovementProposal';

export const cost = (usd) => usd > 0 && usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2);

export function Assignment({ type, id, name, revision }) {
  if (id === null) return <span>{type === 'Agent' ? 'Agent unknown' : 'No ' + type.toLowerCase() + ' recorded'}</span>;
  return <span title={id}>{name ?? type + ' ' + id.slice(0, 8)} · r{revision}</span>;
}

function Identity({ person }) {
  return (
    <>
      {person.pieceId && <strong>{person.pieceId}</strong>}
      {person.crewRunId && <small title={person.crewRunId}>Crew {person.crewRunId.slice(0, 8)} · round {person.round}</small>}
      {person.memberId && <span>{[person.memberId, person.provider, person.model].filter(Boolean).join(' · ')}</span>}
      <span>
        {person.agentName && 'Agent '}
        <Assignment type="Agent" id={person.agentId} name={person.agentName} revision={person.agentRevision} />
      </span>
      <span>
        {person.teamName && 'Team '}
        <Assignment type="Team" id={person.teamId} name={person.teamName} revision={person.teamRevision} />
      </span>
      {person.stepIndex !== null && <small>Step {person.stepIndex + 1} · {person.attempt === null ? 'multiple attempts' : 'attempt ' + person.attempt}</small>}
    </>
  );
}

const links = {
  explicit: 'Recorded link',
  path: 'Inferred from path',
  step: 'Inferred from step',
  ambiguous: 'Multiple possible originals',
  unknown: 'Original unknown',
};

function RepairTable({ rows }) {
  return (
    <div className="imp-table perf-comparison perf-repairs" tabIndex={0} role="region" aria-label="Repair details">
      <table aria-label="Repair attribution">
        <thead>
          <tr>
            {['Repair', 'Original work', 'Repaired by', 'Requested by', 'Rework effort']
              .map(label => <th scope="col" key={label}>{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.id}>
              <th scope="row">
                <strong>{row.source === 'internal' ? 'Internal' : 'Verifier'}</strong>
                {row.checkId && <span>{row.checkId}</span>}
                {row.source === 'verifier' && <small>{row.impact ?? 'Unclassified'}</small>}
                {row.workflowRunId && <small title={row.workflowRunId}>Run {row.workflowRunId.slice(0, 8)}</small>}
                {row.createdAt && <small><time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time></small>}
              </th>
              <td>
                {row.original && <Identity person={row.original} />}
                {row.additionalOriginals.map(person => (
                  <Identity key={person.crewRunId + '/' + person.pieceId} person={person} />
                ))}
                <small>{links[row.link]}</small>
              </td>
              <td>{row.repair ? <Identity person={row.repair} /> : 'No linked repair'}</td>
              <td>{row.requestedBy ? <Identity person={row.requestedBy} /> : 'Unknown'}</td>
              <td>{duration(row.effortMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function rate(n, total) {
  if (!total) return 'Unavailable';
  const percent = (n / total) * 100;
  if (n && percent < 0.1) return '<0.1%';
  if (n < total && percent > 99.9) return '>99.9%';
  return Number(percent.toFixed(1)) + '%';
}

export function QualityReport({ rows, summary: s, local, revision }) {
  const repairs = s.internalRepairs + s.verifierRequests;
  const linked = repairs - s.unknownOrigins;
  return (
    <>
      <div className="imp-heading">
        <h4>{local ? 'Internal repairs only' : revision ? 'Latest 10 settled runs' : 'Workflow run'}</h4>
        <div className="imp-actions">
          <span>{s.internalRepairs} internal repair{s.internalRepairs === 1 ? '' : 's'}</span>
          {!local && <span>{s.verifierRequests} verifier request{s.verifierRequests === 1 ? '' : 's'}</span>}
        </div>
      </div>
      <dl className="perf-metrics">
        <div>
          <dt>First-pass yield</dt>
          <dd>{rate(s.firstPass, s.originals)}</dd>
          <small>{s.firstPass} / {s.originals} without a linked repair</small>
        </div>
        <div>
          <dt>Internal repair rate</dt>
          <dd>{rate(s.internalAffected, s.originals)}</dd>
          <small>{s.internalAffected} / {s.originals} originals affected</small>
        </div>
        {!local && (
          <div>
            <dt>Escaped defect rate</dt>
            <dd>{rate(s.escaped, s.originals)}</dd>
            <small>{s.escaped} / {s.originals} with product defects in Verify</small>
          </div>
        )}
        <div>
          <dt>Rework effort</dt>
          <dd>{duration(s.measuredRepairs ? s.repairMs : null)}</dd>
          <small>{s.measuredRepairs} / {s.repairPieces} repair pieces timed</small>
        </div>
        {!local && (
          <div>
            <dt>Cost per verified outcome</dt>
            <dd>{s.costPerVerifiedUsd === null ? 'Unavailable' : cost(s.costPerVerifiedUsd)}</dd>
            <small>{s.verified} / {s.runs} verified</small>
          </div>
        )}
        <div>
          <dt>Repair attribution</dt>
          <dd>{rate(linked, repairs)}</dd>
          <small>{linked} / {repairs} linked to an original</small>
          <small>Includes inferred matches</small>
        </div>
      </dl>
      <div>
        {!s.originals && <p>No original pieces measured.</p>}
        {s.unknownOrigins > 0 && <p className="perf-issue">{s.unknownOrigins} repair{s.unknownOrigins === 1 ? '' : 's'} without a clear origin. Rates may understate rework.</p>}
        {local ? (
          <p>Open the workflow run to include verifier requests and cost per verified outcome.</p>
        ) : (
          <>
            <p>Rates count distinct merged originals and remain provisional until Verify finishes. An original can have both kinds of repair. Path and step matches are inferred. Step matches are excluded from piece rates.</p>
            <p>
              {s.costUsd === null ? 'Crew cost unreported' : cost(s.costUsd) + ' reported Crew spend'}
              {' · '}<span>{s.costTurns} / {s.closed} turns priced · {s.unresolved} unresolved</span>
            </p>
            <small>Cost includes local Crew spend on failed runs. It requires complete cost coverage and a verified outcome.</small>
          </>
        )}
      </div>
      {rows.length ? <RepairTable rows={rows} /> : <p>No recorded repairs.</p>}
    </>
  );
}
