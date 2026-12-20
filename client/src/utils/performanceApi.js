import { validatePerformancePage } from '../../../shared/workflow-performance.mjs';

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

export async function performanceCards({ page, size, signal, workflowId, purpose, level, runId, scope }) {
  const params = new URLSearchParams({ page, size });
  for (const [key, value] of Object.entries({ workflowId, purpose, level, runId, scope })) {
    if (value !== undefined && value !== '') params.set(key, value);
  }
  return validatePerformancePage(await request(performanceBase + '?' + params, { signal }), 'cards');
}

export async function performanceRuns({ workflowId, revision, purpose, page, size, signal }) {
  const params = new URLSearchParams({ workflowId, revision, purpose, page, size });
  return validatePerformancePage(await request(performanceBase + '/runs?' + params, { signal }), 'runs');
}
