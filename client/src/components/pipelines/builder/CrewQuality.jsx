import React, { useState } from 'react';
import { duration as shortDuration } from './ImprovementProposal';
import CrewRepairReview, { reviewLabel, title } from './CrewRepairReview';

function duration(ms) {
  if (ms === null) return shortDuration(ms);
  const seconds = Math.round(ms / 1000);
  if (seconds < 3600) return shortDuration(ms);
  return Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm ' + seconds % 60 + 's';
}

export const cost = (usd) => usd > 0 && usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2);

export function Assignment({ type, id, name, revision }) {
  if (id === null) return <span>{type === 'Agent' ? 'Agent unknown' : 'No ' + type.toLowerCase() + ' recorded'}</span>;
  return <span title={id}>{name ?? type + ' ' + id.slice(0, 8)} · r{revision}</span>;
}

function Piece({ person }) {
  return (
    <>
      {person.pieceId && <strong>{person.pieceId}</strong>}
      {person.crewRunId && <small title={person.crewRunId}>Crew {person.crewRunId.slice(0, 8)} · round {person.round}</small>}
      {person.memberId && <span>{[person.memberId, person.provider, person.model].filter(Boolean).join(' · ')}</span>}
      {person.pieceId && !person.memberId && <span>Member unknown</span>}
      {person.stepIndex !== null && <small>Step {person.stepIndex + 1} · {person.attempt === null ? 'multiple attempts' : 'attempt ' + person.attempt}</small>}
    </>
  );
}

function Team({ person }) {
  const override = person.assignmentSource === 'override';
  return (
    <>
      {override ? <span>Individual override</span> : (
        <span>
          {person.teamName && 'Team '}
          <Assignment type="Team" id={person.teamId} name={person.teamName} revision={person.teamRevision} />
        </span>
      )}
      {!override && person.assignmentSource && <small>Assignment · {person.assignmentSource}</small>}
      {person.originTeamName && <small>Workflow team · {person.originTeamName} · r{person.originTeamRevision}</small>}
    </>
  );
}

function Identity({ person }) {
  return (
    <>
      <Piece person={person} />
      <span>
        {person.agentName && 'Agent '}
        <Assignment type="Agent" id={person.agentId} name={person.agentName} revision={person.agentRevision} />
      </span>
      <Team person={person} />
    </>
  );
}

const links = {
  explicit: 'Recorded link',
  path: 'Inferred from path',
  unit: 'Inferred from covered unit',
  step: 'Inferred from step',
  ambiguous: 'Multiple possible originals',
  unknown: 'Original unknown',
};

