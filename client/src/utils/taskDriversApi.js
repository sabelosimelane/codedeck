// Driver workflows and task-scoped drivers. Every fetch checks res.ok and never retries a Start.
import { DRIVER_LIMITS, normalizeText, storedEffortError, uuidError } from '../../../shared/terminal-driver.mjs';
import { DRIVER_WORKFLOW_IDS, TASK_DRIVER_WORKER_ROLES, taskDriverStartErrors } from '../../../shared/driver-workflows.mjs';

const FALLBACK = 'Something went wrong. Please try again.';
const TIMEOUT_MS = 10_000;

export class TaskDriverApiError extends Error {
  constructor(kind, message, { status = 0, errors = [] } = {}) {
    super(message);
    this.name = 'TaskDriverApiError';
    this.kind = kind;
    this.status = status;
    this.errors = errors;
  }
}

export const outcomeUnknown = error => !(error instanceof TaskDriverApiError) || error.kind !== 'refused' || error.status >= 500;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function request(url, { method = 'GET', body, status = 200, signal } = {}) {
  if (signal?.aborted) throw new TaskDriverApiError('cancelled', 'The request was cancelled');
  const controller = new AbortController();
  let ending = null;
  const end = kind => { ending ??= kind; controller.abort(); };
  const cancel = () => end('cancelled');
  const timer = setTimeout(() => end('timeout'), TIMEOUT_MS);
  signal?.addEventListener('abort', cancel);
  try {
    const response = await fetch(url, {
      method, signal: controller.signal, cache: 'no-store',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => { throw new TaskDriverApiError('network', 'Server unreachable'); });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      if (ending !== null) throw new TaskDriverApiError(ending, 'Ended');
      throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
    }
    if (!response.ok) {
      const message = typeof payload?.message === 'string' && payload.message.trim() !== ''
        ? payload.message
        : typeof payload?.error === 'string' && payload.error.trim() !== '' ? payload.error : FALLBACK;
      throw new TaskDriverApiError('refused', message, { status: response.status, errors: Array.isArray(payload?.errors) ? payload.errors : [] });
    }
    if (response.status !== status) throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
    return payload;
  } catch (error) {
    if (ending === 'timeout') throw new TaskDriverApiError('timeout', 'The server did not answer within 10 seconds');
    if (ending === 'cancelled') throw new TaskDriverApiError('cancelled', 'The request was cancelled');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

function parseWorker(value) {
  if (!isObject(value) || !TASK_DRIVER_WORKER_ROLES.includes(value.role) || uuidError(value.agentId) || typeof value.agentName !== 'string') {
    throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  }
  return value;
}

export function parseTaskDriver(value) {
  if (!isObject(value) || uuidError(value.id) || uuidError(value.taskId) || !DRIVER_WORKFLOW_IDS.includes(value.workflowId)) {
    throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  }
  if (typeof value.objective !== 'string' || !Array.isArray(value.workers) || value.workers.length !== 3) {
    throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  }
  value.workers.forEach(parseWorker);
  return value;
}

export async function listDriverWorkflows({ signal } = {}) {
  const body = await request('/api/driver-workflows', { signal });
  if (!Array.isArray(body?.data) || body.data.length === 0) throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  return body.data;
}

export async function latestTaskDriver(taskId, { signal } = {}) {
  if (uuidError(taskId)) throw new TypeError('task driver request: taskId must be a UUID');
  const body = await request(`/api/task-drivers?taskId=${encodeURIComponent(taskId)}`, { signal });
  if (!Array.isArray(body?.data)) throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  return body.data[0] ? parseTaskDriver(body.data[0]) : null;
}

export async function getTaskDriver(id, { signal } = {}) {
  if (uuidError(id)) throw new TypeError('task driver request: id must be a UUID');
  return parseTaskDriver(await request(`/api/task-drivers/${id}`, { signal }));
}

export async function getTaskDriverTurns(id, { signal } = {}) {
  if (uuidError(id)) throw new TypeError('task driver request: id must be a UUID');
  const body = await request(`/api/task-drivers/${id}/turns`, { signal });
  if (!Array.isArray(body?.data)) throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  return body.data;
}

export async function startTaskDriver(body, { signal } = {}) {
  const errors = taskDriverStartErrors(body);
  if (errors.length > 0) throw new TaskDriverApiError('refused', 'One or more fields failed validation.', { status: 400, errors });
  const driver = parseTaskDriver(await request('/api/task-drivers', { method: 'POST', body, status: 201, signal }));
  if (driver.taskId !== body.taskId || driver.objective !== normalizeText('objective', body.objective).value) {
    throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  }
  return driver;
}

export async function stopTaskDriver(id, { signal } = {}) {
  const driver = parseTaskDriver(await request(`/api/task-drivers/${id}`, { method: 'PUT', body: { state: 'stopped' }, signal }));
  if (driver.id !== id || driver.state !== 'stopped') throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  return driver;
}

export async function getTaskDriverChat(id, { signal } = {}) {
  if (uuidError(id)) throw new TypeError('task driver request: id must be a UUID');
  const body = await request(`/api/task-drivers/${id}/chat`, { signal });
  if (!Array.isArray(body?.data)) throw new TaskDriverApiError('invalid', 'The server sent an invalid driver response');
  return body.data;
}

export async function askTaskDriver(id, question, { signal } = {}) {
  if (uuidError(id)) throw new TypeError('task driver request: id must be a UUID');
  const checked = normalizeText('chatQuestion', question);
  if (checked.error !== null) throw new TaskDriverApiError('refused', checked.error, { status: 400, errors: [{ field: 'question', message: checked.error }] });
  return request(`/api/task-drivers/${id}/chat`, { method: 'POST', body: { question: checked.value }, status: 202, signal });
}

export async function replyToTaskDriver(id, answer, { signal } = {}) {
  if (typeof answer !== 'string' || answer.trim() === '') {
    throw new TaskDriverApiError('refused', 'Write a reply', { status: 400, errors: [{ field: 'answer', message: 'Write a reply' }] });
  }
  return parseTaskDriver(await request(`/api/task-drivers/${id}/replies`, { method: 'POST', body: { answer }, signal }));
}

export { DRIVER_LIMITS, storedEffortError };
