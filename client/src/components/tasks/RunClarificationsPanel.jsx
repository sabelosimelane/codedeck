import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isShown } from '../../../../shared/owner-questions.mjs';
import { ANSWER_MAX, answerClarification, getRunClarifications } from '../../utils/objectiveApi';
import { useToast } from '../ToastContext';
import './run-clarifications.css';

export const REFRESH_MS = 5000;
const STATE = { open: 'Waiting for you', answered: 'Answer stored, not yet applied', applied: 'Applied', superseded: 'Replaced' };
const NOT_WORKING = ['stopped', 'failed'];

function Question({ item, draft, onDraft, onSend, busy, stale, fieldRef }) {
  const id = item.boardQuestionId;
  const open = item.state === 'open';
  const blank = draft.trim() === '';
  const submit = () => { if (!busy && !stale && !blank) onSend(item, { answer: draft.trim() }); };
  const details = (
    <>
      <div className="task-question-head">
        <strong>{`${id} · ${item.prompt}`}</strong>
        <span role="status" data-state={item.state}>{`${id}: ${STATE[item.state]}`}</span>
      </div>
      <div className="task-question-scope">
        <span>{`Affects: ${item.targets.join(', ')}`}</span>
        {item.dependants.length > 0 && <span>{`Waiting on it: ${item.dependants.join(', ')}`}</span>}
      </div>
      {item.evidence.length > 0 && (
        <ul aria-label={`Evidence for ${id}`}>{item.evidence.map((text, i) => <li key={`${i}-${text}`}>{text}</li>)}</ul>
      )}
    </>
  );
  if (!open) {
    return (
      <li className="task-question" aria-label={`Question ${id}`}>
        {details}
        {item.answer !== null && <div>{`Your answer: ${item.answer}`}</div>}
      </li>
    );
  }
  return (
    <li className="task-question">
      <form aria-label={`Question ${id}`} onSubmit={event => { event.preventDefault(); submit(); }}>
        {details}
        {item.recommendation !== null && <div>{`Recommended: ${item.recommendation}`}</div>}
        {item.kind === 'permission' && <div className="pipeline-run-warning">An answer here grants no access by itself.</div>}
        {item.kind === 'expansion' && <div className="pipeline-run-muted">A text answer approves no additional work.</div>}
        {item.options.length > 0 && (
          <div className="task-question-actions" role="group" aria-label={`Suggested answers for ${id}`}>
            {item.options.map(option => <button key={option} type="button" disabled={busy} onClick={() => onDraft(option)}>{option}</button>)}
          </div>
        )}
        <textarea ref={fieldRef} aria-label={`Your answer to ${id}`} rows={2} maxLength={ANSWER_MAX} value={draft} readOnly={busy}
          onChange={event => onDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || !(event.ctrlKey || event.metaKey)) return;
            event.preventDefault();
            submit();
          }} />
        <div className="task-question-actions">
          <button type="submit" aria-label={`Send answer to ${id}`} title="Ctrl+Enter or Cmd+Enter" disabled={busy || stale || blank}>Send answer</button>
          {item.acceptable && !stale && (
            <button type="button" aria-label={`Accept recommendation for ${id}`} disabled={busy}
              onClick={() => onSend(item, { action: 'accept_recommendation' })}>Accept recommendation</button>
          )}
        </div>
      </form>
    </li>
  );
}

const STATE_OF_WORK = { built: 'built', building: 'being built', ready: 'ready', stuck: 'given up on, waits for a decision' };
const reasonOf = ({ state, questionIds, ruleIds, after }) => {
  if (state === 'later') return `after ${after.join(', ')}`;
  if (state !== 'held') return STATE_OF_WORK[state];
  return `waits for ${[questionIds.length > 0 && `your answer to ${questionIds.join(', ')}`, ruleIds.length > 0 && `the blocked repair ${ruleIds.join(', ')}`].filter(Boolean).join(' and ')}`;
};
const nowOf = ({ waiting, asked, boardId, items }, questions) => {
  if (waiting === null) return 'The members go on with what waits for nobody.';
  if (waiting === 'limit') return 'A limit of the run is reached. Answer the question in the terminal to go on.';
  if (waiting === 'service') return 'The members need an answer in the terminal to go on.';
  const decided = new Set(questions.filter(one => one.boardId === boardId && one.state !== 'open').map(one => one.boardQuestionId));
  const left = asked.filter(id => !decided.has(id));
  // An answer releases its items before the members go on with them.
  if (left.length > 0 && items.some(item => item.state === 'ready')) return 'What is ready is taken up as soon as the members go on.';
  return left.length > 0 ? `Nothing more can be built until you answer ${left.join(', ')}. No agent works meanwhile.` : 'Your answers are being passed on.';
};