function EvidenceTable({ title, columns, children }) {
  return (
    <div className="imp-table perf-comparison perf-repairs" tabIndex={0} role="region" aria-label="First-pass evidence">
      <table aria-label={title}>
        <thead>
          <tr>{columns.map(label => <th scope="col" key={label}>{label}</th>)}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function RunDetails({ row }) {
  return (
    <>
      {row.workflowRunId && <small title={row.workflowRunId}>Run {row.workflowRunId.slice(0, 8)}</small>}
      {row.createdAt && <small><time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time></small>}
    </>
  );
}

function OriginalTable({ rows }) {
  return (
    <EvidenceTable title="Original work" columns={['Linked repairs', 'Original work', 'Original agent', 'Original team']}>
      {rows.map(row => {
        const owner = row.original;
        return (
          <tr key={row.id}>
            <th scope="row">
              <strong>{row.internal} Crew · {row.verifier} Verify</strong>
              <RunDetails row={row} />
            </th>
            <td>
              <Piece person={owner} />
              {row.units.length > 0 && <span>{row.units.join(' · ')}</span>}
              {row.commit && <code title={row.commit}>{row.commit.slice(0, 8)}</code>}
              <code className="perf-piece-ref">{owner.crewRunId + '/' + owner.pieceId}</code>
            </td>
            <td><Assignment type="Agent" id={owner.agentId} name={owner.agentName} revision={owner.agentRevision} /></td>
            <td><Team person={owner} /></td>
          </tr>
        );
      })}
    </EvidenceTable>
  );
}

function linkLabel(row) {
  if (row.originBasis === 'plan') return 'Planning decision';
  if (row.originBasis === 'delivery') return 'Replaced source lines';
  if (row.confidence === 'exception') return 'No original required';
  if (row.confidence === 'confirmed' && row.link === 'step') return 'Confirmed step';
  if (row.confidence === 'confirmed' && row.link === 'path') return 'Confirmed path';
  return links[row.link];
}

const categories = {
  test: 'Test', policy: 'Policy exception', documentation: 'Documentation', scope: 'New scope',
  integration: 'Integration', product: 'Product', evidence: 'Missing evidence', unclassified: 'Unclassified',
};

function Findings({ attribution }) {
  const groups = new Map();
  for (const { category, originalIds } of attribution.findings) {
    // Group only exact matches. The short Crew ID in the display can collide.
    const key = [category, ...originalIds].join(',');
    const count = (groups.get(key)?.count ?? 0) + 1;
    groups.set(key, { category, originalIds, count });
  }
  return (
    <>
      <small>{attribution.method === 'reviewed' ? 'Reviewed evidence' : 'Reporter findings'} · {attribution.coverage}</small>
      {[...groups].map(([key, { category, originalIds, count }]) => {
        const sources = originalIds.map(id => id.slice(0, 8) + '/' + id.split('/')[1]);
        return (
          <small key={key} title={originalIds.join(', ')}>
            {categories[category]} · {sources.join(', ') || 'unassigned'}{count > 1 && ' × ' + count}
          </small>
        );
      })}
    </>
  );
}

function Fixers({ row }) {
  if (row.followUps?.length) {
    return row.followUps.map(({ piece }) => (
      <Identity key={piece.crewRunId + '/' + piece.pieceId} person={piece} />
    ));
  }
  if (!row.repair) return 'No linked repair';
  return (
    <>
      <Identity person={row.repair} />
      {row.source === 'verifier' && <small>Inferred repair by path</small>}
    </>
  );
}

function RepairEffort({ row }) {
  if (!row.followUps?.length) return duration(row.effortMs);
  return row.followUps.map(({ piece, activity, effortMs }) => (
    <React.Fragment key={piece.crewRunId + '/' + piece.pieceId}>
      <strong title={piece.crewRunId}>{piece.crewRunId.slice(0, 8)}/{piece.pieceId}</strong>
      <span>{title(activity)} · {duration(effortMs)}</span>
    </React.Fragment>
  ));
}

function RepairTable({ rows, onReview }) {
  return (
    <EvidenceTable title="Repair attribution"
      columns={['Repair', 'Original work', 'Repaired by', 'Requested by', 'Rework effort']}>
      {rows.map(row => (
        <tr key={row.id}>
          <th scope="row">
            <strong>{row.source === 'internal' ? 'Internal' : 'Verifier'}</strong>
            {row.checkId && <span>{row.checkId}</span>}
            {row.checkIds?.length > 1 && (
              <details>
                <summary>{row.checkIds.length} failed checks</summary>
                {row.checkIds.filter(id => id !== row.checkId).map(id => <small key={id}>{id}</small>)}
              </details>
            )}
            {row.source === 'verifier' && <small>{row.impact ?? 'Unclassified'}</small>}
            <span>{title(row.classification)}</span>
            {row.reviewed && <small>Reviewed · v{row.version}</small>}
            {row.designPause && <small>Design pause · {title(row.designPause)}</small>}
            {row.needsReview && <span className="perf-issue">Pending review</span>}
            <button type="button" aria-label={reviewLabel(row)} onClick={() => onReview(row)}>Review</button>
            <RunDetails row={row} />
          </th>
          <td>
            {row.original && <Identity person={row.original} />}
            {row.additionalOriginals.map(person => (
              <Identity key={person.crewRunId + '/' + person.pieceId} person={person} />
            ))}
            <span>{title(row.confidence)}</span>
            {row.attribution ? <Findings attribution={row.attribution} /> : <small>{linkLabel(row)}</small>}
          </td>
          <td><Fixers row={row} /></td>
          <td>{row.requestedBy ? <Identity person={row.requestedBy} /> : 'Unknown'}</td>
          <td><RepairEffort row={row} /></td>
        </tr>
      ))}
    </EvidenceTable>
  );
}

function rate(n, total, empty = 'Unavailable') {
  if (!total) return empty;
  const percent = (n / total) * 100;
  if (n && percent < 0.1) return '<0.1%';
  if (n < total && percent > 99.9) return '>99.9%';
  return Number(percent.toFixed(1)) + '%';
}

export const qualityGroups = {
  crew: 'Crew', team: 'Executing team', agent: 'Workflow agent', member: 'Crew member', model: 'Model',
};

function Share({ amount, total, time = false, summary = false }) {
  const Value = summary ? 'dd' : 'strong';
  return (
    <>
      <Value>{rate(amount, total, 'N/A')}</Value>
      <small>{time ? duration(amount) : amount} / {time ? duration(total) : total}</small>
    </>
  );
}

function repeatTime(p, verified, local) {
  if (!p.repeatMs && (!p.executions || p.untimed)) return 'N/A';
  if (local) return duration(p.repeatMs);
  return verified ? duration(Math.round(p.repeatMs / verified)) : 'N/A';
}

function Prevention({ summary, local }) {
  const { prevention: p, verified } = summary;
  return (
    <div className="perf-accountability" role="region" aria-label="Repair prevention">
      <div className="imp-heading">
        <strong>Repair prevention</strong>
        {!local && <small>{verified} verified · {p.failed} failed · {p.stopped} stopped</small>}
      </div>
      <dl>
        <div>
          <dt>First repairs reopened</dt>
          <dd>{rate(p.reopened, p.firstRepairs, 'N/A')}</dd>
          <small>{p.firstRepairs ? p.reopened + ' / ' + p.firstRepairs + ' rules repaired again' : 'No first repair proofs'}</small>
        </div>
        <div>
          <dt>{local ? 'Repeat time' : 'Repeat time per verified delivery'}</dt>
          <dd>{repeatTime(p, verified, local)}</dd>
          {!local && p.repeatMs > 0 && <small>{duration(p.repeatMs)} measured across all runs</small>}
          {p.untimed > 0 && <small className="perf-issue">{p.untimed} untimed repeat{p.untimed === 1 ? '' : 's'}</small>}
        </div>
        <div>
          <dt>Focused test time</dt>
          <dd>{p.executions ? p.executions + ' accepted proof' + (p.executions === 1 ? '' : 's') + ' · ' + duration(p.testMs) : 'Unmeasured'}</dd>
        </div>
        <div>
          <dt>Unnecessary design pauses</dt>
          <dd>{rate(p.unnecessaryPauses, p.assessedPauses, 'N/A')}</dd>
          <small>{p.assessedPauses ? p.unnecessaryPauses + ' / ' + p.assessedPauses + ' owner-assessed repairs'
            : 'No owner assessments'}</small>
        </div>
      </dl>
      <small>
        Reopenings require another accepted fix for the same rule after the first passed.
        Repeat time combines confirmed repairs of earlier fixes with timed work on reopened rules. Each fix counts once.
        Test time can overlap that work.
      </small>
    </div>
  );
}

function GroupTable({ rows, source, verified, local }) {
  const label = qualityGroups[source];
  return (
    <>
      <small>
        Performed time goes to the group doing the repair. Linked time goes to the original work.
        These are two views of the same effort. Do not add them.
        Reopenings follow the first fixer. Each group contributes to the same verified delivery total.
      </small>
      <EvidenceTable title={'Quality by ' + label} columns={[
        label, 'First-pass yield', 'First repairs reopened', local ? 'Repeat time' : 'Repeat time / verified delivery', 'Repeat implementation performed', 'Repairs performed / Crew time', 'Linked to originals',
      ]}>
        {rows.map(({ id, label, firstPass, originals, metrics: m, prevention: p }) => (
          <tr key={id}>
            <th scope="row" title={id}>{label}</th>
            <td><Share amount={firstPass} total={originals} /></td>
            <td>
              <strong>{rate(p.reopened, p.firstRepairs, 'N/A')}</strong>
              {p.firstRepairs > 0 && <small>{p.reopened} / {p.firstRepairs} reopened</small>}
            </td>
            <td>
              <strong>{repeatTime(p, verified, local)}</strong>
              {p.executions > 0 && <small>{duration(p.testMs)} focused tests</small>}
              {p.untimed > 0 && <small className="perf-issue">{p.untimed} untimed</small>}
            </td>
            <td><Share amount={m.repeatMs} total={m.implementationMs} time /></td>
            <td><Share amount={m.repairMs} total={m.crewMs} time /></td>
            <td><strong>{duration(m.linkedRepairMs)} linked</strong><small>{duration(m.linkedRepeatMs)} repeat</small></td>
          </tr>
        ))}
      </EvidenceTable>
    </>
  );
}

function VerifierCoverage({ trace }) {
  const { linkedChecks, failedChecks, linkedPieces, followUpPieces, unmeasuredPieces } = trace;
  const incomplete = linkedChecks < failedChecks || linkedPieces < followUpPieces || unmeasuredPieces > 0;
  return (
    <div className="perf-accountability" role="region" aria-label="Verifier follow-up">
      <div className="imp-heading">
        <strong>Verifier follow-up</strong>
        {incomplete && <strong className="perf-issue">Follow-up coverage incomplete</strong>}
      </div>
      <dl>
        <div><dt>Checks linked to issues</dt><dd>{linkedChecks} / {failedChecks}</dd></div>
        <div><dt>Pieces explicitly linked</dt><dd>{linkedPieces} / {followUpPieces}</dd></div>
        <div><dt>Pieces timed</dt><dd>{followUpPieces - unmeasuredPieces} / {followUpPieces}</dd></div>
        <div><dt>Implementation</dt><dd>{duration(trace.implementationMs)}</dd></div>
        <div><dt>Supporting work</dt><dd>{duration(trace.supportingMs)}</dd></div>
        <div><dt>Time without an explicit link</dt><dd>{duration(trace.unallocatedMs)}</dd></div>
      </dl>
      <small>
        Shared pieces count once. Supporting work includes tests, documentation and evidence.
        {trace.unallocatedMs > 0 && ' Time without an explicit link may include inferred matches already counted in rework.'}
      </small>
    </div>
  );
}

function Accountability({ evidence, total }) {
  const checks = [
    ['Captured', evidence.captured, total],
    ['Classified', evidence.classified, total],
    ['Linked originals', evidence.linked, evidence.applicable],
    ['Pinned assignments', evidence.pinned, evidence.assignments],
    ['Pending review', evidence.unresolved, 0],
    ['Duplicate effort', evidence.duplicateMs, 0],
  ];
  return (
    <div className="perf-accountability" role="region" aria-label="Accountability">
      <div className="imp-heading">
        <strong className={evidence.complete ? undefined : 'perf-issue'}>
          {evidence.complete ? 'Assessment complete' : 'Assessment incomplete'}
        </strong>
        <small>{evidence.confirmed} confirmed · {evidence.inferred} inferred</small>
      </div>
      <dl>
        {checks.map(([label, count, target], i) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className={count === target ? undefined : 'perf-issue'}>
              {i < 4 ? count + ' / ' + target : i === 4 ? count : duration(count)}
            </dd>
          </div>
        ))}
      </dl>
      <small>Target full coverage, zero pending reviews and zero duplicate effort. Inferred links need review.</small>
    </div>
  );
}

export function QualityReport({ rows, summary: s, local, source, onRefresh }) {
  const [review, setReview] = useState(null);
  const m = s.metrics;
  const grouped = Object.hasOwn(qualityGroups, source);
  const repairs = s.internalRepairs + s.verifierRequests;
  const c = s.coverage;
  const { applicable, linked, captured } = s.accountability;
  const missingOrigins = applicable - linked;
  const exceptions = captured - applicable;
  return (
    <>
      <div className="imp-actions">
        <span>{s.internalRepairs} internal repair{s.internalRepairs === 1 ? '' : 's'}</span>
        <span>{s.verifierRequests} verifier {s.traceability ? 'issue' : 'request'}{s.verifierRequests === 1 ? '' : 's'}</span>
        {s.traceability && <span>{s.traceability.failedChecks} failed check{s.traceability.failedChecks === 1 ? '' : 's'}</span>}
        <small>Totals include all evidence across filters and pages.</small>
      </div>
      <dl className="perf-metrics">
        <div>
          <dt>First-pass yield</dt>
          <dd>{rate(s.firstPass, s.originals, 'N/A')}</dd>
          <small>{s.firstPass} / {s.originals} without a linked repair</small>
        </div>
        <div>
          <dt>Repeat implementation</dt>
          <Share amount={m.repeatMs} total={m.implementationMs} time summary />
        </div>
        <div>
          <dt>Repair share of Crew time</dt>
          <Share amount={m.repairMs} total={m.crewMs} time summary />
        </div>
        <div>
          <dt>Internal repair rate</dt>
          <dd>{rate(s.internalAffected, s.originals)}</dd>
          <small>{s.internalAffected} / {s.originals} originals affected</small>
        </div>
        {(!local || s.verifierRequests > 0) && (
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
          <dd>{rate(c.complete, applicable)}</dd>
          {!c.partial && <small>{c.complete} / {applicable} linked to an original</small>}
          <small>{c.complete} complete · {c.partial} partial · {missingOrigins} unresolved</small>
          {c.findings > 0 && <small>{c.linkedFindings} / {c.findings} findings linked</small>}
          {exceptions > 0 && <small>{exceptions} exception{exceptions === 1 ? '' : 's'} excluded</small>}
          <small>Includes inferred matches</small>
        </div>
      </dl>
      <small>
        Repeat implementation measures the share of implementation repair time spent fixing earlier repairs.
        It does not prove that the work was preventable. Repair share compares timed repairs with Crew agent time across closed turns.
      </small>
      <Prevention summary={s} local={local} />
      {grouped && rows.length > 0 && <GroupTable rows={rows} source={source} verified={s.verified} local={local} />}
      <Accountability evidence={s.accountability} total={repairs} />
      {s.traceability && <VerifierCoverage trace={s.traceability} />}
      <div>
        {c.partial > 0 && <p>Partial matches count as linked but still need review. The attribution rate counts fully linked repairs. Shared repair time counts once.</p>}
        {c.inheritedOriginals > 0 && <p>{c.inheritedOriginals} earlier original{c.inheritedOriginals === 1 ? '' : 's'} included from reviewed handoffs. Historical cost coverage is incomplete.</p>}
        {!s.originals && <p>No original pieces measured.</p>}
        {missingOrigins > 0 && <p className="perf-issue">{missingOrigins} repair{missingOrigins === 1 ? '' : 's'} without a clear origin. Rates may understate rework.</p>}
        {local ? (
          <p>Only verifier requests linked to this Crew are shown. Open the workflow run for complete verification and cost per verified outcome.</p>
        ) : (
          <>
            <p>Rates count distinct merged originals and remain provisional until Verify finishes. An original can have both kinds of repair. Step matches are excluded from piece rates.</p>
            <p>
              {s.costUsd === null ? 'Crew cost unreported' : cost(s.costUsd) + ' reported Crew spend'}
              {' · '}<span>{s.costTurns} / {s.closed} turns priced · {s.unresolved} unresolved</span>
            </p>
            <small>Cost includes local Crew spend on failed runs. It requires complete cost coverage and a verified outcome.</small>
          </>
        )}
      </div>
      {review && (
        <CrewRepairReview key={review.id} row={review} onClose={() => setReview(null)} onRefresh={onRefresh} />
      )}
      {rows.length === 0 ? (
        <p>{source ? 'No matching evidence.' : 'No recorded repairs.'}</p>
      ) : grouped ? null : source === 'work' ? (
        <>
          <small>One repair can affect several pieces. Totals count each repair once.</small>
          <OriginalTable rows={rows} />
        </>
      ) : <RepairTable rows={rows} onReview={setReview} />}
    </>
  );
}
