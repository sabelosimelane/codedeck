// Answers of the terminal driver routes as docs/steering/api-standards.md describes them.
export const uuid = number => `${String(number).padStart(8, '0')}-0000-4000-8000-000000000000`;
export const DRIVER_ID = uuid(1);
export const AGENT_ID = uuid(2);
export const TRACE_ID = uuid(8);
export const TARGET = 'ab'.repeat(32);

const at = second => `2026-12-24T10:00:${String(second).padStart(2, '0')}.000Z`;

export const driverRow = (over = {}) => ({
  id: DRIVER_ID, sessionId: 'demo-1', objective: 'Find the cause', agentId: AGENT_ID, agentName: 'Reviewer', agentRevision: 3, effort: 'high',
  promptCap: 15, promptsSent: 2, state: 'driving', activity: 'waiting_for_agent', stopReason: null, message: null, currentTerminal: true,
  createdAt: at(0), stoppedAt: null, ...over,
});
export const stoppedRow = (over = {}) => driverRow({ state: 'stopped', activity: null, stopReason: 'owner', stoppedAt: '2026-12-24T10:05:00.000Z', ...over });

export const blockedRow = (over = {}) => driverRow({ activity: 'blocked', message: 'Approve the deploy?', ...over });

export const promptTurn = (seq, over = {}) => ({ seq, action: 'prompt', prompt: `Question ${seq}`, message: null, reason: `Why ${seq}`, status: 'sent', createdAt: at(seq), ...over });
export const closingTurn = (seq, action, over = {}) => ({ seq, action, prompt: null, message: null, reason: 'The test passes', status: 'applied', createdAt: at(seq), ...over });
/** A question to the owner of a driver that stays on. */
export const askTurn = (seq, over = {}) => closingTurn(seq, 'ask_owner', { message: 'Approve the deploy?', reason: 'It needs you', ...over });

export function envelope(data, { currentPage = 0, size = 1, totalElements = data.length } = {}) {
  return { data, page: { currentPage, size, totalElements, totalPages: Math.ceil(totalElements / size), hasNextPage: (currentPage + 1) * size < totalElements } };
}

/** `target` undefined sends no X-Driver-Target. */
export function reply(body, { status = 200, trace = TRACE_ID, type = 'application/json; charset=utf-8', target } = {}) {
  const headers = { 'Content-Type': type };
  if (trace !== null) headers['X-Trace-Id'] = trace;
  if (target !== undefined) headers['X-Driver-Target'] = target;
  return new Response(JSON.stringify(body), { status, headers });
}

const TITLES = { 400: 'Validation Error', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 413: 'Payload Too Large', 415: 'Unsupported Media Type', 500: 'Internal Server Error', 503: 'Service Unavailable' };
export function problem(status, message, over = {}) {
  return reply({
    type: 'about:blank', title: TITLES[status], status, detail: message, error: TITLES[status], message, timestamp: at(9),
    path: '/api/terminal-drivers', traceId: TRACE_ID, ...over,
  }, { status, type: 'application/problem+json; charset=utf-8' });
}

export const agentRow = (over = {}) => ({
  id: AGENT_ID, name: 'Reviewer', launchCommand: 'command codex --model gpt-6-sol', resetCommand: '/clear', revision: 3, createdAt: at(0), updatedAt: at(0), ...over,
});

/**
 * The backend's side of the driver routes and the saved agents, over records a test can change at
 * any time. `before(call)` runs ahead of each answer: return a promise to delay it, or a Response
 * to answer with that instead. Install it with `vi.stubGlobal('fetch', backend.fetch)`.
 */
