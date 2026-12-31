import { afterEach, describe, expect, it, vi } from 'vitest';
import { latestTaskDriver, startTaskDriver, TaskDriverApiError } from './taskDriversApi.js';

const TASK = '00000009-0000-4000-8000-000000000000';
const driver = {
  id: '00000001-0000-4000-8000-000000000000', taskId: TASK, workflowId: 'defect-fix', objective: 'The save button stays disabled',
  workers: [
    { role: 'investigator', agentId: '00000003-0000-4000-8000-000000000000', agentName: 'Worker' },
    { role: 'fixer', agentId: '00000003-0000-4000-8000-000000000000', agentName: 'Worker' },
    { role: 'reviewer', agentId: '00000003-0000-4000-8000-000000000000', agentName: 'Worker' },
  ],
};

afterEach(() => { vi.unstubAllGlobals(); });

describe('taskDriversApi', () => {
  it('reads the latest driver of a task', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [driver] }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    expect(await latestTaskDriver(TASK)).toMatchObject({ id: driver.id, taskId: TASK });
  });

  it('shows the server message when Start is refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: 'This task already has a driver', error: 'Conflict' }), { status: 409, headers: { 'Content-Type': 'application/problem+json' } })));
    await expect(startTaskDriver({
      taskId: TASK, workflowId: 'defect-fix', objective: 'The save button stays disabled',
      driver: { agentId: '00000002-0000-4000-8000-000000000000', effort: 'high', agentRevision: 1 },
      investigator: { agentId: '00000003-0000-4000-8000-000000000000', effort: 'max', agentRevision: 1 },
      fixer: { agentId: '00000003-0000-4000-8000-000000000000', effort: 'medium', agentRevision: 1 },
      reviewer: { agentId: '00000003-0000-4000-8000-000000000000', effort: 'high', agentRevision: 1 },
    })).rejects.toMatchObject({ name: 'TaskDriverApiError', status: 409, message: 'This task already has a driver' });
  });

  it('reports a network failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await expect(latestTaskDriver(TASK)).rejects.toBeInstanceOf(TaskDriverApiError);
  });
});
