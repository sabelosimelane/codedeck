import { useEffect, useLayoutEffect, useState } from 'react';
import {
  preservesSuggestion, requireActionMessage, requireFocusMessage, requireInsertMessage, requireStateMessage,
} from '../../../shared/suggestion-protocol.mjs';

const isAdvice = state => state !== null && ['pending', 'visible'].includes(state.state);
// A bar without a suggestion: why it could not be asked for, or that the advisor had none. It has no
// ID, so a dismissed one is known by its reason, or by its state where it has no reason.
const isNotice = state => ['withheld', 'failed', 'declined'].includes(state?.state);
const noticeKey = state => state.reason ?? state.state;

function requireField(field, valid, expected) {
  if (!valid) throw new TypeError(`prompt suggestions: ${field} must be ${expected}`);
}

/** Tells the backend which pane has the user's attention, and keeps the last state it answered. */
function createReporter(show) {
  let ws = null;
  let supported = false;
  let controller = false;
  let eligible = false;
  // What this socket was told last. A new socket was told nothing, which means the same as false.
  let active = false;
  let inputGeneration = 0;
  let typing = false;
  let state = null;
  let dismissedNotice = null;
  let accepted = null;
  let onInsert;
  let onRefused;
  // Advice was cleared here, and its answer may still be on its way: only a new request counts.
  let outdated = false;

  function apply(next) {
    state = next;
    show({ state, inserting: accepted !== null });
  }
  function clear() {
    accepted = null;
    if (isAdvice(state)) outdated = true;
    apply(null);
  }
  function clearForTerminalChange() {
    const refused = accepted !== null;
    clear();
    if (refused) onRefused?.();
  }
  function isForeground(windowFocused = document.hasFocus()) {
    return ws !== null && supported && controller && eligible
      && document.visibilityState === 'visible' && windowFocused;
  }
  function canUseTerminal() {
    return active && ws?.readyState === WebSocket.OPEN && isForeground();
  }
  function report() {
    const message = requireFocusMessage({ type: 'suggestion_focus', active, inputGeneration });
    // A socket that fails here is closing; its close handler reconnects and the focus is reported again.
    try { ws.send(JSON.stringify(message)); }
    catch (error) { console.warn(`[suggestions] focus report failed error=${error.name}`); }
  }
  function update(windowFocused = document.hasFocus()) {
    const next = isForeground(windowFocused);
    // Focus pauses the scheduler. Keep a delivered bar on its pane, but never
    // carry a pending request or an insertion across a focus change.
    if (!controller || !supported) dismissedNotice = null;
    if (!next && state !== null && (!controller || !supported || accepted !== null
      || (state.state !== 'visible' && !isNotice(state)))) clearForTerminalChange();
    if (next === active) return;
    active = next;
    report();
  }
  function forget(socket) {
    ws = socket;
    supported = false;
    controller = false;
    active = false;
    dismissedNotice = null;
    clearForTerminalChange();
    outdated = false;
  }

  function sendAction(action) {
    // Unavailable messages have no suggestion ID or server-side action.
    if (action === 'dismiss' && isNotice(state)) {
      dismissedNotice = noticeKey(state);
      clear();
      return true;
    }
    if (state?.state !== 'visible' || accepted !== null || ws?.readyState !== WebSocket.OPEN) return false;
    if (action === 'insert' && !canUseTerminal()) return false;
    const message = requireActionMessage({ type: 'suggestion_action', id: state.id, action });
    if (action === 'insert') accepted = { id: state.id, text: state.text, inputGeneration };
    try {
      ws.send(JSON.stringify(message));
    } catch (error) {
      clear();
      console.warn(`[suggestions] action failed error=${error.name}`);
      return false;
    }
    if (action === 'dismiss') clear();
    else apply(state);
    return true;
  }

  function handleInsert({ id, inputGeneration: generation }) {
    if (accepted === null || id !== accepted.id) return;
    const { text, inputGeneration: acceptedGeneration } = accepted;
    const canPaste = generation === acceptedGeneration && generation === inputGeneration && canUseTerminal();
    clear();
    let inserted = false;
    if (canPaste) {
      try { inserted = onInsert?.(text) === true; }
      catch { /* The terminal refused the paste. */ }
    }
    if (!inserted) onRefused?.();
  }

  return {
    setEligible(value) { eligible = value; update(); },
    setCallbacks(insertHandler, refusalHandler) {
      onInsert = insertHandler;
      onRefused = refusalHandler;
    },
    insert() { return sendAction('insert'); },
    dismiss() { return sendAction('dismiss'); },
    listen() {
      const onChange = () => update();
      // The document may still say it has focus while the window is losing it.
      const onBlur = () => update(false);
      document.addEventListener('visibilitychange', onChange);
      window.addEventListener('focus', onChange);
      window.addEventListener('blur', onBlur);
      return () => {
        document.removeEventListener('visibilitychange', onChange);
        window.removeEventListener('focus', onChange);
        window.removeEventListener('blur', onBlur);
      };
    },
    /** A new socket. Nothing is sent on it before its handshake. */
    bind(socket) {
      requireField('socket', typeof socket?.send === 'function', 'a terminal socket');
      forget(socket);
    },
    disconnected() { forget(null); },
    /** An older backend does not say that it knows these messages, and would refuse them. */
    session({ suggestions }) {
      requireField('session.suggestions', suggestions === undefined || typeof suggestions === 'boolean', 'true or false when present');
      supported = suggestions === true;
      update();
    },
    control(isController) {
      requireField('isController', typeof isController === 'boolean', 'true or false');
      controller = isController;
      update();
    },
    /** Call it after the input was sent: a report never goes before a key. */
    userInput(data) {
      requireField('data', typeof data === 'string' && data !== '', 'nonempty text');
      if (preservesSuggestion(data)) return;
      // #region agent log
      fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'pre-fix',hypothesisId:'H4',location:'usePromptSuggestions.js:userInput',message:'client cleared suggestion on input',data:{dataLength:data.length,state:state?.state??null,active},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
      // #endregion
      dismissedNotice = null;
      clear();
      if (typing) return;
      typing = true;
      inputGeneration += 1;
      if (active) report();
    },
    handleMessage(message) {
      if (message?.type === 'suggestion_insert') {
        handleInsert(requireInsertMessage(message));
        return;
      }
      const next = requireStateMessage(message);
      // #region agent log
      fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'pre-fix',hypothesisId:'H3',location:'usePromptSuggestions.js:handleMessage',message:'client received suggestion state',data:{state:next.state,reason:next.reason??null,active,previous:state?.state??null},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
      // #endregion
      if (!active) {
        // The server can invalidate a retained offer while the pane is unfocused.
        if (['inactive', 'finished', 'waiting'].includes(next.state)) {
          dismissedNotice = null;
          if (state !== null) clearForTerminalChange();
        }
        return;
      }
      if (isNotice(next) && noticeKey(next) === dismissedNotice) return;
      dismissedNotice = null;
      if (next.state === 'pending') outdated = false;
      if (next.state === 'visible' && outdated) return;
      const refused = accepted !== null && (
        next.state !== 'visible' || next.id !== accepted.id || next.text !== accepted.text
      );
      if (refused) {
        accepted = null;
        outdated = next.state !== 'pending';
      }
      if (isAdvice(next)) typing = false;
      apply(next.state === 'visible' && outdated ? null : next);
      if (refused) onRefused?.();
    },
  };
}

/**
 * `eligible` says whether this pane is the active one of the visible tab and takes input. `state` is
 * the backend's last valid `suggestion_state`, or null. The callbacks never change; the terminal
 * feeds them from its socket.
 */
export function usePromptSuggestions({ eligible, onInsert, onRefused }) {
  requireField('eligible', typeof eligible === 'boolean', 'true or false');
  requireField('onInsert', onInsert === undefined || typeof onInsert === 'function', 'a function when present');
  requireField('onRefused', onRefused === undefined || typeof onRefused === 'function', 'a function when present');
  const [view, show] = useState({ state: null, inserting: false });
  const [reporter] = useState(() => createReporter(show));
  useEffect(() => reporter.listen(), [reporter]);
  useLayoutEffect(() => { reporter.setCallbacks(onInsert, onRefused); }, [reporter, onInsert, onRefused]);
  useLayoutEffect(() => { reporter.setEligible(eligible); }, [reporter, eligible]);
  const { bind, session, control, disconnected, userInput, handleMessage, insert, dismiss } = reporter;
  return { ...view, bind, session, control, disconnected, userInput, handleMessage, insert, dismiss };
}
