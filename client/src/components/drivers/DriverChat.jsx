import React, { useEffect, useRef, useState } from 'react';
import { LoaderCircle, MessageCircle } from 'lucide-react';
import { Button, Note, TextArea } from '../ui/index.jsx';
import NoteContent from '../tasks/NoteContent.jsx';
import '../tasks/task-view.css';
import { DRIVER_LIMITS, normalizeText } from '../../../../shared/terminal-driver.mjs';
import { askDriver, getDriverChat } from '../../utils/terminalDriversApi.js';

const POLL_MS = 2_000;
// The count matters only when a question comes near its limit.
const COUNT_FROM = DRIVER_LIMITS.chatQuestion * 0.8;

/** The chat as the server has it, read again every two seconds while an answer is awaited. */
function useDriverChat(id, readChat) {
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
      const exchanges = await readChat(id, { signal });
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

const clock = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** An answer can take minutes, so the loader also shows how long it has been. */
function Thinking({ looking, since }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="driver-chat-thinking">
      <span className="driver-chat-dots" aria-hidden="true"><i /><i /><i /></span>
      <span>{looking}</span>
      <span className="driver-chat-elapsed" aria-hidden="true">{clock(Math.max(0, Math.floor((now - Date.parse(since)) / 1_000)))}</span>
    </div>
  );
}

function Exchange({ exchange, agentName, looking }) {
  return (
    <li>
      <p className="driver-text driver-chat-question">{exchange.question}</p>
      {exchange.status === 'pending' && <Thinking looking={looking} since={exchange.createdAt} />}
      {exchange.status === 'answered' && (
        <div className="driver-chat-answer">
          <span className="driver-chat-author">{agentName}</span>
          <NoteContent content={exchange.answer} />
        </div>
      )}
      {exchange.status === 'failed' && <Note tone="warning">{exchange.failure}</Note>}
    </li>
  );
}

const TERMINAL_CHAT = {
  get: getDriverChat,
  ask: askDriver,
  canAsk: driver => driver.currentTerminal,
  looking: agentName => `${agentName} is looking at the session…`,
  empty: 'Ask what the driver makes of the session, for example whether it is going in the right direction.',
  gone: 'Nothing was asked about this session.',
  disclosure: 'The driver’s AI provider gets your question with the objective, the turns and the terminal text. It changes nothing in the terminal or in what the driver does.',
  unavailable: 'The terminal is gone, so the driver cannot look at it any more.',
};

/** Questions of the owner about a driven session or a task run. Asking changes nothing the driver does. */
export default function DriverChat({ driver, visible, chat = TERMINAL_CHAT }) {
  const { exchanges, error: readError, waiting, refresh } = useDriverChat(driver.id, chat.get);
  const canAsk = chat.canAsk(driver);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState(null);
  const submitted = useRef(false);
  const scrollRef = useRef(null);
  const composerRef = useRef(null);

  const last = exchanges?.at(-1);
  const progress = `${last?.seq}:${last?.status}`;
  // The last question goes to the top, so that a long answer is read from its beginning.
  useEffect(() => {
    const newest = scrollRef.current.querySelector('.driver-chat-exchanges > li:last-child');
    if (visible && newest) scrollRef.current.scrollTop = newest.offsetTop;
  }, [progress, visible]);

  const asking = sending || waiting;
  const wasAsking = useRef(asking);
  // Locking the question dropped the focus. Give it back, unless the owner went to another control meanwhile.
  useEffect(() => {
    const unlocked = wasAsking.current && !asking;
    wasAsking.current = asking;
    const at = document.activeElement;
    if (unlocked && visible && (at === document.body || at.disabled || at.getAttribute('role') === 'dialog')) composerRef.current.querySelector('textarea').focus();
  }, [asking, visible]);

  const question = normalizeText('chatQuestion', draft);
  const invalid = draft.trim() !== '' && question.error !== null;
  const ready = exchanges !== null && !asking && canAsk && question.error === null;

  async function send() {
    if (!ready || submitted.current) return;
    submitted.current = true;
    setSending(true);
    setRefusal(null);
    const before = last?.seq ?? 0;
    let failure = null;
    try {
      await chat.ask(driver.id, question.value);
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
      <div ref={scrollRef} className="driver-chat-scroll" role="log" aria-label="Conversation" aria-busy={asking} tabIndex={0}>
        {exchanges === null && readError === null && <p className="ui-field-hint">Reading the chat…</p>}
        {exchanges?.length === 0 && (
          <div className="driver-chat-empty">
            <MessageCircle size={16} aria-hidden="true" />
            <p>{canAsk ? chat.empty : chat.gone}</p>
          </div>
        )}
        {exchanges?.length > 0 && (
          <ol className="driver-chat-exchanges" aria-label="Questions and answers">
            {exchanges.map(exchange => <Exchange key={exchange.seq} exchange={exchange} agentName={driver.agentName} looking={chat.looking(driver.agentName)} />)}
          </ol>
        )}
      </div>
      {readError !== null && <Note tone="warning" role="status">{`The chat could not be read: ${readError.message}`}</Note>}
      <div ref={composerRef} className="driver-chat-composer" data-locked={asking || !canAsk || undefined} data-invalid={invalid || undefined}>
        <TextArea label="Ask the driver" rows={2} placeholder={waiting ? 'You can ask again when the answer is there' : 'Are we going in the right direction?'}
          value={draft} invalid={invalid} disabled={asking || !canAsk}
          onChange={value => { setDraft(value); setRefusal(null); }}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            send();
          }} />
        <div className="driver-chat-actions">
          <span>Enter to ask, Shift+Enter for a new line</span>
          {draft.trim().length > COUNT_FROM && <span className="driver-chat-count" data-over={invalid || undefined}>{`${draft.trim().length} / ${DRIVER_LIMITS.chatQuestion}`}</span>}
          <Button variant="primary" disabled={!ready} onClick={send}>
            {asking ? <><LoaderCircle className="driver-chat-spinner" size={14} aria-hidden="true" />Asking…</> : 'Ask'}
          </Button>
        </div>
      </div>
      {problem !== null && <span className="ui-field-error" role="alert">{problem}</span>}
      <p className="driver-chat-disclosure">{canAsk ? chat.disclosure : chat.unavailable}</p>
    </section>
  );
}
