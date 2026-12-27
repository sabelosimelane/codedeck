// The owner's settings for next prompt suggestions: the shared advisor with its eight switches, and
// each saved agent's background command. A saved command is data here; nothing in this file runs one.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { SUGGESTION_PROVIDERS, backgroundIssues, settingsIssues } from '../../shared/prompt-suggestions.mjs';
import { SuggestionRecordError, SuggestionSettingsError } from '../prompt-suggestions/settings-store.js';

const BASE = '/api/prompt-suggestions';
const SETTINGS = `${BASE}/settings`;
const BACKGROUND = `${BASE}/agents/:agentId/background`;
// 32 arguments of 512 characters and the path, each character escaped as a pair (12 bytes), take 210 kB.
const BODY_LIMIT = 256 * 1024;

// Express ignores case in paths, so this does too: a path it routes here must never miss the match.
const SUGGESTION_PATH = /^\/api\/prompt-suggestions(?:\/|$)/i;

/** Whether a request path belongs here. The backend's global body parser skips these. */
export function isSuggestionPath(path) {
  if (typeof path !== 'string') throw new TypeError('prompt suggestion routes: path must be a string');
  return SUGGESTION_PATH.test(path);
}

const ROUTE_TEMPLATES = [
  [/^\/api\/prompt-suggestions\/settings\/?$/i, SETTINGS],
  [/^\/api\/prompt-suggestions\/agents\/[^/]+\/background\/?$/i, BACKGROUND],
];

// Field names a log line may repeat. Any other name was made up by the caller.
const KNOWN_FIELDS = new Set([
  'body', 'query', 'value', 'revision', 'agentId', 'enabled', ...SUGGESTION_PROVIDERS.map(provider => `enabled.${provider}`),
  'agentRevision', 'mode', 'executable', 'args', ...Array.from({ length: 32 }, (_, index) => `args.${index}`),
]);
const loggedFields = fields => [...new Set(fields.map(field => (KNOWN_FIELDS.has(field) ? field : 'unknown')))];

const TITLES = {
  400: 'Bad Request', 404: 'Not Found', 405: 'Method Not Allowed', 409: 'Conflict',
  500: 'Internal Server Error', 503: 'Service Unavailable',
};

class SuggestionHttpError extends Error {
  constructor(status, message, errors = []) {
    super(message);
    this.name = 'SuggestionHttpError';
    this.status = status;
    this.errors = errors;
  }
}
const invalid = errors => new SuggestionHttpError(400, 'One or more fields failed validation.', errors);
const bodyError = message => invalid([{ field: 'body', message }]);

/** What the caller is told. Only messages written here or in the store's own refusals get out. */
function describe(error) {
  if (error instanceof SuggestionHttpError) return error;
  if (error instanceof SuggestionSettingsError) return error.status === 400 ? invalid(error.errors) : error;
  if (/^SQLITE_(?:BUSY|LOCKED)/.test(error?.code)) return { status: 503, message: 'The settings are busy. Try again' };
  if (error?.type === 'entity.too.large') return bodyError('The body is too large');
  if (error?.type === 'encoding.unsupported') return bodyError('Send the body uncompressed');
  if (error?.type === 'request.aborted' || error?.type === 'request.size.invalid') return bodyError('The body is incomplete');
  // Express could not decode the one path parameter these routes have.
  if (error instanceof URIError) return invalid([{ field: 'agentId', message: 'Expected a UUID v4' }]);
  return { status: 500, message: 'The request could not be completed' };
}

const rawBody = express.raw({ type: () => true, limit: BODY_LIMIT, inflate: false });
const sentBytes = req => (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));

function isUtf8Json(contentType) {
  const [type, ...parameters] = (contentType ?? '').split(';').map(part => part.trim().toLowerCase());
  return type === 'application/json'
    && parameters.every(parameter => !parameter.startsWith('charset=') || /^charset="?utf-8"?$/.test(parameter));
}

