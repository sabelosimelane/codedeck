import { useEffect, useState } from 'react';
import { listAgentReliability } from '../utils/pipelinesApi';
import { useToast } from '../components/ToastContext';

/**
 * Every saved agent's reliability while `active`: `null` while reading, then `{ rows, error }`.
 * A failed read is toasted once per read; `version` reads again.
 */
export function useAgentReliability(active, version) {
  const { showToast } = useToast();
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    listAgentReliability({ signal: controller.signal }).then(
      rows => { if (!controller.signal.aborted) setState({ rows, error: null }); },
      error => {
        if (controller.signal.aborted) return;
        setState({ rows: null, error });
        showToast({ type: 'error', message: error.message || 'Agent reliability could not be read' });
      },
    );
    return () => controller.abort();
    // showToast is stable for the provider's lifetime; reading again on a new one is not wanted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, version]);
  return state;
}
