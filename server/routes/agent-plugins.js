import express from 'express';
import { randomUUID } from 'node:crypto';
import { paginate, parseCollectionQuery } from './collection-query.js';

// Mounted in front of the pipelines router, whose catch-all answers 404 for any path it does not own.
const BASE = '/api/pipelines/agent-plugins';

class AgentPluginsError extends Error {
  constructor(message, status, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

// A query field the endpoint does not know is named back only when it is a plain word: anything
// else is the caller's text and is not repeated.
const PLAIN_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const fieldError = (field, message) => new AgentPluginsError('One or more fields failed validation.', 400,
  [{ field: PLAIN_FIELD.test(field) ? field : 'query', message }]);

/**
 * `GET /api/pipelines/agent-plugins`: the Claude Code plugins installed on this machine, each
 * with whether the owner has it on and whether it can be switched off for run agents. Read only;
 * the list of plugins that are switched off is part of the run settings.
 */
export function createAgentPluginsRouter({ service } = {}) {
  if (!service || typeof service.list !== 'function') throw new Error('agent plugins router: a service with list() is required');
  const router = express.Router();

  router.use(BASE, (req, res, next) => {
    req.agentPluginsTraceId = randomUUID();
    res.set('X-Trace-Id', req.agentPluginsTraceId);
    next();
  });

  router.get(BASE, (req, res, next) => {
    try {
      const query = parseCollectionQuery(req.query, { sortFields: ['id'], defaultSort: 'id,asc' }, fieldError);
      res.json(paginate(service.list(), query));
    } catch (error) {
      next(error);
    }
  });

  router.all(BASE, (_req, res, next) => {
    res.set('Allow', 'GET');
    next(new AgentPluginsError('Use GET to read the installed plugins', 405));
  });
  router.use(BASE, (_req, _res, next) => next(new AgentPluginsError('Agent plugins endpoint not found', 404)));

  router.use((error, req, res, next) => {
    if (!req.originalUrl.startsWith(BASE)) return next(error);
    const status = error instanceof AgentPluginsError ? error.status : 500;
    const message = status === 500 ? 'The plugins installed in Claude Code could not be read' : error.message;
    const title = status === 400 ? 'Validation Error' : 'Agent Plugins Error';
    const traceId = req.agentPluginsTraceId ?? randomUUID();
    // The reader's own message names the file and the expectation it broke, never what the file holds.
    if (status === 500) console.error(`[agent-plugins] request failed status=500 traceId=${traceId} reason=${error?.message}`);
    else console.warn(`[agent-plugins] request failed status=${status} traceId=${traceId} fields=${error.errors?.map(e => e.field).join(',') ?? ''}`);
    res.status(status).type('application/problem+json').json({
      type: 'about:blank',
      title,
      status,
      detail: message,
      error: title,
      message,
      path: BASE,
      timestamp: new Date().toISOString(),
      traceId,
      ...(error.errors ? { errors: error.errors } : {}),
    });
  });

  return router;
}