export function driverBackend() {
  const backend = {
    drivers: [], turns: new Map(), agents: [agentRow()], settings: { agentId: '', effort: null, promptCap: 15 },
    // The terminals that are live and local, and the target of each.
    targets: new Map([['demo-1', TARGET]]),
    calls: [], before: () => undefined,
    find: id => backend.drivers.find(row => row.id === id),
    change(id, over) { backend.drivers = backend.drivers.map(row => (row.id === id ? { ...row, ...over } : row)); },
    stop(id, stopReason = 'owner', message = stopReason === 'owner' ? null : 'It is over') {
      backend.change(id, { state: 'stopped', activity: null, stopReason, message, stoppedAt: '2026-12-24T10:05:00.000Z' });
    },
    /** The driver asks its owner and waits; `goOn` is what it does once the agent was seen at work again. */
    block(id, message = 'Approve the deploy?') { backend.change(id, { activity: 'blocked', message }); },
    goOn(id) { backend.change(id, { activity: 'waiting_for_agent', message: null }); },
    /** `[method, path and query]` of every request so far, the body third when there was one. */
    sent: (method = null) => backend.calls.filter(call => method === null || call.method === method).map(call => [call.method, call.url, ...(call.body === undefined ? [] : [call.body])]),
  };
  const page = (rows, url) => {
    const currentPage = Number(url.searchParams.get('page') ?? 0);
    const size = Number(url.searchParams.get('size') ?? 20);
    return envelope(rows.slice(currentPage * size, (currentPage + 1) * size), { currentPage, size, totalElements: rows.length });
  };
  function answer({ method, url: address, body }) {
    const url = new URL(address, 'http://codedeck.test');
    const refuse = (status, message, over) => problem(status, message, { path: url.pathname, ...over });
    const [, , family, id, part] = url.pathname.split('/');
    if (url.pathname === '/api/pipelines/agents') return reply(page(backend.agents, url));
    if (family === 'terminal-driver-settings') {
      if (method === 'PUT') backend.settings = body;
      return reply(backend.settings);
    }
    if (family !== 'terminal-drivers') return null;
    if (id === undefined && method === 'POST') {
      if (backend.drivers.some(row => row.sessionId === body.sessionId && row.state === 'driving')) return refuse(409, 'This terminal is already driven');
      if (backend.targets.get(body.sessionId) !== body.target) return refuse(409, 'The terminal changed. Reopen Driver');
      const { target: _target, ...fields } = body;
      const agent = backend.agents.find(row => row.id === body.agentId);
      const row = driverRow({ ...fields, objective: body.objective.trim(), id: uuid(500 + backend.drivers.length), agentName: agent.name, promptsSent: 0 });
      backend.drivers = [row, ...backend.drivers];
      return reply(row, { status: 201 });
    }
    if (id === undefined) {
      const wanted = [...url.searchParams].filter(([name]) => ['sessionId', 'state', 'currentTerminal'].includes(name));
      const rows = backend.drivers.filter(row => wanted.every(([name, value]) => String(row[name]) === value));
      const shown = url.searchParams.get('currentTerminal') === 'true' ? backend.targets.get(url.searchParams.get('sessionId')) : undefined;
      return reply(page(rows, url), { target: shown });
    }
    const driver = backend.find(id);
    if (driver === undefined) return refuse(404, 'Driver not found');
    if (part === 'turns') return reply(page(backend.turns.get(id) ?? [
      ...Array.from({ length: driver.promptsSent }, (_, index) => promptTurn(index + 1)),
      ...(driver.activity === 'blocked' ? [askTurn(driver.promptsSent + 1, { message: driver.message })] : []),
    ], url));
    if (method === 'PUT' && driver.state === 'driving') backend.stop(id);
    return reply(backend.find(id));
  }
  backend.fetch = async (address, { method = 'GET', body, signal } = {}) => {
    const call = { method, url: address, body: body === undefined ? undefined : JSON.parse(body) };
    backend.calls.push(call);
    // Only the race below may see the abort: one that comes after the answer has nobody left to tell.
    const instead = await new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      Promise.resolve(backend.before(call)).then(resolve, reject);
    });
    return instead ?? answer(call) ?? new Response('{}', { status: 404 });
  };
  return backend;
}
