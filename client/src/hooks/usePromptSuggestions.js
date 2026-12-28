import { useEffect, useLayoutEffect, useState } from 'react';
import {
  isPassiveTerminalReport, requireActionMessage, requireFocusMessage, requireInsertMessage, requireStateMessage,
} from '../../../shared/suggestion-protocol.mjs';

const isAdvice = state => state !== null && ['pending', 'visible'].includes(state.state);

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
    if (next === active) return;
    active = next;
    if (!active) clearForTerminalChange();
    report();
  }
  function forget(socket) {
    ws = socket;
    supported = false;
    controller = false;
    active = false;
    clearForTerminalChange();
    outdated = false;
  }

  function sendAction(action) {
    if (!canUseTerminal() || state?.state !== 'visible' || accepted !== null) return false;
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
      if (isPassiveTerminalReport(data)) return;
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
      if (!active) return;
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
