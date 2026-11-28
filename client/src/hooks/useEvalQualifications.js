import { useEffect, useState } from 'react';
import { listEvalQualifications } from '../utils/evalsApi';

export function useEvalQualifications(active, version, agentId) {
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    Promise.resolve().then(() => listEvalQualifications({ agentId, signal: controller.signal })).then(
      rows => { if (!controller.signal.aborted) setState({ rows, error: null }); },
      error => { if (!controller.signal.aborted) setState({ rows: null, error }); },
    );
    return () => controller.abort();
  }, [active, version, agentId]);
  return state;
}
