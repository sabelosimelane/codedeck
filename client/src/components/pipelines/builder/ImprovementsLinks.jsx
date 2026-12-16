import React, { useEffect, useRef, useState } from 'react';
import { findingHistory, improvementAction } from '../../../utils/pipelinesApi';
import { isUuid } from '../../../../../shared/pipeline-definitions.mjs';
import { linkErrors, validateLink } from '../../../../../shared/quality-links.mjs';
import { duration } from './ImprovementProposal';

const levels = ['critical', 'high', 'medium', 'low'];
function requireField(ok, key) {
  if (!ok) throw new TypeError('Invalid finding field ' + key);
}
const text = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 1500;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const number = (v) => Number.isFinite(v) && v >= 0;
export function validateMetrics(m) {
  requireField(m && count(m.windowDays) && m.windowDays >= 1 && m.windowDays <= 365, 'windowDays');
  requireField(
    typeof m.asOf === 'string' &&
      Number.isFinite(Date.parse(m.asOf)) &&
      new Date(m.asOf).toISOString() === m.asOf,
    'asOf',
  );
  for (const k of [
    'deliveries',
    'immature',
    'affected',
    'escapes',
    'repeatCauses',
    'falseAlarms',
    'covered',
    'elapsedMs',
  ])
    requireField(count(m[k]), k);
  requireField(m.affected <= m.deliveries && m.covered <= m.deliveries, 'deliveries');
  for (const k of levels) requireField(count(m.severity?.[k]), 'severity.' + k);
  for (const k of ['meanDelayMs', 'cost']) requireField(m[k] === null || number(m[k]), k);
  requireField(m.rate === null || (number(m.rate) && m.rate <= 1), 'rate');
  return m;
}
export function validateMatch(m) {
  requireField(m && isUuid(m.originRun), 'originRun');
  requireField(
    typeof m.candidateDigest === 'string' && /^[a-f0-9]{64}$/.test(m.candidateDigest),
    'candidateDigest',
  );
  requireField(text(m.reason), 'reason');
  requireField(Array.isArray(m.checks) && m.checks.every((c) => text(c) && c.length <= 128), 'checks');
  return m;
}

