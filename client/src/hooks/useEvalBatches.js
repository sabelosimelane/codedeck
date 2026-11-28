import { createContext, useContext, useEffect, useState } from 'react';
import { useToast } from '../components/ToastContext';
import { getEvalBatch, listEvalBatches } from '../utils/evalsApi';
import { shortEvalDuration } from '../utils/evalQualification';

const STARTED = 'codedeck-eval-batches-started';
const POLL_MS = 5000;
const EMPTY = [];
export const EvalBatchesContext = createContext({ working: EMPTY });

export function noteEvalBatchesStarted(batches) {
  window.dispatchEvent(new CustomEvent(STARTED, { detail: batches }));
}

export function useWorkingEvalBatches() {
  return useContext(EvalBatchesContext).working;
}

function completionToast(batch) {
  const failed = batch.cases.filter(row => row.result === 'failed').length;
  const passed = batch.cases.filter(row => row.result === 'passed');
  const prefix = `${batch.agentName} · ${batch.role}: `;
  if (failed) return { type: 'warning', message: `${prefix}failed ${failed} of ${batch.cases.length}` };
  if (passed.length !== batch.cases.length) return { type: 'warning', message: `${prefix}incomplete` };
  const time = passed.reduce((sum, row) => sum + row.medianActiveMs, 0);
  return { type: 'success', message: `${prefix}qualified in ${shortEvalDuration(time)}` };
}

/** Observe batch IDs present while the desktop app is open. */
export function useEvalBatches() {
  const { showToast } = useToast();
  const [working, setWorking] = useState(EMPTY);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const known = new Map();
    let timer;
    let reading = false;

    const read = async () => {
      if (reading || signal.aborted) return;
      clearTimeout(timer);
      reading = true;
      try {
        const queued = await listEvalBatches({ state: 'queued', signal });
        const running = await listEvalBatches({ state: 'running', signal });
        if (signal.aborted) return;
        const current = new Map([...queued, ...running].map(batch => [batch.id, batch]));
        for (const batch of current.values()) known.set(batch.id, batch);
        for (const [id] of [...known]) {
          if (current.has(id)) continue;
          const batch = await getEvalBatch(id, { signal });
          if (signal.aborted) return;
          if (batch.state === 'done' || batch.state === 'cancelled') {
            known.delete(id);
            if (batch.state === 'done') showToast(completionToast(batch));
          } else {
            known.set(id, batch);
          }
        }
        setWorking([...known.values()]);
      } catch (error) {
        if (!signal.aborted) console.error('Could not read evaluations', error.message);
      } finally {
        reading = false;
        if (!signal.aborted && known.size > 0) timer = setTimeout(read, POLL_MS);
      }
    };

    const started = ({ detail }) => {
      for (const batch of detail) known.set(batch.id, batch);
      setWorking([...known.values()]);
      read();
    };
    window.addEventListener(STARTED, started);
    read();
    return () => {
      window.removeEventListener(STARTED, started);
      clearTimeout(timer);
      controller.abort();
    };
  }, [showToast]);

  return { working };
}
