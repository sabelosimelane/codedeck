import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PipelineApiError,
  cleanupRun,
  continueRun,
  createAgent,
  createWorkflow,
  deleteAgent,
  deleteWorkflow,
  getAgent,
  getPipelineSettings,
  getRun,
  getWorkflow,
  listAgents,
  listOpenRuns,
  listWorkflows,
  updateAgent,
  updatePipelineSettings,
  updateWorkflow,
  listWorktrees,
  preflightProject,
  previewDependencies,
  resumeRun,
  planRun,
  startRun,
  stopRun,
  answerRun,
  approveRun,
  sendBackRun,
  listRunDecisions,
  listRunAudit,
  listRunNotes,
} from '../pipelinesApi';
import * as pipelinesApi from '../pipelinesApi';

const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };

let originalFetch;

beforeEach(() => {
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

describe('pipelinesApi', () => {
  it.each(['not JSON', '{"kind":"error"}'])('rejects an invalid resume cause in an audit event (%s)', async detail => {
    global.fetch = vi.fn(async () => jsonResponse({
      data: [{
        id: 17, runId: 'run-1', stepIndex: 1, attempt: 1, pass: 1, host: 'worker',
        worktreePath: '/tmp/wt', sessionId: 'Demo-2', agentName: 'Muse', model: null,
        effort: null, kind: 'resume', detail, createdAt: '2026-11-23T00:00:00Z',
      }],
      page: { hasNextPage: false },
    }));
    await expect(listRunAudit('run-1', 1)).rejects.toThrow('Invalid audit event 17: invalid resume cause');
  });
  it('posts approval and send-back and filters notes to the gated step', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ id: 'r1' }));
    await approveRun('r1');
    await sendBackRun('r1', 'More detail');
    await listRunNotes('r1', 0, { stepIndex: 2 });
    expect(global.fetch.mock.calls[0][0]).toBe('/api/pipelines/runs/r1/approve');
    expect(global.fetch.mock.calls[1][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ comment: 'More detail' }) });
    expect(global.fetch.mock.calls[2][0]).toContain('stepIndex=2');
  });
  it('loads a run notes page newest first', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ data: [], page: { hasNextPage: false } }));
    await listRunNotes('run-1', 2);
    expect(global.fetch.mock.calls[0][0]).toBe('/api/pipelines/runs/run-1/notes?page=2&size=50&sort=createdAt%2Cdesc');
  });
  it('lists workflows from the paginated envelope', async () => {
    global.fetch = vi.fn(async () => jsonResponse({
      data: [{ id: 'w1', name: 'Feature' }],
      page: { hasNextPage: false },
    }));

    await expect(listWorkflows()).resolves.toEqual([{ id: 'w1', name: 'Feature' }]);
    expect(global.fetch).toHaveBeenCalledWith('/api/pipelines/workflows?page=0&size=100', expect.anything());
  });

  it('fetches preflight for a project', async () => {
    const body = { project: 'Demo', eligible: true, reasons: [], dirty: false, branch: 'main', head: 'a'.repeat(40) };
    global.fetch = vi.fn(async () => jsonResponse(body));

    await expect(preflightProject('Demo')).resolves.toEqual(body);
    expect(global.fetch).toHaveBeenCalledWith('/api/pipelines/preflight?project=Demo', expect.anything());
  });

  it('lists open runs with open=true and size=100', async () => {
    global.fetch = vi.fn(async () => jsonResponse({
      data: [{ id: 'r1', status: 'running' }],
      page: { hasNextPage: false },
    }));

    await expect(listOpenRuns({ project: 'Demo' })).resolves.toEqual([{ id: 'r1', status: 'running' }]);
    const [url] = global.fetch.mock.calls[0];
    expect(url).toContain('/api/pipelines/runs?');
    expect(url).toContain('open=true');
    expect(url).toContain('size=100');
    expect(url).toContain('project=Demo');
  });

  it('fetches a single run by id', async () => {
    const run = { id: 'r1', status: 'complete' };
    global.fetch = vi.fn(async () => jsonResponse(run));

    await expect(getRun('r1')).resolves.toEqual(run);
    expect(global.fetch).toHaveBeenCalledWith('/api/pipelines/runs/r1', expect.anything());
  });

  it('sends ordered file parts and multiline metadata with a browser-generated boundary', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ id: 'r1' }, { status: 201 }));
    const fields = { requestId: 'req-1', workflowId: 'w1', project: 'Demo', input: 'a\n\nb' };
    const files = [new File(['a'], 'ref.txt'), new File(['bc'], 'ref.txt')];
    await startRun({ ...fields, files });
    const [, options] = global.fetch.mock.calls[0];
    expect(options.headers).toBeUndefined();
    expect(options.body).toBeInstanceOf(FormData);
    expect(JSON.parse(options.body.get('run'))).toEqual(fields);
    expect(options.body.getAll('files')).toEqual(files);
  });

  it('starts a run and returns the run view', async () => {
    const run = { id: 'r1', status: 'pending', actions: { stop: true } };
    global.fetch = vi.fn(async () => jsonResponse(run, { status: 201 }));

    await expect(startRun({
      requestId: 'req-1',
      workflowId: '11111111-1111-1111-1111-111111111111',
      project: 'Demo',
      input: 'build it',
    })).resolves.toEqual(run);

    expect(global.fetch).toHaveBeenCalledWith('/api/pipelines/runs', expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'req-1',
        workflowId: '11111111-1111-1111-1111-111111111111',
        project: 'Demo',
        input: 'build it',
      }),
    }));
  });

  it('lists every page of a project\'s worktrees', async () => {
    global.fetch = vi.fn(async (url) => jsonResponse(String(url).includes('page=0')
      ? { data: [{ path: '/a' }], page: { hasNextPage: true } }
      : { data: [{ path: '/b' }], page: { hasNextPage: false } }));

    await expect(listWorktrees('My Project')).resolves.toEqual([{ path: '/a' }, { path: '/b' }]);
    expect(global.fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/pipelines/worktrees?page=0&size=100&project=My+Project',
      '/api/pipelines/worktrees?page=1&size=100&project=My+Project',
    ]);
  });

  it('sends worktreePath only when an existing worktree is chosen', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ id: 'r1' }, { status: 201 }));
    const fields = { requestId: 'req-1', workflowId: '11111111-1111-1111-1111-111111111111', project: 'Demo', input: 'x' };

    await startRun({ ...fields, worktreePath: '/git/worktrees/demo-feature' });
    await startRun({ ...fields, worktreePath: undefined });
    const bodies = global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(bodies).toEqual([{ ...fields, worktreePath: '/git/worktrees/demo-feature' }, fields]);
  });

  it('sends the development profile of one run only when one is chosen', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ id: 'r1' }, { status: 201 }));
    const fields = { requestId: 'req-1', workflowId: '11111111-1111-1111-1111-111111111111', project: 'Demo', input: 'x' };
    await startRun({ ...fields, checks: { everyPhases: 1 } });
    await startRun(fields);
    expect(global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body).checks)).toEqual([{ everyPhases: 1 }, undefined]);
    expect(() => startRun({ ...fields, checks: { everyPhases: 0 } })).toThrow(/checks.everyPhases/);
    global.fetch.mockClear();
    await startRun({ ...fields, developmentProfile: 'fast' });
    await startRun(fields);
    expect(global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body).developmentProfile)).toEqual(['fast', undefined]);
    expect(() => startRun({ ...fields, developmentProfile: 'A b' })).toThrow(/developmentProfile/);
  });

  it('sends the move of Main\'s uncommitted changes only when asked', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ id: 'r1' }, { status: 201 }));
    const fields = { requestId: 'req-1', workflowId: '11111111-1111-1111-1111-111111111111', project: 'Demo', input: 'x', newTask: {} };
    await startRun({ ...fields, moveMainChanges: true, skipSync: true });
    await startRun(fields);
    expect(global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([{ ...fields, moveMainChanges: true, skipSync: true }, fields]);
  });

  it('asks what a run would work from', async () => {
    const plan = { progressFile: null, input: 'x', foundIn: null, problem: null, repositories: null };
    global.fetch = vi.fn(async () => jsonResponse(plan));
    const signal = new AbortController().signal;
    expect(await planRun({ workflowId: '11111111-1111-1111-1111-111111111111', project: 'Demo', input: 'x' }, { signal })).toEqual(plan);
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('/api/pipelines/run-plans');
    expect(options.method).toBe('POST');
    expect(options.signal).toBe(signal);
    expect(JSON.parse(options.body)).toEqual({ workflowId: '11111111-1111-1111-1111-111111111111', project: 'Demo', input: 'x' });
  });

  it('sends the repository the run starts in, with an open task and with a new one', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ id: 'r1' }, { status: 201 }));
    const fields = { requestId: 'req-1', workflowId: '11111111-1111-1111-1111-111111111111', project: 'Demo', input: 'x' };
    const inTask = { ...fields, taskId: '7a000000-0000-4000-8000-000000000001', startIn: 'mobile-app' };
    const forNew = { ...fields, newTask: { repositories: ['mobile-app', 'backend'] }, startIn: 'mobile-app' };

    await startRun(inTask);
    await startRun(forNew);
    await startRun({ ...fields, startIn: undefined });
    expect(global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([inTask, forNew, fields]);
  });

  it.each([
    ['stopRun', stopRun, '/api/pipelines/runs/r1/stop'],
    ['resumeRun', resumeRun, '/api/pipelines/runs/r1/resume'],
    ['continueRun', continueRun, '/api/pipelines/runs/r1/continue'],
  ])('%s posts to the owner-action endpoint', async (_name, action, url) => {
    const run = { id: 'r1', status: 'stopped' };
    global.fetch = vi.fn(async () => jsonResponse(run));

    await expect(action('r1')).resolves.toEqual(run);
    expect(global.fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST' }));
  });

  it('cleanupRun posts to the cleanup endpoint and returns the run with the terminals the backend closed', async () => {
    const closed = { id: 'r1', status: 'complete', terminalsClosed: ['Demo-3', 'Demo-4'], terminalsNotClosed: ['Demo-5'] };
    global.fetch = vi.fn(async () => jsonResponse(closed));

    await expect(cleanupRun('r1')).resolves.toEqual(closed);
    expect(global.fetch).toHaveBeenCalledWith('/api/pipelines/runs/r1/cleanup', expect.objectContaining({ method: 'POST' }));
  });

  it.each([
    ['terminalsClosed', { id: 'r1', terminalsNotClosed: [] }],
    ['terminalsClosed', { id: 'r1', terminalsClosed: 'Demo-3', terminalsNotClosed: [] }],
    ['terminalsClosed', { id: 'r1', terminalsClosed: [''], terminalsNotClosed: [] }],
    ['terminalsNotClosed', { id: 'r1', terminalsClosed: [] }],
    ['terminalsNotClosed', { id: 'r1', terminalsClosed: [], terminalsNotClosed: [7] }],
  ])('cleanupRun refuses a response without a readable %s', async (field, body) => {
    global.fetch = vi.fn(async () => jsonResponse(body));
    await expect(cleanupRun('r1')).rejects.toThrow(`Invalid close run response: ${field}`);
  });

  it('answerRun posts the answer as the JSON body of the answer endpoint', async () => {
    const run = { id: 'r1', status: 'running' };
    global.fetch = vi.fn(async () => jsonResponse(run));

    await expect(answerRun('r1', '1. yes\n2. no')).resolves.toEqual(run);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('/api/pipelines/runs/r1/answer');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ answer: '1. yes\n2. no' });
  });

  it('listRunDecisions fetches one page of a run\'s decisions, oldest first', async () => {
    const body = { data: [], page: { currentPage: 2, size: 50, totalElements: 0, totalPages: 0, hasNextPage: false } };
    global.fetch = vi.fn(async () => jsonResponse(body));

    await expect(listRunDecisions('r 1', 2)).resolves.toEqual(body);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('/api/pipelines/runs/r%201/decisions?page=2&size=50&sort=createdAt%2Casc');
    expect(init.method).toBeUndefined();
  });

  it.each([undefined, null, -1, 1.5, '0'])('listRunDecisions refuses the page %j before any request', async (page) => {
    global.fetch = vi.fn();
    expect(() => listRunDecisions('r1', page)).toThrow('page must be a whole number of 0 or more');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('listRunDecisions carries the server\'s refusal', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ message: 'Run not found' }, { ok: false, status: 404 }));
    await expect(listRunDecisions('r1', 0)).rejects.toMatchObject({ name: 'PipelineApiError', status: 404, message: 'Run not found' });
  });

  it.each([undefined, null, '', '   ', 5])('answerRun refuses the answer %j before any request', async (answer) => {
    global.fetch = vi.fn();
    expect(() => answerRun('r1', answer)).toThrow('answer must be a non-empty string');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('throws PipelineApiError with message and errors when the response is not ok', async () => {
    global.fetch = vi.fn(async () => jsonResponse({
      message: 'One or more fields failed validation.',
      errors: [{ field: 'input', message: 'must be a single line' }],
    }, { ok: false, status: 400 }));

    await expect(startRun({
      requestId: 'req-1',
      workflowId: '11111111-1111-1111-1111-111111111111',
      project: 'Demo',
      input: 'a\nb',
    })).rejects.toMatchObject({
      name: 'PipelineApiError',
      message: 'One or more fields failed validation.',
      status: 400,
      errors: [{ field: 'input', message: 'must be a single line' }],
    });
  });

  it('falls back to a status message when the problem body has no message', async () => {
    global.fetch = vi.fn(async () => jsonResponse({}, { ok: false, status: 500 }));

    await expect(listOpenRuns()).rejects.toBeInstanceOf(PipelineApiError);
    await expect(listOpenRuns()).rejects.toThrow(/failed \(500\)/i);
  });

  it('rejects a non-array data envelope', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ data: null, page: { hasNextPage: false } }));

    await expect(listOpenRuns()).rejects.toThrow(/invalid/i);
  });

  describe('definitions', () => {
    const AGENT_ID = '6f1c1c1c-1111-4111-8111-111111111111';
    const WORKFLOW_ID = 'a2d0a2d0-2222-4222-8222-222222222222';

    function lastCall() {
      const [url, options] = global.fetch.mock.calls.at(-1);
      return { url, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body) };
    }

    it('lists every agent across pages', async () => {
      global.fetch = vi.fn(async (url) => jsonResponse(String(url).includes('page=0')
        ? { data: [{ id: 'a1' }], page: { hasNextPage: true } }
        : { data: [{ id: 'a2' }], page: { hasNextPage: false } }));

      await expect(listAgents()).resolves.toEqual([{ id: 'a1' }, { id: 'a2' }]);
      expect(global.fetch.mock.calls.map(([url]) => url)).toEqual([
        '/api/pipelines/agents?page=0&size=100',
        '/api/pipelines/agents?page=1&size=100',
      ]);
    });

    it('creates, reads, replaces and deletes an agent', async () => {
      global.fetch = vi.fn(async () => jsonResponse({ id: AGENT_ID }));
      const fields = { name: 'codex', launchCommand: 'codex', resetCommand: '/clear' };

      await createAgent(fields);
      expect(lastCall()).toEqual({ url: '/api/pipelines/agents', method: 'POST', body: fields });

      await getAgent(AGENT_ID);
      expect(global.fetch.mock.calls.at(-1)[0]).toBe(`/api/pipelines/agents/${AGENT_ID}`);

      await updateAgent(AGENT_ID, { ...fields, revision: 3 });
      expect(lastCall()).toEqual({ url: `/api/pipelines/agents/${AGENT_ID}`, method: 'PUT', body: { ...fields, revision: 3 } });

      global.fetch = vi.fn(async () => ({ ok: true, status: 204, json: async () => { throw new Error('no body'); } }));
      await expect(deleteAgent(AGENT_ID)).resolves.toEqual({});
      expect(lastCall()).toEqual({ url: `/api/pipelines/agents/${AGENT_ID}`, method: 'DELETE', body: undefined });
    });

    it('creates, reads, replaces and deletes a workflow', async () => {
      global.fetch = vi.fn(async () => jsonResponse({ id: WORKFLOW_ID }));
      const fields = { name: 'Feature', nodes: [{ name: 'Develop', agentId: AGENT_ID, prompt: '/dev {input}', repeat: { mode: 'once' } }] };

      await createWorkflow(fields);
      expect(lastCall()).toEqual({ url: '/api/pipelines/workflows', method: 'POST', body: fields });

      await getWorkflow(WORKFLOW_ID);
      expect(global.fetch.mock.calls.at(-1)[0]).toBe(`/api/pipelines/workflows/${WORKFLOW_ID}`);

      await updateWorkflow(WORKFLOW_ID, { ...fields, revision: 2 });
      expect(lastCall()).toEqual({ url: `/api/pipelines/workflows/${WORKFLOW_ID}`, method: 'PUT', body: { ...fields, revision: 2 } });

      await deleteWorkflow(WORKFLOW_ID);
      expect(lastCall()).toEqual({ url: `/api/pipelines/workflows/${WORKFLOW_ID}`, method: 'DELETE', body: undefined });
    });

    it('reads and replaces the pipeline settings', async () => {
      global.fetch = vi.fn(async () => jsonResponse({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 }));

      await expect(getPipelineSettings()).resolves.toEqual({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
      expect(global.fetch.mock.calls.at(-1)[0]).toBe('/api/pipelines/settings');

      await updatePipelineSettings({ setupAgentId: AGENT_ID, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
      expect(lastCall()).toEqual({ url: '/api/pipelines/settings', method: 'PUT', body: { setupAgentId: AGENT_ID, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 } });

      // The plugin list is sent only when the caller changes it: left out, the backend keeps the saved one.
      await updatePipelineSettings({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 2, agentPluginsOff: ['notes@example-market'] });
      expect(lastCall().body).toEqual({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 2, agentPluginsOff: ['notes@example-market'] });
    });

    it('carries the status, message and field errors of a refused mutation', async () => {
      global.fetch = vi.fn(async () => jsonResponse(
        { message: 'Cannot delete an agent used by a workflow', errors: [] },
        { ok: false, status: 409 },
      ));

      const failure = await deleteAgent(AGENT_ID).catch(error => error);
      expect(failure).toBeInstanceOf(PipelineApiError);
      expect(failure).toMatchObject({ status: 409, message: 'Cannot delete an agent used by a workflow' });
    });
  });
});

it('continueRun sends the phase grants of a phase pause, and refuses a malformed one', async () => {
  global.fetch = vi.fn(async () => jsonResponse({ id: 'r1', status: 'running' }));
  await continueRun('r1', { stepIndex: 1, roundsCompleted: 7, extraRounds: 0, phaseGranted: 3 });
  expect(global.fetch).toHaveBeenCalledWith('/api/pipelines/runs/r1/continue',
    expect.objectContaining({ body: JSON.stringify({ stepIndex: 1, roundsCompleted: 7, extraRounds: 0, phaseGranted: 3 }) }));
  expect(() => continueRun('r1', { stepIndex: 1, roundsCompleted: 7, extraRounds: 0, phaseGranted: '3' })).toThrow('grant');
});

it('continueRun sends the pause the owner saw', async () => {
  const run = { id: 'r1', status: 'running' };
  global.fetch = vi.fn(async () => jsonResponse(run));
  await expect(continueRun('r1', { stepIndex: 1, roundsCompleted: 7, extraRounds: 1 })).resolves.toEqual(run);
  expect(global.fetch).toHaveBeenCalledWith('/api/pipelines/runs/r1/continue',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ stepIndex: 1, roundsCompleted: 7, extraRounds: 1 }) }));
});

