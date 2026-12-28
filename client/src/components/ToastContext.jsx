import React, { createContext, useContext, useState, useCallback, useId, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { TOAST_CORNER, measureToastPosition, samePosition } from '../utils/toastPosition.js';
import { DRIVER_LIMITS, normalizeText } from '../../../shared/terminal-driver.mjs';
import { Button, TextArea } from './ui/index.jsx';

const ToastContext = createContext(null);

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}

const MAX_TRANSIENT_TOASTS = 4;
const DURATIONS = { success: 3000, error: 6000, warning: 5000 };

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const idRef = useRef(0);

  const removeToast = useCallback((id) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  const showToast = useCallback(({ type = 'success', message, detail, action, reply }) => {
    if (reply !== undefined && typeof reply !== 'function') throw new Error('Toast reply must be a function');
    const id = ++idRef.current;
    setToasts(prev => {
      const next = [...prev, { id, type, message, detail, action, reply }];
      // A question can contain a draft. Only transient notices can expire or be evicted.
      if (next.filter(t => !t.reply).length > MAX_TRANSIENT_TOASTS) {
        next.splice(next.findIndex(t => !t.reply), 1);
      }
      return next;
    });
    if (!reply) setTimeout(() => removeToast(id), detail ? 20_000 : DURATIONS[type] || 3000);
    return id;
  }, [removeToast]);

  return (
    <ToastContext.Provider value={{ showToast, dismissToast: removeToast }}>
      {children}
      <ToastContainer toasts={toasts} onDismiss={removeToast} />
    </ToastContext.Provider>
  );
}

// ─── Toast Container ────────────────────────────────────────────────

const COLORS = {
  success: { bg: 'var(--toast-success-bg)', border: 'var(--toast-success-border)', text: 'var(--toast-success-text)' },
  error:   { bg: 'var(--toast-error-bg)', border: 'var(--toast-error-border)', text: 'var(--toast-error-text)' },
  warning: { bg: 'var(--toast-warning-bg)', border: 'var(--toast-warning-border)', text: 'var(--toast-warning-text)' },
};

function ToastContainer({ toasts, onDismiss }) {
  if (toasts.length === 0) return null;
  return <ToastStack toasts={toasts} onDismiss={onDismiss} />;
}

/** Mounted only while there is a notification, so nothing is measured without one. */
function ToastStack({ toasts, onDismiss }) {
  const stackRef = useRef(null);
  const [position, setPosition] = useState(TOAST_CORNER);
  const scrolls = position.maxHeight !== null;
  const newestId = toasts[toasts.length - 1].id;

  // Read every frame: a dragged divider or a tab switch moves a suggestion bar without any event for it.
  useLayoutEffect(() => {
    let placed = measureToastPosition(stackRef.current);
    setPosition(placed);
    const follow = () => {
      frame = requestAnimationFrame(follow);
      const next = measureToastPosition(stackRef.current);
      if (samePosition(placed, next)) return;
      placed = next;
      flushSync(() => setPosition(next)); // drawn in this frame, together with the bar that moved
    };
    let frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, []);

  // The newest is at the top, which a reversed column reaches with a negative offset.
  useLayoutEffect(() => {
    if (scrolls) stackRef.current.scrollTop = -stackRef.current.scrollHeight;
  }, [scrolls, newestId]);

  return (
    <div ref={stackRef} className="toast-stack" style={{
      position: 'fixed',
      bottom: position.bottom,
      right: position.right,
      zIndex: 9999,
      display: 'flex',
      flexDirection: 'column-reverse',
      gap: 8,
      pointerEvents: scrolls ? 'auto' : 'none',
      ...(scrolls ? { maxHeight: position.maxHeight, overflowX: 'hidden', overflowY: 'auto' } : {}),
    }}>
      {toasts.map(toast => (
        <Toast key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function Toast({ toast, onDismiss }) {
  const colors = COLORS[toast.type] || COLORS.success;
  const dismiss = () => onDismiss(toast.id);
  const action = toast.action && (
    <button type="button" style={{ marginTop: toast.reply ? 0 : 10, textDecoration: 'underline', color: 'inherit' }}
      onClick={() => { if (toast.action.onClick() !== false) dismiss(); }}>{toast.action.label}</button>
  );

  return (
    <div role={toast.detail ? 'alert' : undefined} style={{
      pointerEvents: 'auto',
      flexShrink: 0,
      padding: '10px 14px',
      borderRadius: 8,
      background: colors.bg,
      border: `1px solid ${colors.border}`,
      color: colors.text,
      fontSize: '12px',
      fontFamily: 'var(--font-mono)',
      maxWidth: toast.detail ? 'min(440px, calc(100vw - 32px))' : 360,
      display: 'flex',
      alignItems: toast.reply ? 'flex-start' : 'center',
      gap: 10,
      boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
      animation: 'toastIn 0.2s ease-out',
    }}>
      <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
        <span style={{ fontWeight: toast.detail ? 600 : undefined }}>{toast.message}</span>
        {toast.detail && (
          <div style={{ marginTop: 8, whiteSpace: 'pre-wrap', maxHeight: '32vh', overflowY: 'auto', fontFamily: 'var(--font-sans)', fontSize: 14, lineHeight: 1.45 }}>
            {toast.detail}
          </div>
        )}
        {toast.reply ? (
          <ReplyComposer reply={async answer => { await toast.reply(answer); dismiss(); }}>
            {action}
          </ReplyComposer>
        ) : action}
      </div>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss notification"
        title="Dismiss notification"
        style={{
          padding: 2,
          color: colors.text,
          opacity: 0.6,
          fontSize: '14px',
          lineHeight: 1,
          flexShrink: 0,
        }}
      >
        ×
      </button>
    </div>
  );
}

const stopPropagation = event => event.stopPropagation();

export function ReplyComposer({ reply, children }) {
  if (typeof reply !== 'function') throw new Error('Driver reply must be a function');
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState('ready');
  const [error, setError] = useState(null);
  const hintId = useId();
  const answer = normalizeText('reason', draft);
  const invalid = draft.length > 0 && answer.error !== null;
  const submitted = useRef(false);
  const locked = status !== 'ready';

  const send = async () => {
    if (submitted.current || answer.error) return;
    submitted.current = true;
    setStatus('sending');
    setError(null);
    try {
      await reply(answer.value);
      setStatus('sent');
    } catch (err) {
      submitted.current = false;
      const field = err.status === 400 && err.errors?.find(item => item.field === 'answer');
      setError(field?.message ?? err.message);
      setStatus('ready');
    }
  };

  return (
    <div data-driver-reply="" onKeyDown={stopPropagation} onKeyUp={stopPropagation} onPaste={stopPropagation}
      style={{ display: 'grid', gap: 7, marginTop: 12, fontFamily: 'var(--font-sans)', fontSize: 13 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <strong>Your reply</strong>
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>{draft.trim().length} / {DRIVER_LIMITS.reason}</span>
      </div>
      <TextArea label="Your reply" aria-describedby={hintId} rows={2} disabled={locked}
        value={draft} onChange={setDraft} invalid={invalid} />
      <span id={hintId} style={{ fontSize: 12 }}>Your reply goes to the driver and its AI provider.</span>
      {(invalid || error) && <span className="ui-field-error" role="alert">{invalid ? answer.error : error}</span>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        {children}
        <Button variant="primary" size="small" style={{ marginLeft: 'auto' }}
          disabled={locked || !!answer.error} onClick={send}>
          {status === 'sending' ? 'Sending…' : status === 'sent' ? 'Sent' : 'Send reply'}
        </Button>
      </div>
    </div>
  );
}