/** `{ value }`, or `{ issue }` when there is no JSON to look at. */
function readJson(req) {
  const issue = message => ({ issue: { field: 'body', message } });
  const bytes = sentBytes(req);
  if (bytes.length === 0) return issue('Send a JSON object');
  if (!isUtf8Json(req.headers['content-type'])) return issue('Send the body as application/json in UTF-8');
  try {
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) };
  } catch {
    // The parser's message quotes the body.
    return issue('Send valid UTF-8 JSON');
  }
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const queryIssues = req => (/\?./.test(req.originalUrl) ? [{ field: 'query', message: 'This request takes no query parameters' }] : []);
const agentIssues = req => (UUID_V4.test(req.params.agentId) ? [] : [{ field: 'agentId', message: 'Expected a UUID v4' }]);
const noBodyIssues = req => (sentBytes(req).length === 0 ? [] : [{ field: 'body', message: 'This request takes no body' }]);

/** Refuses with everything that is wrong at once, one entry per field. */
function refuseAny(...lists) {
  const issues = lists.flat();
  if (issues.length > 0) throw invalid(issues.filter((issue, index) => issues.findIndex(({ field }) => field === issue.field) === index));
}

/** `store` is createSuggestionSettingsStore: it decides and saves, these handlers only carry. */
export function createPromptSuggestionsRouter({ store, logger }) {
  for (const method of ['settings', 'saveSettings', 'background', 'saveBackground']) {
    if (typeof store?.[method] !== 'function') throw new Error(`prompt suggestion routes: store.${method} is required`);
  }
  for (const method of ['warn', 'error']) {
    if (typeof logger?.[method] !== 'function') throw new Error(`prompt suggestion routes: logger.${method} is required`);
  }
  const router = express.Router();

  router.use((req, res, next) => {
    if (!isSuggestionPath(req.path)) return next();
    req.suggestionRequest = { traceId: randomUUID(), path: req.path };
    res.set('X-Trace-Id', req.suggestionRequest.traceId);
    res.set('Cache-Control', 'no-store');
    next();
  });

  const onlyReadAndReplace = (_req, res, next) => {
    res.set('Allow', 'GET, PUT');
    next(new SuggestionHttpError(405, 'Use GET or PUT'));
  };

  router.route(SETTINGS)
    .get(rawBody, (req, res) => {
      refuseAny(queryIssues(req), noBodyIssues(req));
      res.json(store.settings());
    })
    .put(rawBody, (req, res) => {
      const { value, issue } = readJson(req);
      refuseAny(queryIssues(req), issue ?? settingsIssues(value));
      res.json(store.saveSettings(value));
    })
    .all(onlyReadAndReplace);

  router.route(BACKGROUND)
    .get(rawBody, (req, res) => {
      refuseAny(agentIssues(req), queryIssues(req), noBodyIssues(req));
      res.json(store.background(req.params.agentId));
    })
    .put(rawBody, (req, res) => {
      const { agentId } = req.params;
      const { value, issue } = readJson(req);
      refuseAny(agentIssues(req), queryIssues(req), issue ?? backgroundIssues(value, { agentId }));
      res.json(store.saveBackground(agentId, value));
    })
    .all(onlyReadAndReplace);

  router.use(BASE, (_req, _res, next) => next(new SuggestionHttpError(404, 'Suggestion settings endpoint not found')));

  router.use((error, req, res, next) => {
    if (req.suggestionRequest === undefined || res.headersSent) return next(error);
    const { traceId, path } = req.suggestionRequest;
    const { status, message, errors = [] } = describe(error);
    const time = new Date().toISOString();
    const route = ROUTE_TEMPLATES.find(([pattern]) => pattern.test(path))?.[1] ?? `${BASE}/*`;
    const line = { traceId, method: req.method, route, status };
    if (status < 500) {
      logger.warn('suggestions.request_refused', { ...line, fields: loggedFields(errors.map(({ field }) => field)), time });
    } else {
      // Never the message: an unexpected one can quote what was sent or stored.
      const damaged = error instanceof SuggestionRecordError;
      logger.error('suggestions.request_failed', {
        ...line, fault: damaged ? 'damaged_record' : status === 503 ? 'storage_busy' : 'unexpected',
        fields: damaged ? loggedFields(error.fields) : [], time,
      });
    }
    if (status === 503) res.set('Retry-After', '1');
    res.status(status).type('application/problem+json').json({
      type: 'about:blank', title: TITLES[status], timestamp: time, status,
      error: status === 400 ? 'Validation Error' : TITLES[status], message, path, traceId,
      ...(status === 400 ? { errors } : {}),
    });
  });

  return router;
}
