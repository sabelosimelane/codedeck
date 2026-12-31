// HTTP face of driver workflows and task-scoped drivers.
import { randomUUID } from 'node:crypto';
import express from 'express';
import { listDriverWorkflows, taskDriverStartErrors } from '../../shared/driver-workflows.mjs';
import { uuidError } from '../../shared/terminal-driver.mjs';
import { TaskDriverAlreadyActiveError } from '../task-driver/store.js';
import { TaskDriverConflictError, TaskDriverRequestError } from '../task-driver/start-rules.js';

const TITLES = {
  400: 'Validation Error', 404: 'Not Found', 409: 'Conflict', 500: 'Internal Server Error',
};

function view(driver) {
  return {
    id: driver.id,
    taskId: driver.taskId,
    project: driver.project,
    workflowId: driver.workflowId,
    objective: driver.objective,
    outline: driver.outline,
    driverAgentId: driver.driverAgentId,
    driverAgentName: driver.driverAgentName,
    driverAgentRevision: driver.driverAgentRevision,
    driverEffort: driver.driverEffort,
    promptCap: driver.promptCap,
    promptsSent: driver.promptsSent,
    reviewAccepted: driver.reviewAccepted,
    state: driver.state,
    activity: driver.activity,
    stopReason: driver.stopReason,
    message: driver.message,
    createdAt: driver.createdAt,
    stoppedAt: driver.stoppedAt,
    workers: driver.workers.map(worker => ({
      role: worker.role,
      agentId: worker.agentId,
      agentName: worker.agentName,
      agentRevision: worker.agentRevision,
      effort: worker.effort,
      sessionId: worker.sessionId,
      status: worker.status,
      promptsSent: worker.promptsSent,
    })),
  };
}

function problem(req, res, status, message, errors = []) {
  const traceId = req.taskDriverTraceId ?? randomUUID();
  res.set('X-Trace-Id', traceId);
  res.status(status).type('application/problem+json').json({
    type: 'about:blank', title: TITLES[status] ?? 'Error', status, detail: message,
    error: TITLES[status] ?? 'Error', message, timestamp: new Date().toISOString(),
    path: req.path, traceId, ...(status === 400 ? { errors } : {}),
  });
}

export function isTaskDriverPath(path) {
  return typeof path === 'string' && /^\/api\/(?:driver-workflows|task-drivers)(?:\/|$)/i.test(path);
}

export function createTaskDriversRouter({ store, rules, engine }) {
  const router = express.Router();
  router.use((req, res, next) => {
    req.taskDriverTraceId = randomUUID();
    res.set('X-Trace-Id', req.taskDriverTraceId);
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(express.json({ limit: 16_384 }));

  router.get('/api/driver-workflows', (_req, res) => {
    res.json({ data: listDriverWorkflows() });
  });

  router.get('/api/task-drivers', (req, res) => {
    try {
      if (typeof req.query.taskId !== 'string' || uuidError(req.query.taskId)) {
        return problem(req, res, 400, 'Choose a task', [{ field: 'taskId', message: 'taskId must be a UUID' }]);
      }
      const latest = store.latestForTask(req.query.taskId);
      res.json({ data: latest === null ? [] : [view(latest)] });
    } catch (error) {
      problem(req, res, 500, 'The request could not be completed');
    }
  });

  router.get('/api/task-drivers/:id', (req, res) => {
    if (uuidError(req.params.id)) return problem(req, res, 400, 'Must be a UUID', [{ field: 'id', message: 'Must be a UUID' }]);
    const driver = store.get(req.params.id);
    if (driver === null) return problem(req, res, 404, 'Driver not found');
    res.json(view(driver));
  });

  router.get('/api/task-drivers/:id/turns', (req, res) => {
    if (uuidError(req.params.id)) return problem(req, res, 400, 'Must be a UUID', [{ field: 'id', message: 'Must be a UUID' }]);
    const driver = store.get(req.params.id);
    if (driver === null) return problem(req, res, 404, 'Driver not found');
    res.json({ data: store.turns(driver.id) });
  });

  router.post('/api/task-drivers', async (req, res) => {
    try {
      const errors = taskDriverStartErrors(req.body);
      if (errors.length > 0) return problem(req, res, 400, 'One or more fields failed validation.', errors);
      const admitted = await rules.admit(req.body);
      const driver = store.start(admitted);
      engine.watch(driver);
      res.status(201).json(view(driver));
    } catch (error) {
      if (error instanceof TaskDriverRequestError) return problem(req, res, 400, error.message, error.errors);
      if (error instanceof TaskDriverConflictError || error instanceof TaskDriverAlreadyActiveError) {
        return problem(req, res, 409, error.message);
      }
      problem(req, res, 500, 'The request could not be completed');
    }
  });

  router.put('/api/task-drivers/:id', (req, res) => {
    if (uuidError(req.params.id)) return problem(req, res, 400, 'Must be a UUID', [{ field: 'id', message: 'Must be a UUID' }]);
    if (req.body?.state !== 'stopped') return problem(req, res, 400, 'Switch the driver off with state stopped', [{ field: 'state', message: 'Switch the driver off with state stopped' }]);
    const driver = store.get(req.params.id);
    if (driver === null) return problem(req, res, 404, 'Driver not found');
    const stopped = engine.stop(driver.id, { reason: 'owner', message: null });
    res.json(view(stopped));
  });

  router.post('/api/task-drivers/:id/replies', (req, res) => {
    if (uuidError(req.params.id)) return problem(req, res, 400, 'Must be a UUID', [{ field: 'id', message: 'Must be a UUID' }]);
    if (typeof req.body?.answer !== 'string' || req.body.answer.trim() === '') {
      return problem(req, res, 400, 'Write a reply', [{ field: 'answer', message: 'Write a reply' }]);
    }
    const driver = store.get(req.params.id);
    if (driver === null) return problem(req, res, 404, 'Driver not found');
    if (driver.activity !== 'blocked') return problem(req, res, 409, 'This driver is not waiting for a reply');
    const next = engine.reply(driver.id, req.body.answer.trim());
    res.json(view(next));
  });

  router.use((error, req, res, _next) => {
    if (error?.type === 'entity.too.large') return problem(req, res, 400, 'The request body is too large', [{ field: 'body', message: 'The request body is too large' }]);
    if (error instanceof SyntaxError) return problem(req, res, 400, 'Send valid JSON', [{ field: 'body', message: 'Send valid JSON' }]);
    problem(req, res, 500, 'The request could not be completed');
  });

  return router;
}