function Metrics({ m, scope }) {
  return (
    <details>
      <summary>
        {m.windowDays}-day observation window · {m.deliveries} mature deliveries · {m.immature} still under
        observation
      </summary>
      <p>
        {scope} · All dates through {new Date(m.asOf).toLocaleString()}
      </p>
      <p>
        {m.escapes} confirmed defects across {m.affected} deliveries ·{' '}
        {m.rate === null ? 'Rate unavailable' : (100 * m.rate).toFixed(1) + '% affected'}
      </p>
      <p>{levels.map((k) => m.severity[k] + ' ' + k).join(' · ')}</p>
      <p>
        Mean detection delay {duration(m.meanDelayMs)} · {m.repeatCauses} repeat causes · {m.falseAlarms}{' '}
        false alarms
      </p>
      <p>
        Complete coverage for {m.covered} deliveries · Elapsed {duration(m.elapsedMs)} · Reviewer spend{' '}
        {m.cost === null ? 'unavailable' : '$' + m.cost.toFixed(2)}
      </p>
    </details>
  );
}
const questions = {
  failure: 'What failed',
  phase: 'Introduction phase',
  risk: 'Where was the risk seen or missed?',
  cause: 'Why did it pass?',
  prevention: 'Proposed prevention',
};
const key = (r) => JSON.stringify([r.originRun, r.sourceRun, r.findingKey]);
const details = [
  'originRun',
  'sourceRun',
  'findingKey',
  'candidateDigest',
  'checkId',
  'severity',
  ...Object.keys(questions),
];
function Decision({ id, prior, matches, save, busy, gap }) {
  const [origin, setOrigin] = useState(prior?.originRun ?? '');
  const [attested, setAttested] = useState(false);
  const [candidate, setCandidate] = useState('');
  const match = matches.find((m) => m.originRun === origin);
  const revise = ['rejected', 'retracted'].includes(prior?.status);
  const propose = !prior || revise;
  function submit(e) {
    e.preventDefault();
    const action = e.nativeEvent.submitter.value;
    const data = new FormData(e.currentTarget);
    const read = (k) => data.get(k)?.trim() || null;
    const body = {
      action,
      expectedRevision: prior?.revision ?? 0,
      reason: read('reason'),
      proof: read('proof'),
    };
    if (!propose) for (const k of details) body[k] = prior[k];
    else
      Object.assign(body, {
        originRun: origin,
        sourceRun: prior?.sourceRun ?? id,
        candidateDigest: prior?.candidateDigest ?? match?.candidateDigest,
        findingKey: prior?.findingKey ?? read('findingKey'),
        checkId: read('checkId'),
        severity: read('severity'),
        ...Object.fromEntries(Object.keys(questions).map((k) => [k, read(k)])),
      });
    save(body);
  }
  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>{propose ? 'Report a finding' : 'Owner decision'}</legend>
        {!prior && (
          <>
            <label>
              Original delivery
              <select
                required
                value={origin}
                onChange={(e) => {
                  setOrigin(e.target.value);
                  setCandidate('');
                }}
              >
                <option value="">Select a possible origin</option>
                {matches.map((m) => (
                  <option key={m.originRun} value={m.originRun}>
                    {m.originRun} · {m.reason}
                  </option>
                ))}
              </select>
            </label>
            {match && (
              <p>
                {match.reason} · Original candidate <code>{match.candidateDigest}</code>
              </p>
            )}
            <label>
              Defect key
              <input required name="findingKey" maxLength={96} />
            </label>
            <small>Use the same key for reports of the same defect.</small>
          </>
        )}
        {propose && (
          <>
            <label>
              Affected check
              <input
                name="checkId"
                list={'checks-' + id}
                required
                maxLength={128}
                value={candidate || prior?.checkId || ''}
                onChange={(e) => setCandidate(e.target.value)}
              />
            </label>
            <datalist id={'checks-' + id}>
              {match?.checks.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
            <label>
              Severity
              <select name="severity" required defaultValue={prior?.severity ?? ''}>
                <option value="">Choose severity</option>
                {levels.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
            {Object.entries(questions).map(([k, v]) => (
              <label key={k}>
                {v}
                {k !== 'failure' && ' (optional)'}
                <input required={k === 'failure'} name={k} defaultValue={prior?.[k] ?? ''} maxLength={1500} />
              </label>
            ))}
          </>
        )}
        <label>
          Reason
          <input required name="reason" maxLength={1500} />
        </label>
        <label>
          Proof reference
          <input required name="proof" maxLength={1500} />
        </label>
        {prior?.status === 'proposed' && !gap && (
          <label>
            <input type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} /> I
            verified this defect was present on the original candidate.
          </label>
        )}
        <div className="imp-actions">
          {propose ? (
            <button value="propose">{prior ? 'Re-propose link' : 'Propose link'}</button>
          ) : prior.status === 'confirmed' ? (
            <button value="retract">Retract link</button>
          ) : (
            <>
              {!gap && (
                <button value="confirm" disabled={!attested}>
                  Confirm link
                </button>
              )}
              <button value="reject">Reject link</button>
            </>
          )}
        </div>
      </fieldset>
    </form>
  );
}
function Links({ id, workflow, revision, onSaved }) {
  const [data, setData] = useState(null);
  const [selected, setSelected] = useState(null);
  const [version, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const operation = useRef(null);
  const feedback = useRef(null);
  useEffect(() => {
    const c = new AbortController();
    const filters = {};
    if (workflow) filters.workflowId = workflow;
    if (revision) filters.revision = revision;
    setData(null);
    setError('');
    findingHistory(id, filters, c.signal)
      .then(({ matches, incoming, outgoing, metrics, gaps }) => {
        if (c.signal.aborted) return;
        const history = [...incoming, ...outgoing].map(validateLink).sort((a, b) => b.revision - a.revision);
        for (const row of incoming) requireField(row.originRun === id, 'originRun');
        for (const row of outgoing) requireField(row.sourceRun === id, 'sourceRun');
        setData({
          history,
          gaps,
          matches: matches.map((row) => {
            const m = validateMatch(row.match);
            requireField(m.originRun === row.id && m.originRun !== id, 'originRun');
            return m;
          }),
          metrics: validateMetrics(metrics),
        });
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [id, workflow, revision, version]);
  useEffect(() => {
    if (message || error) feedback.current?.focus();
  }, [message, error]);
  async function save(fields) {
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const signature = JSON.stringify(fields);
      if (operation.current?.signature !== signature)
        operation.current = { signature, operationId: crypto.randomUUID() };
      const body = { ...fields, operationId: operation.current.operationId };
      const errors = linkErrors(body);
      if (errors.length) throw new Error(errors.map((e) => e.message).join('. '));
      const record = validateLink(await improvementAction('quality/links', body));
      for (const k of Object.keys(body)) requireField(record[k] === body[k], k);
      operation.current = null;
      setSelected(key(record));
      setMessage('Link ' + record.status + '.');
      onSaved();
      reload((v) => v + 1);
    } catch (e) {
      setError(e.message + (e.status === 409 ? ' Refresh the history before deciding again.' : ''));
    } finally {
      setBusy(false);
    }
  }
  const groups = Object.groupBy(data?.history ?? [], key);
  const records = groups[selected];
  const current = records?.[0];
  return (
    <>
      <div ref={feedback} tabIndex={-1}>
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
      </div>
      {!data && !error && <p role="status">Loading findings…</p>}
      {(error || data) && (
        <button
          disabled={busy}
          onClick={() => {
            setMessage('');
            reload((v) => v + 1);
          }}
        >
          Refresh history
        </button>
      )}
      {data && (
        <>
          <Metrics
            m={data.metrics}
            scope={
              (workflow ? 'Selected workflow' : 'All workflows') + (revision ? ' · Revision ' + revision : '')
            }
          />
          <p>
            A later report is a lead. Only owner confirmation changes the assessment. Reject unrelated changes
            and deferred risks.
          </p>
          {!data.history.length && <p>No findings linked to this run.</p>}
          {Object.entries(groups).map(([k, [r]]) => (
            <button disabled={busy} key={k} aria-pressed={selected === k} onClick={() => setSelected(k)}>
              {r.findingKey} · {r.status} · {r.sourceRun.slice(0, 8)} → {r.originRun.slice(0, 8)}
            </button>
          ))}
          {current && (
            <>
              <button disabled={busy} onClick={() => setSelected(null)}>
                New link
              </button>
              <p>
                Source <code>{current.sourceRun}</code> · Original delivery <code>{current.originRun}</code>
              </p>
              <p>
                Original candidate <code>{current.candidateDigest}</code>
              </p>
              {records.map((r) => (
                <details key={r.id} open={r === current}>
                  <summary>
                    Revision {r.revision} · {r.status} · {new Date(r.createdAt).toLocaleString()}
                  </summary>
                  {data.gaps.has(r.id) && (
                    <p role="status">Original evidence unavailable. Confirmation requires valid evidence.</p>
                  )}
                  <p>
                    {r.severity} · {r.checkId} · {r.failure}
                  </p>
                  <p>Reason · {r.reason}</p>
                  <p>Proof · {r.proof}</p>
                  {['phase', 'risk', 'cause', 'prevention'].map((k) => (
                    <p key={k}>
                      {questions[k]} · {r[k] ?? 'Unknown'}
                    </p>
                  ))}
                </details>
              ))}
            </>
          )}
          {current || data.matches.length ? (
            <Decision
              key={current?.id ?? 'new'}
              gap={data.gaps.has(current?.id)}
              prior={current}
              id={id}
              matches={data.matches}
              save={save}
              busy={busy}
            />
          ) : (
            <p>No eligible earlier deliveries found.</p>
          )}
        </>
      )}
    </>
  );
}

export default function ImprovementsLinks(props) {
  const [open, setOpen] = useState(false);
  return (
    <div className="imp-link-history">
      <button aria-expanded={open} onClick={() => setOpen(!open)}>
        Linked findings
      </button>
      {open && <Links {...props} />}
    </div>
  );
}
