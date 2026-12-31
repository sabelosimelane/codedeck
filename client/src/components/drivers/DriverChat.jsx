import React, { useEffect, useRef, useState } from 'react';
import { Button, Note, TextArea } from '../ui/index.jsx';
import NoteContent from '../tasks/NoteContent.jsx';
import '../tasks/task-view.css';
import { DRIVER_LIMITS, normalizeText } from '../../../../shared/terminal-driver.mjs';
import { askDriver, getDriverChat } from '../../utils/terminalDriversApi.js';

const POLL_MS = 2_000;

/** The chat as the server has it, read again every two seconds while an answer is awaited. */
function useDriverChat(id) {
  const [chat, setChat] = useState({ exchanges: null, error: null });
  const signalRef = useRef(null);
  const readRef = useRef(0);
  const waiting = chat.exchanges?.at(-1)?.status === 'pending';

  /** The exchanges, or null when they could not be read; the last ones read stay on screen then. */
  async function refresh() {
    const { signal } = signalRef.current;
    readRef.current += 1;
    const read = readRef.current;
    // Only the read that began last knows of the question that was sent last.
    const isLatest = () => !signal.aborted && readRef.current === read;
    try {
      const exchanges = await getDriverChat(id, { signal });
      if (isLatest()) setChat({ exchanges, error: null });
      return exchanges;
    } catch (error) {
      if (isLatest()) setChat(current => ({ ...current, error }));
      return null;
    }
  }
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    signalRef.current = new AbortController();
    refreshRef.current();
    return () => signalRef.current.abort();
  }, [id]);
  // `chat` changes with every finished read, so each wait starts after the last read is over.
  useEffect(() => {
    if (!waiting && chat.error === null) return undefined;
    const timer = setTimeout(() => refreshRef.current(), POLL_MS);
    return () => clearTimeout(timer);
  }, [chat, waiting]);
  return { ...chat, waiting, refresh };
}

function Exchange({ exchange, agentName }) {
  return (
    <li>
      <p className="driver-text driver-chat-question">{exchange.question}</p>
      {exchange.status === 'pending' && <p className="ui-field-hint">{`${agentName} is looking at the session…`}</p>}
      {exchange.status === 'answered' && <NoteContent content={exchange.answer} />}
      {exchange.status === 'failed' && <Note tone="warning">{exchange.failure}</Note>}
    </li>
  );
}

/** Questions of the owner about a driven session, answered by the driver's agent. Asking changes nothing in the terminal. */
export default function DriverChat({ driver }) {
  const { exchanges, error: readError, waiting, refresh } = useDriverChat(driver.id);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState(null);
  const submitted = useRef(false);
  const endRef = useRef(null);

  const last = exchanges?.at(-1);
  const progress = `${last?.seq}:${last?.status}`;
  useEffect(() => { endRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [progress]);

  const question = normalizeText('chatQuestion', draft);
  const invalid = draft.trim() !== '' && question.error !== null;
  const ready = exchanges !== null && !waiting && !sending && driver.currentTerminal && question.error === null;

  async function send() {
    if (!ready || submitted.current) return;
    submitted.current = true;
    setSending(true);
    setRefusal(null);
    const before = last?.seq ?? 0;
    let failure = null;
    try {
      await askDriver(driver.id, question.value);
    } catch (error) {
      failure = error;
    }
    // The server's list says what became of it, also when its response was lost.
    const now = await refresh();
    const newest = now?.at(-1);
    if (failure === null || (newest !== undefined && newest.seq > before && newest.question === question.value)) setDraft('');
    else setRefusal(failure.errors?.find(({ field }) => field === 'question')?.message ?? failure.message);
    submitted.current = false;
    setSending(false);
  }

  const problem = invalid ? question.error : refusal;
  return (
    <section className="driver-chat" aria-label="Chat with the driver">
      {exchanges === null && readError === null && <p className="ui-field-hint">Reading the chat…</p>}
      {exchanges?.length === 0 && <p className="ui-field-hint">Ask what the driver makes of the session, for example whether it is going in the right direction.</p>}
      {exchanges?.length > 0 && (
        <ol className="driver-chat-exchanges" aria-label="Questions and answers">
          {exchanges.map(exchange => <Exchange key={exchange.seq} exchange={exchange} agentName={driver.agentName} />)}
        </ol>
      )}
      {readError !== null && <Note tone="warning" role="status">{`The chat could not be read: ${readError.message}`}</Note>}
      <TextArea label="Ask the driver" rows={2} placeholder="Are we going in the right direction?" value={draft} invalid={invalid} disabled={!driver.currentTerminal}
        onChange={value => { setDraft(value); setRefusal(null); }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          send();
        }} />
      {problem !== null && <span className="ui-field-error" role="alert">{problem}</span>}
      <div className="driver-chat-actions">
        <span className="ui-field-hint">{driver.currentTerminal
          ? 'The driver’s AI provider gets your question with the objective, the turns and the terminal text. It changes nothing in the terminal or in what the driver does.'
          : 'The terminal is gone, so the driver cannot look at it any more.'}</span>
        <span className="driver-chat-count">{`${draft.trim().length} / ${DRIVER_LIMITS.chatQuestion}`}</span>
        <Button variant="primary" size="small" disabled={!ready} onClick={send}>{sending ? 'Sending…' : 'Ask'}</Button>
      </div>
      <div ref={endRef} />
    </section>
  );
}