it.each(['digest','ready','pendingCount','data','page','currentPage','size','hasNextPage','totalPages','totalElements','id','label','source','critical','available','check','reason'])('rejects a missing preview field %s',async field=>{
  const row = {id:'aa',label:'Schema',source:'task',critical:true,available:true,check:'Check',reason:'Local'};
  const page = {currentPage:0,size:20,totalPages:1,totalElements:1,hasNextPage:false};
  const result = {digest:'b'.repeat(64),ready:true,pendingCount:0,data:[row],page};
  delete row[field]; delete page[field]; delete result[field];
  global.fetch=vi.fn(async()=>jsonResponse(result));
  await expect(previewDependencies({})).rejects.toThrow(/Invalid dependency/);
});
it('sends a development opt out in JSON and multipart only when selected', async () => {
  global.fetch = vi.fn(async () => jsonResponse({}));
  await startRun({ developmentOptOut: true });
  await startRun({ developmentOptOut: true, files: [new File(['x'], 'report.txt')] });
  await startRun({ developmentOptOut: false });
  expect(JSON.parse(global.fetch.mock.calls[0][1].body).developmentOptOut).toBe(true);
  expect(JSON.parse(global.fetch.mock.calls[1][1].body.get('run')).developmentOptOut).toBe(true);
  expect(JSON.parse(global.fetch.mock.calls[2][1].body)).not.toHaveProperty('developmentOptOut');
  for (const developmentOptOut of [null, 'true', 1]) expect(() => startRun({ developmentOptOut })).toThrow('developmentOptOut');
});

