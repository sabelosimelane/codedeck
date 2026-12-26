import { validatePerformancePage } from '../../../shared/workflow-performance.mjs';
import { validateComponentPage } from '../../../shared/component-performance.mjs';

async function request(path, options) {
  const response = await fetch('/api/pipelines' + path, options);
  const body = await response.json();
  if (!response.ok) {
    const message = [body?.detail, body?.message].find((value) => typeof value === 'string' && value.trim());
    throw Object.assign(new Error(message || 'Performance request failed (' + response.status + ')'), {
      status: response.status,
    });
  }
  return body;
}

const performanceBase = '/improvements/performance';

// A missing side of the period is open and is not sent.
function addPeriod(params, period) {
  if (!period) return;
  for (const side of ['from', 'to']) if (period[side] !== null) params.set(side, period[side]);
}

export async function performanceCards({
  page,
  size,
  signal,
  workflowId,
  purpose,
  level,
  runId,
  scope,
  period = null,
}) {
  const params = new URLSearchParams({ page, size });
  for (const [key, value] of Object.entries({ workflowId, purpose, level, runId, scope })) {
    if (value !== undefined && value !== '') params.set(key, value);
  }
  addPeriod(params, period);
  const body = await request(performanceBase + '?' + params, { signal });
  return validatePerformancePage(body, 'cards', period);
}

export async function performanceRuns({ workflowId, revision, purpose, page, size, signal, period = null }) {
  const params = new URLSearchParams({ workflowId, revision, purpose, page, size });
  addPeriod(params, period);
  const body = await request(performanceBase + '/runs?' + params, { signal });
  return validatePerformancePage(body, 'runs', period);
}

export async function performanceComponents({ workflowId, revision, purpose, kind, runId, page, size, signal }) {
  const params = new URLSearchParams({ workflowId, revision, purpose, page, size });
  if (runId !== null) params.set('runId', runId);
  if (kind !== '') params.set('kind', kind);
  return validateComponentPage(await request(performanceBase + '/components?' + params, { signal }));
}
