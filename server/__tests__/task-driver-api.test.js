import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createTaskDriversRouter } from '../routes/task-drivers.js';
import { createTaskDriverChatStore } from '../task-driver/chat-store.js';
import { createTaskDriverStartRules } from '../task-driver/start-rules.js';
import { createTaskDriverStore } from '../task-driver/store.js';

const uuid = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const TASK = uuid(9);

let db;
let app;
let agents;
let tasks;
let runs;
let store;
let engine;

function choice(agent, effort) {
  return { agentId: agent.id, effort, agentRevision: agent.revision };
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  agents = createAgentStore(db);
  const driver = agents.create({ name: 'Driver', launchCommand: 'command claude --model fable', resetCommand: '/clear' });
  const worker = agents.create({ name: 'Worker', launchCommand: 'command claude --model fable', resetCommand: '/clear' });
  tasks = {
    get: id => (id === TASK ? {
      id: TASK, project: 'demo', host: 'local', state: 'active',
      worktrees: [{ state: 'active', worktreePath: '/srv/app/task' }],
    } : null),
  };
  runs = [];
  store = createTaskDriverStore(db);
  const chats = createTaskDriverChatStore(db);
  engine = { watch: vi.fn(), stop: vi.fn((id, ending) => store.stop(id, ending)), reply: vi.fn((id, answer) => store.reply(id, answer)) };
  const chat = { ask: vi.fn((driver, question) => chats.ask(driver.id, question)) };
  const rules = createTaskDriverStartRules({
    agentStore: agents, taskStore: tasks, runStore: { list: () => runs }, pathExists: async () => true, store, promptCap: () => 15,
  });
  app = express();
  app.use(createTaskDriversRouter({ store, rules, engine, chat, chats }));
  app.locals.driver = driver;
  app.locals.worker = worker;
});

afterEach(() => db.close());

const startBody = () => ({
  taskId: TASK, workflowId: 'defect-fix', objective: 'The save button stays disabled',
  driver: choice(app.locals.driver, 'high'),
  investigator: choice(app.locals.worker, 'max'),
  fixer: choice(app.locals.worker, 'medium'),
  reviewer: choice(app.locals.worker, 'high'),
});

describe('task driver API', () => {
  describe('switching off a task driver', () => {
    const path = id => `/api/task-drivers/${id}`;

    it('returns the stopped record once the last write settles, including on a repeated request', async () => {
      const { body: { id } } = await request(app).post('/api/task-drivers').send(startBody());
      engine.stop.mockImplementation(async (driverId, ending) => store.stop(driverId, ending));
      const stop = () => request(app).put(path(id)).send({ state: 'stopped' });
      const [first, second] = await Promise.all([stop(), stop()]);
      for (const response of [first, second]) {
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ id, state: 'stopped', stopReason: 'owner', activity: null });
      }
      expect(first.body.stoppedAt).toBe(second.body.stoppedAt);
    });

    it.each([null, '', [], 0, 'stopped ', 'stop', 'x'.repeat(17_000)])('rejects an invalid stop state (%#)', async state => {
      const response = await request(app).put(path(TASK)).send({ state });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        status: 400, path: path(TASK), traceId: response.headers['x-trace-id'], errors: [{ field: typeof state === 'string' && state.length > 16_384 ? 'body' : 'state' }],
      });
      expect(engine.stop).not.toHaveBeenCalled();
    });

    it('keeps malformed requests and missing drivers out of the engine', async () => {
      const badId = await request(app).put(path(TASK.slice(1))).send({ state: 'stopped' });
      expect(badId.body).toMatchObject({ status: 400, errors: [{ field: 'id' }] });
      const invalid = await request(app).put(path(TASK)).type('json').send('{');
      expect(invalid.body).toMatchObject({ status: 400, errors: [{ field: 'body' }] });
      const missing = await request(app).put(path(TASK)).send({ state: 'stopped' });
      expect(missing.body).toMatchObject({ status: 404, traceId: missing.headers['x-trace-id'] });
      expect(engine.stop).not.toHaveBeenCalled();
    });
  });

  it('lists Defect fix as the only driver workflow', async () => {
    const response = await request(app).get('/api/driver-workflows');
    expect(response.status).toBe(200);
    expect(response.body.data.map(item => item.id)).toEqual(['defect-fix']);
    expect(response.body.data[0].roles.map(role => role.id)).toEqual(['driver', 'investigator', 'fixer', 'reviewer']);
  });

  it('starts a task driver and pins the four agents', async () => {
    const response = await request(app).post('/api/task-drivers').send(startBody());
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ taskId: TASK, workflowId: 'defect-fix', state: 'driving' });
    expect(response.body.workers.map(worker => [worker.role, worker.effort])).toEqual([
      ['fixer', 'medium'], ['investigator', 'max'], ['reviewer', 'high'],
    ]);
    expect(engine.watch).toHaveBeenCalledOnce();
    const stored = store.get(response.body.id);
    expect(stored.investigator ?? stored.workers.find(worker => worker.role === 'investigator').effort).toBe('max');
  });

  it('refuses a second driver on the same task', async () => {
    expect((await request(app).post('/api/task-drivers').send(startBody())).status).toBe(201);
    const again = await request(app).post('/api/task-drivers').send(startBody());
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/already has a driver/);
  });

  it('refuses a task that already has a pipeline run', async () => {
    runs.push({ taskId: TASK, status: 'running' });
    const response = await request(app).post('/api/task-drivers').send(startBody());
    expect(response.status).toBe(409);
    expect(response.body.message).toMatch(/workflow run/);
  });

  it('refuses a missing role', async () => {
    const body = startBody();
    delete body.reviewer;
    const response = await request(app).post('/api/task-drivers').send(body);
    expect(response.status).toBe(400);
  });

  it('takes a chat question about the run and lists it', async () => {
    const started = await request(app).post('/api/task-drivers').send(startBody());
    const asked = await request(app).post(`/api/task-drivers/${started.body.id}/chat`).send({ question: 'Are we going in the right direction?' });
    expect(asked.status).toBe(202);
    expect(asked.body).toMatchObject({ seq: 1, question: 'Are we going in the right direction?', status: 'pending' });
    const listed = await request(app).get(`/api/task-drivers/${started.body.id}/chat`);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);
  });
});