it('binds dependency preview in both start formats', async()=>{
  const preflight = {digest:'a'.repeat(64),decisions:[],additions:[]};
  global.fetch=vi.fn(async()=>jsonResponse({}));
  await startRun({preflight});
  await startRun({preflight,files:[new File(['x'],'report.txt')]});
  expect(JSON.parse(global.fetch.mock.calls[0][1].body).preflight).toEqual(preflight);
  expect(JSON.parse(global.fetch.mock.calls[1][1].body.get('run')).preflight).toEqual(preflight);
});

describe('getRunQuality review block', () => {
  const step = {
    stepIndex: 1, stepName: 'Review', attempt: 1, capability: 'independent', scope: 'whole_change', reason: 'last_phase',
    completionBlocked: false, phase: { number: 2, title: 'Export' }, independent: true, context: 'fresh', limitation: null,
    candidateDigest: 'a'.repeat(64), initialRecorded: true, reconciled: false, invalidated: false,
    findings: [{ severity: 'low', location: 'src/a.js:1', consequence: 'c', check: 'k' }],
  };
  it('passes a well-formed review block through', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ runId: 'r1', review: { steps: [step] }, deferrableChecks: [] }));
    await expect(pipelinesApi.getRunQuality('r1')).resolves.toMatchObject({ review: { steps: [step] } });
  });
  it('accepts a repair round', async () => {
    const round = { ...step, capability: 'combined', reason: 'repairs' };
    global.fetch = vi.fn(async () => jsonResponse({ runId: 'r1', review: { steps: [round] }, deferrableChecks: [] }));
    await expect(pipelinesApi.getRunQuality('r1')).resolves.toMatchObject({ review: { steps: [{ reason: 'repairs' }] } });
  });
  it.each([
    ['an unknown scope reason', { reason: 'guess' }, /steps\[0\]\.reason/],
    ['a non-independent whole-change review without its limitation', { independent: false, limitation: null }, /steps\[0\]\.limitation/],
    ['a finding without a check', { findings: [{ severity: 'low', location: 'x', consequence: 'c' }] }, /steps\[0\]\.findings\[0\]/],
    ['invalidation that is not true, false or null', { invalidated: 'yes' }, /steps\[0\]\.invalidated/],
  ])('rejects %s, naming the field', async (_label, change, field) => {
    global.fetch = vi.fn(async () => jsonResponse({ runId: 'r1', review: { steps: [{ ...step, ...change }] }, deferrableChecks: [] }));
    await expect(pipelinesApi.getRunQuality('r1')).rejects.toThrow(field);
  });
  it('rejects a response without the review block', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ runId: 'r1' }));
    await expect(pipelinesApi.getRunQuality('r1')).rejects.toThrow(/review/);
  });
});

