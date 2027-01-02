import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ANSWER_MAX, answerHold, getRunHolds } from '../../utils/objectiveApi';
import { useToast } from '../ToastContext';
import './run-holds.css';

export const REFRESH_MS = 5000;
const STATE = { open: 'Waiting for you', answered: 'Answer sent', applied: 'Applied', superseded: 'Replaced by a newer question' };
const RESULT = { merged: 'merged, waiting for the retest', failed: 'failed', unable: 'could not do it', verified: 'verified' };
const REASON = {
  specialist_failed: 'Three automatic attempts (initial fix, redesign, and a fresh specialist) all failed.',
  no_specialist: 'Two automatic attempts (initial fix and redesign) failed, and no other member is available to retry.',
  owner_attempt_failed: 'The retry you approved also failed.',
};
const NOT_WORKING = ['stopped', 'interrupted', 'error'];

// A newer question about the same rule takes over the draft, so typed text is never lost.
const draftKey = hold => `${hold.boardId}:${hold.ruleId}`;
const isWaiting = hold => hold.state === 'open' || hold.state === 'answered';
const names = items => (items.length === 0 ? 'nothing' : items.join(', '));

function Hold({ hold, draft, onDraft, onSend, busy, stale }) {
  const { ruleId, scope } = hold;
  const head = (
    <>
      <strong>{`${ruleId} · ${hold.key}`}</strong>
      <span role="status" data-state={hold.state}>{`${ruleId}: ${STATE[hold.state]}`}</span>
    </>
  );
  const body = (
    <>
      <div>{`Risk: ${hold.risk ?? 'not recorded'}`}</div>
      {!hold.question.includes(REASON[hold.reason]) && <div>{REASON[hold.reason]}</div>}
      {scope === null ? <div>Affected work: not recorded</div> : (
        <div className="task-hold-scope">
          <span>{`Blocked: ${names(scope.pieces)}`}</span>
          <span>{`Waiting on it: ${names(scope.dependants)}`}</span>
          <span>{`Goes on: ${names(scope.free)}`}</span>
        </div>
      )}
      {hold.attempts.length > 0 && (
        <details>
          <summary>{`Attempts (${hold.attempts.length})`}</summary>
          <ul aria-label={`Attempts for ${ruleId}`}>
            {hold.attempts.map((attempt, index) => (
              <li key={index}>
                {`Attempt ${attempt.n}, ${attempt.stage} by ${attempt.assignee ?? 'an unknown member'}: ${attempt.approach ?? 'approach not recorded'} (${attempt.result === null ? 'no result yet' : RESULT[attempt.result]})`}
              </li>
            ))}
          </ul>
        </details>
      )}
      {hold.remaining.length > 0 && (
        <details>
          <summary>{`Cases still failing when asked (${hold.remaining.length})`}</summary>
          <ul aria-label={`Cases still failing for ${ruleId}`}>
            {hold.remaining.map(item => <li key={item}>{item}</li>)}
          </ul>
        </details>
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
    </>
  );
  // A settled question is history: one line until it is opened.
  if (!isWaiting(hold)) {
    return <li><details className="task-hold-settled"><summary>{head}</summary><div className="task-hold">{body}</div></details></li>;
  }
  return <li className="task-hold"><div className="task-hold-head">{head}</div>{body}</li>;
}

/**
 * The blocked work of one run's objective and the owner's answer to each open question. The server
 * says what is blocked and what an answer did; this only keeps what was typed and not yet sent.
 */
export default function RunHoldsPanel({ runId, updatedAt, status }) {
  const { showToast } = useToast();
  const [state, setState] = useState({ data: null, error: null });
  const [visibility, setVisibility] = useState(null);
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
  const active = holds.filter(isWaiting);
  const waiting = active.length > 0;
  // Open by itself only for a question that waits. The owner's choice lasts until another one does.
  const asking = active.map(hold => hold.questionId).join(' ');
  const shown = visibility?.asking === asking ? visibility.shown : waiting;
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

  if (holds.length === 0) {
    return (
      <section aria-label="Blocked work" className="task-holds">
        <div role="alert" className="pipeline-run-danger">{`Blocked work could not be loaded: ${error}`}</div>
        <button type="button" aria-label="Refresh blocked work" onClick={load}>Refresh</button>
      </section>
    );
  }

  const open = active.filter(hold => hold.state === 'open');
  const rules = list => [...new Set(list.map(hold => hold.ruleId))].join(', ');
  let summary = 'nothing open';
  if (open.length > 0) summary = `${open.length} waiting for you · ${rules(open)}`;
  else if (waiting) summary = `answer sent · ${rules(active)}`;
  const ordered = [...active, ...holds.filter(hold => !isWaiting(hold))];

  return (
    <div className="task-questions-box">
      <button type="button" className="task-questions-indicator" aria-expanded={shown} data-waiting={open.length > 0 || undefined}
        onClick={() => setVisibility({ asking, shown: !shown })}>{`Blocked work: ${summary}`}</button>
      {error !== null && <div role="alert" className="pipeline-run-danger">{`The blocked work shown may be out of date: ${error}`}</div>}
      {shown && (
        <section aria-label="Blocked work" className="task-holds" data-stale={error !== null || undefined}>
          <div className="task-holds-head">
            <strong>Blocked work</strong>
            <button type="button" aria-label="Refresh blocked work" onClick={load}>Refresh</button>
          </div>
          {waiting && NOT_WORKING.includes(status) && (
            <div className="pipeline-run-warning">This run is not working: an answer waits until you press Resume.</div>
          )}
          <ul className="task-holds-list">
            {ordered.map(hold => (
              <Hold key={hold.questionId} hold={hold} draft={drafts[draftKey(hold)] ?? ''} busy={busy === draftKey(hold)} stale={error !== null}
                onDraft={value => setDrafts(previous => ({ ...previous, [draftKey(hold)]: value }))} onSend={send} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
