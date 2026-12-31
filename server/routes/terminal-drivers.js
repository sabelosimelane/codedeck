// The HTTP face of the terminal driver: switch on, read, switch off, and the saved defaults.
// It owns its body parser and its problem documents, for access denials as well.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { chatErrors, DRIVER_ACTIONS, DRIVER_CHAT_STATUSES, DRIVER_STATES, DRIVER_TURN_STATUSES, normalizeText, replyErrors, stopErrors, textError, uuidError } from '../../shared/terminal-driver.mjs';
import { chatFailure, DriverChatError } from '../terminal-driver/chat.js';
import { DriverRecordError } from '../terminal-driver/driver-records.js';
import { DriverAlreadyActiveError } from '../terminal-driver/driver-store.js';
import { createDriverEvents } from '../terminal-driver/events.js';
import { secretError } from '../terminal-driver/redaction.js';
import { DriverSettingsError } from '../terminal-driver/settings-store.js';
import { DriverConflictError, DriverRequestError } from '../terminal-driver/start-rules.js';
import { driverTarget, TerminalUnavailableError } from '../terminal-driver/targets.js';
import { parseCollectionQuery } from './collection-query.js';

const DRIVERS = '/api/terminal-drivers';
const SETTINGS = '/api/terminal-driver-settings';
const BODY_LIMIT = 16_384;
// Drivers that start during a lookup can need another one; this many rounds, then the caller asks again.
const LOOKUP_ROUNDS = 3;

// Express ignores case in paths, so this does too: a path it routes here must never miss the match.
const DRIVER_PATH = /^\/api\/(?:terminal-drivers|terminal-driver-settings)(?:\/|$)/i;

/** Whether a request path belongs to one of the two driver families. */
export function isDriverPath(path) {
  if (typeof path !== 'string') throw new TypeError('terminal driver routes: path must be a string');
  return DRIVER_PATH.test(path);
}

