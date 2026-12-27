import React, { createContext, useContext, useState, useCallback, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { TOAST_CORNER, measureToastPosition, samePosition } from '../utils/toastPosition.js';

const ToastContext = createContext(null);

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}

const MAX_TOASTS = 4;
const DURATIONS = { success: 3000, error: 6000, warning: 5000 };

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const idRef = useRef(0);

  const removeToast = useCallback((id) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  const showToast = useCallback(({ type = 'success', message }) => {
    const id = ++idRef.current;
    setToasts(prev => {
      const next = [...prev, { id, type, message }];
      // Evict oldest if over max
      return next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next;
    });
    setTimeout(() => removeToast(id), DURATIONS[type] || 3000);
    return id;
  }, [removeToast]);

  return (
    <ToastContext.Provider value={{ showToast }}>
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

  return (
    <div style={{
      pointerEvents: 'auto',
      flexShrink: 0,
      padding: '10px 14px',
      borderRadius: 8,
      background: colors.bg,
      border: `1px solid ${colors.border}`,
      color: colors.text,
      fontSize: '12px',
      fontFamily: 'var(--font-mono)',
      maxWidth: 360,
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
      animation: 'toastIn 0.2s ease-out',
    }}>
      <span style={{ flex: 1 }}>{toast.message}</span>
      <button
        onClick={() => onDismiss(toast.id)}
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
