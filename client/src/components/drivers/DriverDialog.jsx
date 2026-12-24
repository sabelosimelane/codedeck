import React, { useEffect, useRef } from 'react';
import { Dialog } from '../ui/index.jsx';

const FOCUSABLE = 'button:not(:disabled), textarea:not(:disabled), select:not(:disabled), input:not(:disabled), a[href]';

/** The shared dialog, holding the keyboard: a key pressed in it must never reach the terminal behind. */
export default function DriverDialog({ children, ...dialog }) {
  const contentRef = useRef(null);
  useEffect(() => {
    const box = contentRef.current.closest('[role="dialog"]');
    box.tabIndex = -1;
    if (!box.contains(document.activeElement)) box.focus();
    let latest = document.activeElement;
    // A terminal takes the focus back by itself, for example when the window becomes active again.
    const onFocus = event => {
      if (box.contains(event.target)) latest = event.target;
      else (latest.isConnected && !latest.disabled ? latest : box).focus();
    };
    const onKey = event => {
      if (event.key !== 'Tab') return;
      const stops = [...box.querySelectorAll('*')].filter(element => element.matches(FOCUSABLE));
      const at = document.activeElement;
      const outside = !box.contains(at);
      const last = event.shiftKey ? stops[0] : stops.at(-1);
      if (stops.length > 0 && !outside && at !== last && !(event.shiftKey && at === box)) return;
      event.preventDefault();
      (stops.length === 0 ? box : event.shiftKey ? stops.at(-1) : stops[0]).focus();
    };
    document.addEventListener('focusin', onFocus);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('keydown', onKey);
    };
  }, []);
  return <Dialog {...dialog}><div ref={contentRef} className="driver-dialog">{children}</div></Dialog>;
}
