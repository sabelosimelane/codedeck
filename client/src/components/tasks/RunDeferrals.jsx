import React, { useState } from 'react';
import { deferRunCheck } from '../../utils/pipelinesApi';
import { useToast } from '../ToastContext';

const OUTCOMES = {
  skip: 'Skipped',
  flaky: 'Flaky',
  baseline: 'Fails the same way before this change',
  excluded: 'Excluded',
};

function standing(check) {
  if (check.deferred) return 'Deferred by you';
  if (check.outcome === null) return 'No proof recorded';
  return OUTCOMES[check.outcome] ?? check.outcome;
}

/**
 * The checks of a run that the owner can defer, each with how it last stood. The owner ticks the
 * ones to defer and gives one reason for them. A deferred check no longer blocks completion and
 * stays listed. The backend refuses a check that failed.
 */
export default function RunDeferrals({ runId, checks, onRecorded }) {
  const { showToast } = useToast();
  const [selected, setSelected] = useState(() => new Set());
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const open = checks.filter((check) => !check.deferred);
  const chosen = open.filter((check) => selected.has(check.id)).map((check) => check.id);
  const toggle = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const record = async () => {
    setBusy(true);
    const refused = [];
    let recorded = 0;
    // One at a time: each is its own record, and a refusal of one must not hide the others.
    for (const id of chosen) {
      try {
        await deferRunCheck(runId, { checkId: id, reason: reason.trim() });
        recorded++;
      } catch (error) {
        refused.push({ id, message: error?.message || 'Something went wrong. Please try again.' });
      }
    }
    setBusy(false);
    for (const { id, message } of refused) showToast({ type: 'error', message: `Could not defer ${id}: ${message}` });
    setSelected(new Set(refused.map((item) => item.id)));
    if (recorded > 0) {
      showToast({ type: 'success', message: `Deferred ${recorded} ${recorded === 1 ? 'check' : 'checks'}` });
      if (refused.length === 0) setReason('');
      onRecorded();
    }
  };

  return (
    <div className="task-quality-deferrals">
      <strong>Checks you can defer</strong>
      <p className="pipeline-run-muted">
        A deferred check no longer blocks completion and stays listed as deferred. A check that failed cannot be deferred.
      </p>
      <ul>
        {checks.map((check) => (
          <li key={check.id}>
            {!check.deferred && (
              <input
                type="checkbox"
                aria-label={`Select ${check.id}`}
                checked={selected.has(check.id)}
                disabled={busy}
                onChange={() => toggle(check.id)}
              />
            )}
            <code>{check.id}</code>{' '}
            <span className={check.deferred ? 'pipeline-run-muted' : 'pipeline-run-warning'}>{standing(check)}</span>
            {check.note !== null && <span className="pipeline-run-muted">{' · '}<span>{check.note}</span></span>}
          </li>
        ))}
      </ul>
      {open.length > 0 && (
        <div className="task-quality-deferral-form">
          <button
            type="button"
            disabled={busy}
            onClick={() => setSelected(chosen.length === open.length ? new Set() : new Set(open.map((check) => check.id)))}
          >
            {chosen.length === open.length ? 'Clear selection' : 'Select all'}
          </button>
          <textarea
            aria-label="Why the selected checks are deferred"
            placeholder="Why the selected checks are deferred"
            rows={2}
            maxLength={500}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
          />
          <button type="button" disabled={busy || chosen.length === 0 || reason.trim() === ''} onClick={record}>
            {busy ? 'Recording…' : chosen.length > 0 ? `Defer ${chosen.length} selected` : 'Defer selected'}
          </button>
        </div>
      )}
    </div>
  );
}
