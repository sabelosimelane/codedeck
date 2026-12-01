import { useEffect, useState } from 'react';
import { listAssistantActivity } from '../utils/assistantApi.js';

/** Non-idle assistant activity keyed by project, refreshed from the backend. */
export function useAssistantActivity(showToast) {
  const [activity, setActivity] = useState(() => new Map());
  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let errorReported = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const rows = await listAssistantActivity();
        const next = new Map();
        for (const row of rows) {
          if (typeof row.project !== 'string' || !row.project.trim()) throw new Error('assistant activity project must be a non-blank string');
          if (!['answering', 'background', 'idle'].includes(row.state) || !Array.isArray(row.background)) throw new Error(`assistant activity for ${row.project} must have a valid state and background`);
          if (row.state !== 'idle') next.set(row.project, { state: row.state, background: row.background });
        }
        if (!disposed) { setActivity(next); errorReported = false; }
      } catch (failure) {
        if (!disposed && !errorReported) { errorReported = true; showToast({ type: 'error', message: failure.message }); }
      } finally { inFlight = false; }
    };
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => { disposed = true; clearInterval(timer); };
  }, [showToast]);
  return activity;
}
