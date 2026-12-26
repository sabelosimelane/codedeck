import React, { useId, useState } from 'react';
import { isCrewRunId } from '../../../../../shared/crew-performance.mjs';
import { designPauseAssessments, repairClasses } from '../../../../../shared/crew-quality.mjs';

export const title = value => value[0].toUpperCase() + value.slice(1);
export const reviewLabel = row => 'Review ' + (row.checkId ?? row.repair?.pieceId ?? row.id);

function references(row) {
  const person = row.original;
  if (!person) return '';
  if (person.pieceId) {
    return [person, ...row.additionalOriginals].map(p => p.crewRunId + '/' + p.pieceId).join(', ');
  }
  return person.stepIndex !== null && person.attempt !== null ? 'step/' + person.stepIndex + '/' + person.attempt : '';
}

function validOriginals(items, standalone) {
  if (items.length === 1 && !standalone) {
    const match = /^step\/(0|[1-9]\d*)\/([1-9]\d*)$/.exec(items[0]);
    if (match) return Number(match[1]) <= 32 && Number.isSafeInteger(Number(match[2]));
  }
  return new Set(items).size === items.length && items.every(value => {
    const parts = value.split('/');
    return parts.length === 2 && isCrewRunId(parts[0]) && /^P[1-9]\d*$/.test(parts[1])
      && (!standalone || standalone === parts[0]);
  });
}

async function submitReview(review) {
  const response = await fetch('/api/crew-performance/quality/review', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(review),
  });
  if (response.status === 409) return 'stale';
  const result = await response.json();
  if (!response.ok) {
    if (typeof result?.detail !== 'string' || !result.detail.trim()) {
      throw new Error('Invalid review error response (' + response.status + ')');
    }
    throw new Error(result.detail);
  }
  if (!Number.isSafeInteger(result?.version) || result.version <= review.version) {
    throw new Error('Invalid saved review version. Reload evidence before trying again.');
  }
  return 'saved';
}

// Keep the version the reviewer opened. A background poll must never silently
// replace it with a newer version while the reason is being entered.
export default function CrewRepairReview({ row, onClose, onRefresh }) {
  const [classification, setClassification] = useState(row.classification);
  const [input, setInput] = useState(() => references(row));
  const [reason, setReason] = useState('');
  const [designPause, setDesignPause] = useState(() => Object.hasOwn(row, 'designPause') ? row.designPause : '');
  const [pending, setPending] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState(null);
  const hint = useId();
  const crewRunId = row.workflowRunId === null ? row.repair.crewRunId : null;
  const needsOriginals = !['infrastructure', 'baseline', 'unresolved'].includes(classification);
  const originals = needsOriginals ? input.split(/[,\n]/).map(value => value.trim()) : [];
  const samePlan = row.originBasis === 'plan' && classification === 'missing' &&
    originals.length === 1 && originals[0] === references(row);
  const valid = !needsOriginals || samePlan || validOriginals(originals, crewRunId);
  const canSave = !pending && !stale && valid && repairClasses.includes(classification)
    && reason.trim().length > 0 && reason.length <= 1000 && !reason.includes('\0');

  async function submit(event) {
    event.preventDefault();
    if (!canSave) return;
    setPending(true);
    setError(null);
    try {
      const status = await submitReview({
        workflowRunId: row.workflowRunId, crewRunId, repairId: row.id, version: row.version,
        classification, originals, reason: reason.trim(),
        ...(designPause && { designPause }),
      });
      if (status === 'stale') setStale(true);
      else onRefresh(true);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="perf-repair-form" aria-label={reviewLabel(row)} onSubmit={submit}>
      <div className="imp-heading">
        <strong>{reviewLabel(row)} · v{row.version}</strong>
        <small>{row.workflowRunId ? 'Workflow ' + row.workflowRunId : 'Crew ' + crewRunId}</small>
      </div>
      <label>
        Classification
        <select autoFocus value={classification} disabled={pending || stale} onChange={e => setClassification(e.target.value)}>
          {repairClasses.map(value => <option key={value} value={value}>{title(value)}</option>)}
        </select>
      </label>
      {row.source === 'verifier' && (
        <label>
          Design pause (optional)
          <select value={designPause} disabled={pending || stale} onChange={e => setDesignPause(e.target.value)}>
            <option value="">No pause or unsure</option>
            {designPauseAssessments.map(value => <option key={value} value={value}>{title(value)}</option>)}
          </select>
        </label>
      )}
      {needsOriginals ? (
        <>
          <label>
            Original references
            <input value={input} onChange={e => setInput(e.target.value)} disabled={pending || stale}
              aria-invalid={!valid} aria-describedby={hint} />
          </label>
          <small id={hint} className={valid ? undefined : 'perf-issue'}>
            Copy Crew UUID/P1 references from Original work. Separate multiple pieces with commas.
            {!crewRunId && ' For a single workflow assignment, use step/0/1 for step 1, attempt 1. Step numbers start at zero here.'}
          </small>
        </>
      ) : <small>This classification saves without an original assignment.</small>}
      <label>
        Reason
        <textarea required rows={2} maxLength={1000} value={reason} disabled={pending || stale}
          onChange={e => setReason(e.target.value)} />
      </label>
      {error && <p role="alert">{error}</p>}
      {stale && <p role="alert">This review changed. Reload evidence to see the latest version.</p>}
      <div className="imp-actions">
        <button type="submit" disabled={!canSave}>{pending ? 'Saving…' : 'Save review'}</button>
        {stale && <button type="button" onClick={() => onRefresh(false)}>Reload evidence</button>}
        <button type="button" onClick={onClose} disabled={pending}>Cancel</button>
        <small>A saved review records your reason and the selected originals.</small>
      </div>
    </form>
  );
}
