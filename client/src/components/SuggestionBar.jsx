import React, { useState } from 'react';
import { HIDDEN_BAR, REASON_TEXT, suggestionBarReducer } from '../utils/suggestionBar.js';
import './suggestion-bar.css';

// Pressing the bar must not take the focus from the terminal. The keyboard still reaches its buttons.
const keepFocus = event => event.preventDefault();

/**
 * The suggested next prompt below a terminal. `state` is the backend's last `suggestion_state` or
 * null, `inserting` whether an insertion is under way. It binds no key: the terminal owns the shortcut.
 */
export default function SuggestionBar({ state, inserting, onInsert, onDismiss }) {
  const [dismissedId, setDismissedId] = useState(null);
  const { view, id, text, reason, inserting: busy } = [
    ...(dismissedId === null ? [] : [{ type: 'dismissed', id: dismissedId }]),
    { type: 'message', message: state },
    { type: 'inserting', value: inserting },
  ].reduce(suggestionBarReducer, HIDDEN_BAR);
  if (view === 'hidden') return null;

  const dismiss = () => {
    setDismissedId(id);
    onDismiss();
  };
  const pending = view === 'pending';
  return (
    <div className="suggestion-bar" role="status" aria-label="Suggested next prompt" data-state={view} onMouseDown={keepFocus}>
      {reason !== null ? (
        <>
          <span className="suggestion-bar-reason">{`Suggestion unavailable · ${REASON_TEXT[reason]}`}</span>
          <div className="suggestion-bar-actions">
            <button type="button" onClick={() => onDismiss()}>Dismiss</button>
          </div>
        </>
      ) : (
        <>
          <div className="suggestion-bar-body">
            <div className="suggestion-bar-label"><span aria-hidden="true">✦ </span>Suggested next prompt</div>
            <div className="suggestion-bar-text">{pending ? 'Preparing a suggestion…' : text}</div>
          </div>
          {/* While pending the buttons only hold their place, so that the terminal is resized once. */}
          <div className="suggestion-bar-actions" style={pending ? { visibility: 'hidden' } : undefined}>
            <button type="button" className="suggestion-bar-insert" disabled={pending || busy} aria-keyshortcuts="Control+Shift+Space" onClick={() => onInsert()}>
              Insert <kbd>Ctrl+Shift+Space</kbd>
            </button>
            <button type="button" disabled={pending || busy} onClick={dismiss}>Dismiss</button>
          </div>
        </>
      )}
    </div>
  );
}