const ROUTE_TEMPLATES = [
  [/^\/api\/terminal-drivers\/?$/i, DRIVERS],
  [/^\/api\/terminal-drivers\/[^/]+\/?$/i, `${DRIVERS}/:id`],
  [/^\/api\/terminal-drivers\/[^/]+\/turns\/?$/i, `${DRIVERS}/:id/turns`],
  [/^\/api\/terminal-drivers\/[^/]+\/replies\/?$/i, `${DRIVERS}/:id/replies`],
  [/^\/api\/terminal-drivers\/[^/]+\/chat\/?$/i, `${DRIVERS}/:id/chat`],
  [/^\/api\/terminal-drivers\//i, `${DRIVERS}/*`],
  [/^\/api\/terminal-driver-settings\/?$/i, SETTINGS],
  [/^\/api\/terminal-driver-settings\//i, `${SETTINGS}/*`],
];

// Field names a log line may repeat. Any other name was made up by the caller.
const KNOWN_FIELDS = new Set([
  'id', 'body', 'page', 'size', 'sort', 'sessionId', 'state', 'currentTerminal', 'action', 'status',
  'objective', 'agentId', 'effort', 'agentRevision', 'promptCap', 'target', 'seq', 'answer', 'question', 'X-Driver-Question-Seq',
]);

const TITLES = {
  400: 'Validation Error', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 413: 'Payload Too Large',
  415: 'Unsupported Media Type', 500: 'Internal Server Error', 503: 'Service Unavailable',
};

class DriverHttpError extends Error {
  constructor(status, message, errors = []) {
    super(message);
    this.name = 'DriverHttpError';
    this.status = status;
    this.errors = errors;
  }
}
const invalid = errors => new DriverHttpError(400, 'One or more fields failed validation.', errors);
const fieldError = (field, message) => invalid([{ field, message }]);

/** What the caller is told: `{ status, message, errors }`. Only messages written here or in the driver's own errors get out. */
function describe(error) {
  if (error instanceof DriverHttpError) return error;
  if (error instanceof DriverRequestError || error instanceof DriverSettingsError) return invalid(error.errors);
  if (error instanceof DriverConflictError || error instanceof DriverAlreadyActiveError) return { status: 409, message: error.message };
  if (error instanceof DriverChatError) return { status: error.status, message: error.message };
  if (error instanceof TerminalUnavailableError) return { status: 503, message: error.message };
  if (/^SQLITE_(?:BUSY|LOCKED)/.test(error.code)) return { status: 503, message: 'Driver records are busy. Try again' };
  if (error.type === 'entity.too.large') return { status: 413, message: 'The request body is too large' };
  if (error.type === 'encoding.unsupported') return { status: 415, message: 'Send the body as uncompressed UTF-8 JSON' };
  if (error.type === 'request.aborted' || error.type === 'request.size.invalid') return fieldError('body', 'The body is incomplete');
  // Express could not decode the one path parameter these routes have.
  if (error instanceof URIError) return fieldError('id', 'Must be a UUID');
  return { status: 500, message: 'The request could not be completed' };
}

/** `trace` goes before access control, `denialFor` into it, and `sendProblem` answers every refusal. */
export function createDriverHttp({ logger }) {
  const events = createDriverEvents(logger);

  function trace(req, res, next) {
    if (!isDriverPath(req.path)) return next();
    req.driverTraceId ??= randomUUID();
    // Kept from here: the original URL can name a host as well.
    req.driverPath = req.path;
    res.set('X-Trace-Id', req.driverTraceId);
    res.set('Cache-Control', 'no-store');
    next();
  }

  function sendProblem(res, req, { status, message, errors = [], cause = null }) {
    const traceId = req.driverTraceId;
    if (traceId === undefined) throw new Error('terminal driver routes: the request was not traced');
    const path = req.driverPath;
    const route = ROUTE_TEMPLATES.find(([pattern]) => pattern.test(path))[1];
    const time = new Date().toISOString();
    const line = { traceId, method: req.method, route, status };
    const reported = errors.filter((error, index) => errors.findIndex(other => other.field === error.field) === index);
    if (status < 500) {
      const fields = [...new Set(reported.map(error => (KNOWN_FIELDS.has(error.field) ? error.field : 'unknown')))];
      logger.warn('driver.request_refused', { ...line, fields, time });
    } else {
      if (cause instanceof DriverRecordError) events.storageFault(cause, traceId);
      // Never the message: an unexpected one can quote what was sent or stored.
      logger.error('driver.request_failed', { ...line, fault: cause?.name ?? 'unknown', code: typeof cause?.code === 'string' ? cause.code : null, time });
    }
    res.status(status).type('application/problem+json').json({
      type: 'about:blank', title: TITLES[status], status, detail: message, error: TITLES[status], message,
      timestamp: time, path, traceId, ...(status === 400 ? { errors: reported } : {}),
    });
  }

  /** Without the trace a denial has no ID and a success no headers, so the router serves nothing. */
  function requireTrace(req, _res, next) {
    next(req.driverTraceId === undefined ? new Error('terminal driver routes: the request was not traced before access control') : undefined);
  }

  return { trace, requireTrace, sendProblem, denialFor: req => (isDriverPath(req.path) ? sendProblem : null) };
}

const rawBody = express.raw({ type: () => true, limit: BODY_LIMIT, inflate: false });

function isUtf8Json(contentType) {
  const [type, ...parameters] = (contentType ?? '').split(';').map(part => part.trim().toLowerCase());
  return type === 'application/json' && parameters.every(parameter => !parameter.startsWith('charset=') || /^charset="?utf-8"?$/.test(parameter));
}

/** Leaves the parsed JSON in `req.body`, or undefined when nothing was sent. */
function readJson(req, _res, next) {
  const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  req.body = undefined;
  if (bytes.length === 0) return next();
  if (!isUtf8Json(req.headers['content-type'])) return next(new DriverHttpError(415, 'Send the body as uncompressed UTF-8 JSON'));
  try {
    req.body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    // The parser's message quotes the body.
    return next(fieldError('body', 'Send valid UTF-8 JSON'));
  }
  next();
}

const oneOf = (name, values) => ({
  name,
  parse: value => {
    if (!values.includes(value)) throw fieldError(name, `Use ${values.join(' or ')}`);
    return value;
  },
});
const DRIVER_LIST = {
  sortFields: ['createdAt', 'sessionId'],
  defaultSort: 'createdAt,desc',
  filters: [
    {
      name: 'sessionId',
      parse: value => {
        const message = textError('sessionId', value);
        if (message !== null) throw fieldError('sessionId', message);
        return value;
      },
    },
    oneOf('state', DRIVER_STATES),
    { name: 'currentTerminal', parse: value => oneOf('currentTerminal', ['true', 'false']).parse(value) === 'true' },
  ],
};
const TURN_LIST = { sortFields: ['seq'], defaultSort: 'seq,asc', filters: [oneOf('action', DRIVER_ACTIONS), oneOf('status', DRIVER_TURN_STATUSES)] };
const CHAT_LIST = { sortFields: ['seq'], defaultSort: 'seq,asc', filters: [oneOf('status', DRIVER_CHAT_STATUSES)] };

// Read from the URL itself: Express's parser turns repeated and bracketed names into lists and objects.
const queryEntries = req => {
  const start = req.originalUrl.indexOf('?');
  return start === -1 ? [] : [...new URLSearchParams(req.originalUrl.slice(start + 1))];
};

/** A list query, or every bad field of it at once. The shared parser reads numbers loosely, so digits are checked first. */
function readListQuery(req, rules) {
  const errors = [];
  const values = new Map();
  for (const [field, value] of queryEntries(req)) {
    if (values.has(field)) errors.push({ field, message: 'Send this field once' });
    values.set(field, value);
  }
  for (const [field, value] of values) {
    if (errors.some(error => error.field === field)) continue;
    if ((field === 'page' || field === 'size') && !/^[0-9]+$/.test(value)) {
      errors.push({ field, message: 'Use a whole number in digits' });
      continue;
    }
    try {
      parseCollectionQuery({ [field]: value }, rules, fieldError);
    } catch (error) {
      if (!(error instanceof DriverHttpError)) throw error;
      errors.push(...error.errors);
    }
  }
  if (errors.length > 0) throw invalid(errors);
  return parseCollectionQuery(Object.fromEntries(values), rules, fieldError);
}

const queryErrors = req => queryEntries(req).map(([field]) => ({ field, message: 'Unknown query field' }));
const bodyErrors = req => (req.body === undefined ? [] : [{ field: 'body', message: 'This request takes no body' }]);
function idErrors(req) {
  const message = uuidError(req.params.id);
  return message === null ? [] : [{ field: 'id', message }];
}
function refuseAny(...lists) {
  const errors = lists.flat();
  if (errors.length > 0) throw invalid(errors);
}

const envelope = (data, { page, size }, total) => ({
  data,
  page: { currentPage: page, size, totalElements: total, totalPages: Math.ceil(total / size), hasNextPage: (page + 1) * size < total },
});

const isCurrent = (driver, identity) => identity !== null && identity.incarnationId === driver.incarnationId;
const turnView = ({ seq, action, prompt, message, reason, status, createdAt }) => ({ seq, action, prompt, message, reason, status, createdAt });
const exchangeView = ({ seq, question, status, answer, failure, createdAt, settledAt }, { agentName }) => ({ seq, question, status, answer, failure: chatFailure(failure, agentName), createdAt, settledAt });

/** `engine` drives what is started here and switches it off; see terminal-driver/engine.js. `chat` answers questions about a session. */
export function createTerminalDriversRouter({ store, settingsStore, rules, targets, http, logger, engine, chat, chats }) {
  const required = {
    store: store?.page, settingsStore: settingsStore?.check, rules: rules?.parse, targets: targets?.identify,
    http: http?.sendProblem, logger: logger?.info, engine: engine?.watch, 'engine.reply': engine?.reply, chat: chat?.ask, chats: chats?.page,
  };
  for (const [name, method] of Object.entries(required)) {
    if (typeof method !== 'function') throw new Error(`terminal driver routes: ${name} is required`);
  }
  const events = createDriverEvents(logger);
  const router = express.Router();
  const route = handler => (req, res, next) => Promise.resolve().then(() => handler(req, res)).catch(next);

  function activityOf(driver) {
    if (driver.state === 'stopped') return null;
    if (driver.question !== null) return 'blocked';
    if (driver.pending) return 'sending';
    return engine.isDeciding(driver.id) ? 'deciding' : 'waiting_for_agent';
  }
  // The incarnation, the pane and the discards stay inside.
  const driverView = (req, driver, identity) => ({
    id: driver.id, sessionId: driver.sessionId, objective: driver.objective, agentId: driver.agentId, agentName: driver.agentName,
    agentRevision: driver.agentRevision, effort: driver.effort, promptCap: driver.promptCap, promptsSent: driver.promptsSent,
    state: driver.state, activity: activityOf(driver), stopReason: driver.stopReason, message: driver.question?.message ?? driver.message,
    // Released clients reject unknown fields. Only opt-in readers get the open turn identity.
    ...(req.get('X-Driver-Question-Seq') === '1' ? { questionSeq: driver.question === null ? null : driver.question.seq } : {}),
    currentTerminal: isCurrent(driver, identity), createdAt: driver.createdAt, stoppedAt: driver.stoppedAt,
  });
  const identityOf = async sessionId => (await targets.identify([sessionId])).get(sessionId);
  function found(driver) {
    if (driver === null) throw new DriverHttpError(404, 'Driver not found');
    return driver;
  }

  router.use([DRIVERS, SETTINGS], http.requireTrace, rawBody, readJson);
  // A stop that could not be stored makes every answer about drivers wrong until it is.
  router.use(DRIVERS, (req, _res, next) => {
    const preference = req.get('X-Driver-Question-Seq');
    if (preference !== undefined && preference !== '1') throw invalid([{ field: 'X-Driver-Question-Seq', message: 'Expected 1' }]);
    engine.reconcile();
    next();
  });

  router.get(DRIVERS, route(async (req, res) => {
    refuseAny(bodyErrors(req));
    const query = readListQuery(req, DRIVER_LIST);
    const { sessionId, currentTerminal } = query.filters;
    const shown = currentTerminal === true && sessionId !== undefined ? sessionId : null;
    const live = new Map();
    let wanted = [...new Set([...store.sessions(query), ...(shown === null ? [] : [shown])])];
    for (let round = 0; round < LOOKUP_ROUNDS; round += 1) {
      for (const [id, identity] of await targets.identify(wanted)) live.set(id, identity);
      const page = store.page(query, live);
      if (page.missing.length === 0) {
        const identity = shown === null ? null : live.get(shown);
        if (identity !== null && identity.paneId !== null) res.set('X-Driver-Target', driverTarget({ sessionId: shown, ...identity }));
        return res.json(envelope(page.drivers.map(driver => driverView(req, driver, live.get(driver.sessionId))), query, page.total));
      }
      wanted = page.missing;
    }
    throw new TerminalUnavailableError();
  }));

  router.post(DRIVERS, route(async (req, res) => {
    const errors = queryErrors(req);
    let start;
    try {
      start = rules.parse(req.body);
    } catch (error) {
      if (!(error instanceof DriverRequestError)) throw error;
      errors.push(...error.errors);
    }
    refuseAny(errors);
    const facts = await targets.inspect(start.sessionId);
    if (facts === null) throw new DriverHttpError(404, 'Terminal not found');
    // Everything that could have changed during the lookup is checked inside the insert.
    const driver = store.start(({ isDriven }) => {
      if (!engine.isRunning()) throw new DriverHttpError(503, 'The terminal driver is not running');
      return rules.snapshot(start, facts, { isDriven });
    });
    events.started(driver, req.driverTraceId);
    engine.watch(driver);
    res.status(201).json(driverView(req, driver, facts));
  }));

  router.get(`${DRIVERS}/:id`, route(async (req, res) => {
    refuseAny(idErrors(req), queryErrors(req), bodyErrors(req));
    const identity = await identityOf(found(store.get(req.params.id)).sessionId);
    // Read again: it may have stopped during the lookup.
    res.json(driverView(req, found(store.get(req.params.id)), identity));
  }));

  router.put(`${DRIVERS}/:id`, route(async (req, res) => {
    refuseAny(idErrors(req), queryErrors(req), stopErrors(req.body));
    // The stop commits first. If the answer cannot be built, the caller reads the driver again.
    const { applied, driver } = await engine.stopByOwner(req.params.id, { traceId: req.driverTraceId });
    if (found(driver).state !== 'stopped') throw new Error('terminal driver routes: the driver did not stop');
    if (applied) events.stopped(driver, req.driverTraceId);
    res.json(driverView(req, driver, await identityOf(driver.sessionId)));
  }));

  router.post(`${DRIVERS}/:id/replies`, route(async (req, res) => {
    const errors = replyErrors(req.body);
    if (!errors.some(({ field }) => field === 'body' || field === 'answer')) {
      const message = secretError(req.body.answer);
      if (message !== null) errors.push({ field: 'answer', message });
    }
    refuseAny(idErrors(req), queryErrors(req), errors);
    const driver = found(store.get(req.params.id));
    const { seq, answer } = req.body;
    const identity = await identityOf(driver.sessionId);
    if (!engine.isRunning()) throw new DriverHttpError(503, 'The terminal driver is not running');
    if (!isCurrent(driver, identity) || identity.paneId !== driver.paneId) {
      throw new DriverHttpError(409, 'The terminal changed. Reopen Driver');
    }
    // The engine checks the open question and claims this reply together, after the lookup.
    if (!engine.reply(driver.id, seq, answer)) throw new DriverHttpError(409, 'This question is no longer open for replies. Reopen Driver');
    res.json({ driverId: driver.id, seq });
  }));

  router.get(`${DRIVERS}/:id/turns`, route((req, res) => {
    refuseAny(idErrors(req), bodyErrors(req));
    const query = readListQuery(req, TURN_LIST);
    const page = found(store.turns(req.params.id, query));
    res.json(envelope(page.turns.map(turnView), query, page.total));
  }));

  router.get(`${DRIVERS}/:id/chat`, route((req, res) => {
    refuseAny(idErrors(req), bodyErrors(req));
    const query = readListQuery(req, CHAT_LIST);
    const driver = found(store.get(req.params.id));
    const page = chats.page(driver.id, query);
    res.json(envelope(page.exchanges.map(exchange => exchangeView(exchange, driver)), query, page.total));
  }));

  // An answer takes longer than a request may, so the question is taken here and its answer is read from the list.
  router.post(`${DRIVERS}/:id/chat`, route(async (req, res) => {
    const errors = chatErrors(req.body);
    const question = errors.some(({ field }) => field === 'body' || field === 'question') ? null : normalizeText('chatQuestion', req.body.question).value;
    const secret = question === null ? null : secretError(question);
    if (secret !== null) errors.push({ field: 'question', message: secret });
    refuseAny(idErrors(req), queryErrors(req), errors);
    const { sessionId } = found(store.get(req.params.id));
    const identity = await identityOf(sessionId);
    if (!engine.isRunning()) throw new DriverHttpError(503, 'The terminal driver is not running');
    const driver = found(store.get(req.params.id));
    if (!isCurrent(driver, identity) || identity.paneId !== driver.paneId) {
      throw new DriverHttpError(409, 'The terminal of this driver is gone, so there is nothing left to look at');
    }
    res.status(202).json(exchangeView(chat.ask(driver, question, { traceId: req.driverTraceId }), driver));
  }));

  router.get(SETTINGS, route((req, res) => {
    refuseAny(queryErrors(req), bodyErrors(req));
    res.json(settingsStore.get());
  }));

  router.put(SETTINGS, route((req, res) => {
    refuseAny(queryErrors(req), settingsStore.check(req.body));
    res.json(settingsStore.save(req.body));
  }));

  router.use([DRIVERS, SETTINGS], (_req, _res, next) => next(new DriverHttpError(404, 'Driver endpoint not found')));

  router.use((error, req, res, next) => {
    if (!isDriverPath(req.path) || req.driverTraceId === undefined || res.headersSent) return next(error);
    const { status, message, errors } = describe(error);
    http.sendProblem(res, req, { status, message, errors, cause: error });
  });

  return router;
}