describe('owner deferrals', () => {
  const check = { id: 'owner.release', kind: 'check', outcome: 'skip', note: 'Owner check', deferred: false };
  const quality = deferrableChecks => ({ runId: 'r1', review: { steps: [] }, deferrableChecks });
  it('passes the checks the owner can defer through', async () => {
    global.fetch = vi.fn(async () => jsonResponse(quality([check, { ...check, id: 'AC-1', kind: 'requirement', outcome: null, note: null, deferred: true }])));
    await expect(pipelinesApi.getRunQuality('r1')).resolves.toMatchObject({ deferrableChecks: [check, { id: 'AC-1' }] });
  });
  it.each([
    ['no list', undefined, /deferrableChecks/],
    ['an entry without an ID', [{ ...check, id: '' }], /deferrableChecks\[0\]\.id/],
    ['an unknown kind', [{ ...check, kind: 'guess' }], /deferrableChecks\[0\]\.kind/],
    ['an outcome that is not text or null', [{ ...check, outcome: 3 }], /deferrableChecks\[0\]\.outcome/],
    ['a note that is not text or null', [{ ...check, note: 3 }], /deferrableChecks\[0\]\.note/],
    ['a deferred flag that is not boolean', [{ ...check, deferred: 'yes' }], /deferrableChecks\[0\]\.deferred/],
  ])('rejects %s, naming the field', async (_label, list, field) => {
    global.fetch = vi.fn(async () => jsonResponse(quality(list)));
    await expect(pipelinesApi.getRunQuality('r1')).rejects.toThrow(field);
  });

  const stored = { id: 'e1', runId: 'r1', seq: 7, kind: 'disposition', checkId: 'owner.release', action: 'defer',
    reason: 'After the commit', createdAt: '2026-12-16T09:30:00.000Z' };
  it('posts the deferral and returns the stored record', async () => {
    global.fetch = vi.fn(async () => jsonResponse(stored, { status: 201 }));
    await expect(pipelinesApi.deferRunCheck('r 1', { checkId: 'owner.release', reason: 'After the commit' })).resolves.toEqual(stored);
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('/api/pipelines/runs/r%201/quality/dispositions');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({ checkId: 'owner.release', reason: 'After the commit' });
  });
  it.each(['id', 'runId', 'seq', 'kind', 'checkId', 'action', 'reason', 'createdAt'])('rejects a stored record without %s', async field => {
    global.fetch = vi.fn(async () => jsonResponse({ ...stored, [field]: null }, { status: 201 }));
    await expect(pipelinesApi.deferRunCheck('r1', { checkId: 'owner.release', reason: 'After the commit' })).rejects.toThrow(field);
  });
  it('surfaces the refusal the backend gives', async () => {
    global.fetch = vi.fn(async () => jsonResponse({ message: 'This check failed in this run.' }, { ok: false, status: 409 }));
    await expect(pipelinesApi.deferRunCheck('r1', { checkId: 'suite.unit', reason: 'Later' })).rejects.toThrow('This check failed in this run.');
  });
});
