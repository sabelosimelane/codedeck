import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ANSWER_MAX, answerHold, getRunHolds } from '../../utils/objectiveApi';
import { useToast } from '../ToastContext';
import './run-holds.css';

export const REFRESH_MS = 5000;
const STATE = { open: 'Waiting for you', answered: 'Answer sent', applied: 'Applied', superseded: 'Replaced by a newer question' };
const RESULT = { merged: 'merged, waiting for the retest', failed: 'failed', unable: 'could not do it', verified: 'verified' };
const REASON = {
  specialist_failed: 'The specialist attempt failed.',
  no_specialist: 'No specialist could be assigned.',
  owner_attempt_failed: 'The attempt made on your answer failed.',
};
const NOT_WORKING = ['stopped', 'interrupted', 'error'];

// A newer question about the same rule takes over the draft, so typed text is never lost.
const draftKey = hold => `${hold.boardId}:${hold.ruleId}`;
const names = items => (items.length === 0 ? 'nothing' : items.join(', '));

function Hold({ hold, draft, onDraft, onSend, busy, stale }) {
  const { ruleId, scope } = hold;
  return (
    <li className="task-hold">
      <div className="task-hold-head">
        <strong>{`${ruleId} · ${hold.key}`}</strong>
        <span role="status" data-state={hold.state}>{`${ruleId}: ${STATE[hold.state]}`}</span>
      </div>
      <div>{`Risk: ${hold.risk ?? 'not recorded'}`}</div>
      <div>{REASON[hold.reason]}</div>
      <ul aria-label={`Attempts for ${ruleId}`}>
        {hold.attempts.map(attempt => (
          <li key={attempt.n}>
            {`Attempt ${attempt.n}, ${attempt.stage} by ${attempt.assignee ?? 'an unknown member'}: ${attempt.approach ?? 'approach not recorded'} (${attempt.result === null ? 'no result yet' : RESULT[attempt.result]})`}
          </li>
        ))}
      </ul>
      {hold.remaining.length > 0 && (
        <>
          <div>Cases still failing:</div>
          <ul aria-label={`Cases still failing for ${ruleId}`}>
            {hold.remaining.map(name => <li key={name}>{name}</li>)}
          </ul>
        </>
      )}
      {scope === null ? <div>Affected work: not recorded</div> : (
        <div className="task-hold-scope">
          <span>{`Blocked: ${names(scope.pieces)}`}</span>
          <span>{`Waiting on it: ${names(scope.dependants)}`}</span>
          <span>{`Goes on: ${names(scope.free)}`}</span>
        </div>
      )}
      <div className="task-hold-question">{hold.question}</div>
      {hold.answer !== null && <div>{`Your answer: ${hold.answer}`}</div>}
      {hold.state === 'open' && (
        <form className="task-hold-form" onSubmit={event => { event.preventDefault(); onSend(hold); }}>
          {hold.options.length > 0 && (
            <div className="task-hold-options" role="group" aria-label={`Suggested answers for ${ruleId}`}>
              {hold.options.map(option => <button key={option} type="button" disabled={busy} onClick={() => onDraft(option)}>{option}</button>)}
            </div>
          )}
          <textarea aria-label={`Your answer for ${ruleId}`} rows={3} maxLength={ANSWER_MAX} value={draft} readOnly={busy}
            onChange={event => onDraft(event.target.value)} />
          <button type="submit" aria-label={`Send answer for ${ruleId}`} disabled={busy || stale || draft.trim() === ''}>Send answer</button>
        </form>
      )}
    </li>
  );
}

/**
 * The blocked work of one run's objective and the owner's answer to each open question. The server
 * says what is blocked and what an answer did; this only keeps what was typed and not yet sent.
 */
export default function RunHoldsPanel({ runId, updatedAt, status }) {
  const { showToast } = useToast();
  const [state, setState] = useState({ data: null, error: null });
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState(null);
  const latest = useRef(0);
  const reading = useRef(false);
  // One operation id per attempt, kept while its outcome is unknown so a repeat cannot answer twice.
  const attempts = useRef(new Map());

  const load = useCallback(async () => {
    const request = ++latest.current;
    reading.current = true;
    try {
      const data = await getRunHolds(runId);
      if (request === latest.current) setState({ data, error: null });
    } catch (error) {
      if (request === latest.current) setState(previous => ({ data: previous.data, error: error.message }));
    } finally {
      if (request === latest.current) reading.current = false;
    }
  }, [runId]);
  useEffect(() => { load(); }, [load, updatedAt]);

  const { data, error } = state;
  const holds = data?.holds ?? [];
  const waiting = holds.some(hold => hold.state === 'open' || hold.state === 'answered');
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => { if (!reading.current) load(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [waiting, load]);

  const send = async hold => {
    const key = draftKey(hold);
    const body = {
      questionId: hold.questionId, generation: hold.generation, revision: hold.revision, answer: (drafts[key] ?? '').trim(),
    };
    const identity = JSON.stringify(body);
    if (attempts.current.get(key)?.identity !== identity) attempts.current.set(key, { identity, operationId: crypto.randomUUID() });
    setBusy(key);
    try {
      await answerHold(runId, { operationId: attempts.current.get(key).operationId, ...body });
      attempts.current.delete(key);
      setDrafts(previous => ({ ...previous, [key]: '' }));
      showToast({ type: 'success', message: 'Answer sent' });
      await load();
    } catch (failure) {
      if (failure.status >= 400 && failure.status < 500) attempts.current.delete(key);
      showToast({ type: 'error', message: `Could not send the answer for ${hold.ruleId}: ${failure.message}` });
      if (failure.status === 409) await load();
    } finally {
      setBusy(null);
    }
  };

  if (holds.length === 0 && error === null) return null;

  return (
    <section aria-label="Blocked work" className="task-holds" data-stale={(data !== null && error !== null) || undefined}>
      <div className="task-holds-head">
        <strong>Blocked work</strong>
        <button type="button" aria-label="Refresh blocked work" onClick={load}>Refresh</button>
      </div>
      {error !== null && (
        <div role="alert" className="pipeline-run-danger">
          {data === null ? `Blocked work could not be loaded: ${error}` : `The blocked work shown may be out of date: ${error}`}
        </div>
      )}
      {NOT_WORKING.includes(status) && holds.length > 0 && (
        <div className="pipeline-run-warning">This run is not working: an answer waits until you press Resume.</div>
      )}
      <ul className="task-holds-list">
        {holds.map(hold => (
          <Hold key={hold.questionId} hold={hold} draft={drafts[draftKey(hold)] ?? ''} busy={busy === draftKey(hold)} stale={error !== null}
            onDraft={value => setDrafts(previous => ({ ...previous, [draftKey(hold)]: value }))} onSend={send} />
        ))}
      </ul>
    </section>
  );
}