/** What the members can go on with and what waits, side by side. */
function Work({ work, questions, working }) {
  const { items, total, budget } = work;
  const amountOf = state => items.filter(item => item.state === state).length;
  const tokens = `${budget.unknownTurns > 0 ? 'at least ' : ''}${budget.tokensUsed}${budget.tokensLimit === null ? '' : ` of ${budget.tokensLimit}`} tokens`;
  return (
    <div role="group" aria-label="Ready and waiting work" className="task-question">
      <strong>{`${amountOf('ready')} ready · ${amountOf('building')} being built · ${amountOf('held')} waiting`}</strong>
      {working && <div>{nowOf(work, questions)}</div>}
      <ul>{items.map(item => <li key={item.id}>{`${item.id} · ${item.text}: ${reasonOf(item)}`}</li>)}</ul>
      {total > items.length && <div className="pipeline-run-muted">{`${total - items.length} more items are not listed`}</div>}
      <div className="pipeline-run-muted">{`Used so far: ${budget.minutesUsed} of ${budget.minutesLimit} minutes, ${tokens}`}</div>
    </div>
  );
}

/**
 * The decisions one run's objective is waiting for from the owner. The server holds each question and
 * what an answer did; this only keeps what was typed and not yet sent.
 */
export default function RunClarificationsPanel({ runId, updatedAt, inputRequest = null, onTerminalRequest }) {
  const { showToast } = useToast();
  const [state, setState] = useState({ data: null, error: null });
  const [visibility, setVisibility] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState(() => new Set());
  const sending = useRef(new Set());
  const latest = useRef(0);
  const reading = useRef(false);
  const currentRequest = useRef(inputRequest);
  // One operation id per exact command, kept while its outcome is unknown so a repeat cannot decide twice.
  const operations = useRef(new Map());
  const fields = useRef(new Map());
  const indicator = useRef(null);
  const focusPending = useRef(false);

  const load = useCallback(async () => {
    const request = ++latest.current;
    // A previous answer can finish sending after the terminal has moved to a new request.
    const asking = currentRequest.current;
    reading.current = true;
    try {
      const data = await getRunClarifications(runId);
      if (request === latest.current) setState({ data, error: null, inputRequest: asking });
    } catch (error) {
      if (request === latest.current) setState(previous => ({ ...previous, error: error.message }));
    } finally {
      if (request === latest.current) reading.current = false;
    }
  }, [runId]);
  useEffect(() => {
    currentRequest.current = inputRequest;
    load();
  }, [load, updatedAt, inputRequest]);

  const { data, error } = state;
  // A question can be asked while the run works, so the reading goes on until nothing more can come.
  const live = error !== null || (data !== null && data.supported && data.delivery !== 'complete');
  useEffect(() => {
    if (!live) return undefined;
    const timer = setInterval(() => { if (!reading.current) load(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [live, load]);

  const items = data?.clarifications ?? [];
  // A single protected question rules out a blanket reply, even while the terminal still shows
  // an answer being delivered. An unrelated technical question can reuse the same board number.
  const checked = inputRequest !== null && state.inputRequest === inputRequest;
  const individual = checked && items.some(item => isShown(inputRequest, { ...item, id: item.boardQuestionId }));
  const shown = visibility?.inputRequest === inputRequest ? visibility.shown : individual;
  useEffect(() => {
    onTerminalRequest?.(checked && !individual && error === null ? inputRequest : null);
  }, [checked, individual, error, inputRequest, onTerminalRequest]);
  const next = items.find(item => item.questionId === data?.nextQuestionId && item.state === 'open')
    ?? items.find(item => item.state === 'open');
  useEffect(() => {
    if (!shown || !focusPending.current) return;
    focusPending.current = false;
    fields.current.get(next?.questionId)?.focus();
  });

  const send = async (item, decision) => {
    const { questionId, generation, revision, boardQuestionId: id } = item;
    if (sending.current.has(questionId)) return;
    sending.current.add(questionId);
    setBusy(new Set(sending.current));
    const body = { questionId, generation, revision, ...decision };
    const identity = JSON.stringify(body);
    if (!operations.current.has(identity)) operations.current.set(identity, crypto.randomUUID());
    try {
      await answerClarification(runId, { operationId: operations.current.get(identity), ...body });
      operations.current.delete(identity);
      if (decision.answer !== undefined) setDrafts(previous => ({ ...previous, [questionId]: '' }));
      showToast({ type: 'success', message: decision.answer === undefined ? `Recommendation accepted for ${id}` : `Answer sent for ${id}` });
      await load();
    } catch (failure) {
      if (failure.status >= 400 && failure.status < 500) operations.current.delete(identity);
      showToast({ type: 'error', message: `Could not send the answer for ${id}: ${failure.message}` });
      if (failure.status === 409) await load();
    } finally {
      sending.current.delete(questionId);
      setBusy(new Set(sending.current));
    }
  };

  if (error !== null && items.length === 0) {
    return (
      <div className="task-questions">
        <div role="alert" className="pipeline-run-danger">{`Your questions could not be loaded: ${error}`}</div>
        <button type="button" onClick={load}>Retry</button>
      </div>
    );
  }
  if (items.length === 0) return null;

  const question = item => (
    <Question key={item.questionId} item={item} draft={drafts[item.questionId] ?? ''} busy={busy.has(item.questionId)}
      stale={error !== null} onSend={send}
      onDraft={value => setDrafts(previous => ({ ...previous, [item.questionId]: value }))}
      fieldRef={node => { if (node) fields.current.set(item.questionId, node); else fields.current.delete(item.questionId); }} />
  );
  const ordered = [...items.filter(item => item.state === 'open'), ...items.filter(item => item.state !== 'open')];
  const required = ordered.filter(item => item.kind !== 'expansion');
  const optional = ordered.filter(item => item.kind === 'expansion');
  const amount = value => value ?? 'unknown';

  return (
    <div className="task-questions-box">
      <button ref={indicator} type="button" className="task-questions-indicator" aria-expanded={shown} data-waiting={data.openQuestions > 0 || undefined}
        onClick={() => {
          focusPending.current = true;
          setVisibility({ inputRequest, shown: true });
          if (shown) fields.current.get(next?.questionId)?.focus();
        }}>
        {data.openQuestions > 0 ? `Needs your input: ${data.openQuestions}${next ? ` · ${next.targets[0]}` : ''}` : 'Needs your input: nothing open'}
      </button>
      {error !== null && <div role="alert" className="pipeline-run-danger">{`The questions shown may be out of date: ${error}`}</div>}
      {shown && (
        <section aria-label="Needs your input" className="task-questions">
          <div className="task-question-head">
            <span className="pipeline-run-muted">
              {`Requested ${data.requested} · Verified ${data.verified} · Waiting ${amount(data.held)} · Deferred ${data.deferred} · Also verified ${data.extraVerified}`}
            </span>
            <span className="task-question-actions">
              <button type="button" aria-label="Refresh questions" onClick={load}>Refresh</button>
              <button type="button" onClick={() => { setVisibility({ inputRequest, shown: false }); indicator.current.focus(); }}>Hide questions</button>
            </span>
          </div>
          {NOT_WORKING.includes(data.delivery) && (
            <div className="pipeline-run-warning">This run is not working: an answer waits until you press Resume.</div>
          )}
          <ul className="task-questions-list">{required.map(question)}</ul>
          {optional.length > 0 && (
            <div role="group" aria-label="Optional additional work">
              <strong>Optional additional work</strong>
              <ul className="task-questions-list">{optional.map(question)}</ul>
            </div>
          )}
          {data.work && <Work work={data.work} questions={items} working={!NOT_WORKING.includes(data.delivery) && data.delivery !== 'complete'} />}
        </section>
      )}
    </div>
  );
}
