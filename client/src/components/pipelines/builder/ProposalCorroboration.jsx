import React, { useEffect, useId, useRef, useState } from 'react';
import { ASSESSMENT_LABELS, getCorroboration, rollbackAdoption, startControlledTrial } from '../../../utils/adaptiveLearningApi';
import { useToast } from '../../ToastContext';

const statusLabels = {
  pending: 'Corroboration pending',
  corroborated: 'Corroborated',
  disputed: 'Adoption withheld',
  insufficient: 'Adoption withheld',
  stale: 'Corroboration is stale',
  withdrawn: 'Corroboration withdrawn',
};
const judgementLabels = {
  supported: 'Supported',
  disputed: 'Disputed',
  insufficient: 'Insufficient evidence',
};

function Evidence({ label, items }) {
  if (!items.length) return null;
  return (
    <div>
      <strong>{label}</strong>
      <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </div>
  );
}

export default function ProposalCorroboration({
  proposalId,
  refreshKey = 0,
  canStartTrial = false,
  workflowRevision,
  openTrials,
  onRollback,
}) {
  const panelId = useId();
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [read, setRead] = useState(null);
  const [readError, setReadError] = useState(null);
  const [actionError, setActionError] = useState('');
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState('');
  const [started, setStarted] = useState(false);
  const [restored, setRestored] = useState(null);
  const trialOperation = useRef(null);
  const rollbackOperation = useRef(null);
  const query = JSON.stringify([proposalId, refresh, refreshKey]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    getCorroboration(proposalId, controller.signal).then(
      result => {
        if (controller.signal.aborted) return;
        setRead({ query, result });
        setReadError(null);
        setChanged(false);
      },
      error => {
        if (!controller.signal.aborted) setReadError({ query, message: error.message });
      },
    );
    return () => controller.abort();
  }, [open, proposalId, query]);

  const assessment = read?.result;
  const error = readError?.query === query ? readError.message : '';
  const current = read?.query === query && !error && !changed;
  const adoption = assessment?.adoption;
  const rolledBackRevision = adoption?.rolledBackRevision ?? restored;

  function toggle() {
    if (!open) reload();
    setOpen(value => !value);
  }

  function reload() {
    setActionError('');
    setRefresh(value => value + 1);
  }

  async function start() {
    trialOperation.current ??= crypto.randomUUID();
    setBusy('trial');
    setActionError('');
    try {
      await startControlledTrial(proposalId, trialOperation.current);
      setStarted(true);
      showToast({ type: 'success', message: 'Controlled trial queued.' });
    } catch (failure) {
      setActionError(failure.message);
      showToast({ type: 'error', message: failure.message });
      if (failure.status === 409) setChanged(true);
    } finally {
      setBusy('');
    }
  }

  async function rollback() {
    if (!window.confirm('Roll back this adoption to the previous workflow instructions?')) return;
    if (rollbackOperation.current?.revision !== adoption.effectiveRevision) {
      rollbackOperation.current = { revision: adoption.effectiveRevision, id: crypto.randomUUID() };
    }
    setBusy('rollback');
    setActionError('');
    try {
      const result = await rollbackAdoption(proposalId, adoption.effectiveRevision, rollbackOperation.current.id);
      setRestored(result.revision);
      showToast({ type: 'success', message: 'Adoption rolled back at revision ' + result.revision + '.' });
      onRollback?.();
    } catch (failure) {
      setActionError(failure.message);
      showToast({ type: 'error', message: failure.message });
      if (failure.status === 409) setChanged(true);
    } finally {
      setBusy('');
    }
  }

  return (
    <section className="imp-learning">
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={toggle}>Independent corroboration</button>
      <div id={panelId} hidden={!open}>
        {!current && !error && !changed && open && <p role="status">Loading independent corroboration…</p>}
        {assessment && !current && <p role="status">Showing previously loaded corroboration.</p>}
        {error && <p role="alert">{error}</p>}
        {current && assessment === null && <p>No independent corroboration is recorded for this proposal.</p>}
        {assessment && (
          <>
            <p><strong>{statusLabels[assessment.status]}</strong></p>
            <dl>
              <dt>Reviewer assessment</dt>
              <dd>{assessment.judgement === null ? 'Awaiting judgement' : judgementLabels[assessment.judgement]}</dd>
              <dt>Reviewer</dt>
              <dd>{assessment.reviewer === null ? 'Awaiting selection' : assessment.reviewer.agentId + ' · Revision ' + assessment.reviewer.agentRevision}</dd>
              {assessment.selectionReason !== null && <><dt>Selection reason</dt><dd>{assessment.selectionReason}</dd></>}
              <dt>Reason</dt>
              <dd>{assessment.reason}</dd>
            </dl>
            {assessment.assessment !== null && (
              <dl>
                {Object.entries(ASSESSMENT_LABELS).map(([key, label]) => (
                  <React.Fragment key={key}>
                    <dt>{label}</dt><dd>{assessment.assessment[key]}</dd>
                  </React.Fragment>
                ))}
              </dl>
            )}
            <Evidence label="Supporting evidence" items={assessment.supportingEvidence} />
            <Evidence label="Contrary evidence" items={assessment.contraryEvidence} />
          </>
        )}
        {adoption && (
          <div>
            <strong>Adoption history</strong>
            <dl>
              <dt>Previous revision {adoption.previousRevision}</dt>
              <dd><pre>{adoption.before}</pre></dd>
              <dt>Adopted revision {adoption.effectiveRevision}</dt>
              <dd><pre>{adoption.after}</pre></dd>
            </dl>
            {rolledBackRevision && <p role="status">Rolled back at revision {rolledBackRevision}.</p>}
            {current && !rolledBackRevision && workflowRevision === adoption.effectiveRevision && (
              <button type="button" disabled={Boolean(busy)} onClick={rollback}>
                {busy === 'rollback' ? 'Rolling back…' : 'Roll back adoption'}
              </button>
            )}
          </div>
        )}
        {actionError && <p role="alert">{actionError}</p>}
        {started && <p role="status">Controlled trial queued.</p>}
        <div className="imp-actions">
          {assessment && current && assessment.status === 'corroborated' && canStartTrial && !started && (
            <button type="button" className="imp-primary" disabled={Boolean(busy)} onClick={start}>
              {busy === 'trial' ? 'Starting trial…' : 'Start controlled trial'}
            </button>
          )}
          {(started || adoption) && openTrials && <button type="button" onClick={openTrials}>Open controlled trial in Experiments</button>}
          {(assessment || error) && (
            <button type="button" disabled={Boolean(busy)} onClick={reload}>Refresh corroboration</button>
          )}
        </div>
      </div>
    </section>
  );
}
