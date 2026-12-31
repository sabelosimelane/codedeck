// The terminal driver routes, as docs/steering/api-standards.md describes them. Every answer is
// checked field by field before anything uses it, and no request is ever sent a second time.
import {
  chatErrors, DRIVER_ACTIONS, DRIVER_ACTIVITIES, DRIVER_CHAT_STATUSES, DRIVER_LIMITS, DRIVER_STATES, DRIVER_STOP_REASONS, DRIVER_TURN_STATUSES,
  integerError, normalizeText, replyErrors, settingsErrors, startErrors, storedEffortError, targetError, textError, timestampError, uuidError,
} from '../../../shared/terminal-driver.mjs';

const DRIVERS = '/api/terminal-drivers';
const SETTINGS = '/api/terminal-driver-settings';
const TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;
const FALLBACK = 'Something went wrong. Please try again.';

/**
 * `kind` says what is known about the request: `refused` (the server said no, `status` and `errors`
 * say why), `invalid` (it answered with something else), `timeout`, `network` or `cancelled`.
 */
export class DriverApiError extends Error {
  constructor(kind, message, { status = 0, errors = [] } = {}) {
    super(message);
    this.name = 'DriverApiError';
    this.kind = kind;
    this.status = status;
    this.errors = errors;
  }
}

/** After one of these a Start or a Stop may have happened or not: only reading it again can tell. */
export const outcomeUnknown = error => !(error instanceof DriverApiError) || error.kind !== 'refused' || error.status >= 500;

const invalid = () => new DriverApiError('invalid', 'The server sent an invalid driver response');
function check(condition) {
  if (!condition) throw invalid();
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Runs one check per field: a field that is missing, wrong or unknown fails the whole answer. */
function parseFields(value, checks) {
  check(isObject(value));
  check(Object.keys(value).length === Object.keys(checks).length);
  for (const [field, isValid] of Object.entries(checks)) check(Object.hasOwn(value, field) && isValid(value[field]));
  return value;
}
const oneOf = values => value => values.includes(value);
const passes = (error, ...rest) => value => error(value, ...rest) === null;
const text = field => value => textError(field, value) === null;
const nullable = isValid => value => value === null || isValid(value);

const DRIVER_FIELDS = {
  id: passes(uuidError), sessionId: text('sessionId'), objective: text('objective'), agentId: passes(uuidError), agentName: text('agentName'),
  agentRevision: passes(integerError, 1), effort: passes(storedEffortError),
  promptCap: passes(integerError, DRIVER_LIMITS.promptCapMin, DRIVER_LIMITS.promptCapMax), promptsSent: passes(integerError, 0),
  state: oneOf(DRIVER_STATES), activity: nullable(oneOf(DRIVER_ACTIVITIES)), stopReason: nullable(oneOf(DRIVER_STOP_REASONS)),
  questionSeq: nullable(passes(integerError, 1)), message: nullable(text('message')), currentTerminal: value => typeof value === 'boolean',
  createdAt: passes(timestampError), stoppedAt: nullable(passes(timestampError)),
};
const NEEDS_A_PROMPT = ['no_progress', 'prompt_not_accepted'];

export function parseDriver(value) {
  const driver = parseFields(value, DRIVER_FIELDS);
  const stopped = driver.state === 'stopped';
  check((driver.questionSeq !== null) === (driver.activity === 'blocked'));
  check(driver.promptsSent <= driver.promptCap);
  check((driver.activity === null) === stopped && (driver.stopReason !== null) === stopped && (driver.stoppedAt !== null) === stopped);
  // What the owner is asked now, or what a driver said when it ended.
  check((driver.message !== null) === (stopped ? driver.stopReason !== 'owner' : driver.activity === 'blocked'));
  check(!stopped || driver.stoppedAt >= driver.createdAt);
  check(driver.stopReason !== 'prompt_cap' || driver.promptsSent === driver.promptCap);
  check(driver.promptsSent > 0 || (driver.activity !== 'sending' && !NEEDS_A_PROMPT.includes(driver.stopReason)));
  return driver;
}

const TURN_FIELDS = {
  seq: passes(integerError, 1), action: oneOf(DRIVER_ACTIONS), prompt: nullable(text('prompt')), message: nullable(text('message')), reason: text('reason'),
  status: oneOf(DRIVER_TURN_STATUSES), createdAt: passes(timestampError),
};
function parseTurn(value) {
  const turn = parseFields(value, TURN_FIELDS);
  check((turn.action === 'prompt') === (turn.prompt !== null) && (turn.action === 'prompt') === (turn.status !== 'applied'));
  check(turn.message === null || turn.action === 'ask_owner');
  return turn;
}

const CLOSING_ACTIONS = { needs_owner: 'ask_owner', end_state_reached: 'done' };
/** A question the driver stayed on with. One without words is from before that: it closed the driver. */
const isQuestion = turn => turn?.action === 'ask_owner' && turn.message !== null;
/** Whether a driver can go on after this turn. The owner is asked about every prompt in doubt before it does. */
const goesOn = (turn, next) => isQuestion(turn) || turn.status === 'sent' || (['unconfirmed', 'not_accepted'].includes(turn.status) && isQuestion(next));

/** The turns must be the whole history of this driver. One that is on may have gone on since it was read. */
function checkHistory(driver, turns) {
  turns.forEach((turn, index) => {
    check(turn.seq === index + 1);
    check(index === turns.length - 1 || goesOn(turn, turns[index + 1]));
  });
  const prompts = turns.filter(turn => turn.action === 'prompt').length;
  check(prompts <= driver.promptCap);
  const last = turns.at(-1);
  const closing = last === undefined || last.action === 'prompt' || isQuestion(last) ? undefined : last.action;
  if (driver.state === 'driving') {
    check(prompts >= driver.promptsSent && closing !== 'ask_owner');
    return check(driver.activity !== 'blocked' || turns.some(turn => isQuestion(turn) && turn.message === driver.message));
  }
  check(prompts === driver.promptsSent && last?.status !== 'pending');
  return check(closing === CLOSING_ACTIONS[driver.stopReason]);
}

function parsePage(body, { page, size }, parseRow) {
  parseFields(body, { data: Array.isArray, page: isObject });
  const { totalElements: total } = parseFields(body.page, {
    currentPage: value => value === page, size: value => value === size, totalElements: passes(integerError, 0),
    totalPages: passes(integerError, 0), hasNextPage: value => typeof value === 'boolean',
  });
  check(body.page.totalPages === Math.ceil(total / size) && body.page.hasNextPage === ((page + 1) * size < total));
  check(body.data.length === Math.min(size, Math.max(0, total - page * size)));
  return { rows: body.data.map(parseRow), total, hasNextPage: body.page.hasNextPage };
}

function parseSettings(value) {
  check(settingsErrors(value).length === 0);
  return value;
}

const nonblank = value => typeof value === 'string' && value.trim().length > 0;
/** What a refusal says, or null when it is not the problem document the contract promises. */
function readProblem(body, response, path) {
  const valid = isObject(body) && body.type === 'about:blank' && nonblank(body.title) && body.title === body.error && body.status === response.status
    && nonblank(body.message) && body.message === body.detail && timestampError(body.timestamp) === null && body.path === path
    && uuidError(body.traceId) === null && body.traceId === response.headers.get('X-Trace-Id')
    && (response.status !== 400 || (Array.isArray(body.errors) && body.errors.length > 0
      && body.errors.every(error => isObject(error) && nonblank(error.field) && nonblank(error.message))));
  return valid ? { message: body.message, errors: response.status === 400 ? body.errors.map(({ field, message }) => ({ field, message })) : [] } : null;
}

const isJson = response => /^application\/(?:problem\+)?json(?:;|$)/i.test(response.headers.get('Content-Type') ?? '');

/** `parse(body, headers)` turns the answer into what the caller gets, or throws. */
async function request(url, { method = 'GET', body, status = 200, signal, parse }) {
  if (signal?.aborted) throw new DriverApiError('cancelled', 'The request was cancelled');
  const controller = new AbortController();
  let ending = null;
  const end = kind => { ending ??= kind; controller.abort(); };
  const cancel = () => end('cancelled');
  const timer = setTimeout(() => end('timeout'), TIMEOUT_MS);
  signal?.addEventListener('abort', cancel);
  // A body that cannot be read is a broken answer, unless the wait for it was ended here.
  const read = async (response, broken) => {
    try {
      return await response.json();
    } catch {
      if (ending !== null) throw new DriverApiError(ending, 'Ended');
      return broken();
    }
  };
  try {
    const headers = {};
    if (/^\/api\/terminal-drivers(?:\/[^/?]+)?(?:\?|$)/.test(url)) headers['X-Driver-Question-Seq'] = '1';
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method, signal: controller.signal, cache: 'no-store',
      headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => { throw new DriverApiError('network', 'Server unreachable'); });
    if (!response.ok) {
      const problem = readProblem(isJson(response) ? await read(response, () => null) : null, response, url.split('?')[0]);
      throw new DriverApiError('refused', problem?.message ?? FALLBACK, { status: response.status, errors: problem?.errors ?? [] });
    }
    check(response.status === status && uuidError(response.headers.get('X-Trace-Id')) === null && isJson(response));
    return parse(await read(response, () => { throw invalid(); }), response.headers);
  } catch (error) {
    if (ending === 'timeout') throw new DriverApiError('timeout', 'The server did not answer within 10 seconds');
    if (ending === 'cancelled') throw new DriverApiError('cancelled', 'The request was cancelled');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** Every row of a list. Totals that change between two pages mean that rows may be missing. */
async function readAll(path, query, parseRow, signal) {
  const rows = [];
  for (let page = 0, expected = null; ; page += 1) {
    const params = new URLSearchParams({ ...query, page: String(page), size: String(PAGE_SIZE) });
    const { rows: found, total, hasNextPage } = await request(`${path}?${params}`, { signal, parse: body => parsePage(body, { page, size: PAGE_SIZE }, parseRow) });
    check(expected === null || total === expected);
    expected = total;
    rows.push(...found);
    if (!hasNextPage) return rows;
  }
}

function requireId(id) {
  const error = uuidError(id);
  if (error !== null) throw new TypeError(`terminal driver request: id ${error}`);
  return `${DRIVERS}/${id}`;
}
function refuseErrors(errors) {
  if (errors.length > 0) throw new DriverApiError('refused', 'One or more fields failed validation.', { status: 400, errors });
}

/** Every driver that is on, once each, or an error when the list could not be read completely. */
export async function listDriving({ signal } = {}) {
  const rows = await readAll(DRIVERS, { state: 'driving' }, value => {
    const driver = parseDriver(value);
    check(driver.state === 'driving');
    return driver;
  }, signal);
  return [...new Map(rows.map(driver => [driver.id, driver])).values()];
}

/** The latest record of the terminal that has this ID now, and the target a Start must name. Both may be null. */
export function latestDriver(sessionId, { signal } = {}) {
  if (textError('sessionId', sessionId) !== null) throw new TypeError('terminal driver request: sessionId must be a terminal ID');
  const params = new URLSearchParams({ sessionId, currentTerminal: 'true', size: '1' });
  return request(`${DRIVERS}?${params}`, {
    signal,
    parse(body, headers) {
      const { rows } = parsePage(body, { page: 0, size: 1 }, parseDriver);
      const driver = rows[0] ?? null;
      check(driver === null || (driver.sessionId === sessionId && driver.currentTerminal));
      const target = headers.get('X-Driver-Target');
      check(target === null || targetError(target) === null);
      return { driver, target };
    },
  });
}

export async function getDriver(id, { signal } = {}) {
  return request(requireId(id), {
    signal,
    parse(body) {
      const driver = parseDriver(body);
      check(driver.id === id);
      return driver;
    },
  });
}

/**
 * A driver with its whole history. The driver is read first, so a stopped one comes with its final
 * turns. When only the turns fail, `turns` is null and `turnsError` says why: it can still be switched off.
 */
export async function getDriverRecord(id, { signal } = {}) {
  const driver = await getDriver(id, { signal });
  try {
    const turns = await readAll(`${DRIVERS}/${id}/turns`, {}, parseTurn, signal);
    checkHistory(driver, turns);
    return { driver, turns, turnsError: null };
  } catch (error) {
    if (!(error instanceof DriverApiError) || error.kind === 'cancelled') throw error;
    return { driver, turns: null, turnsError: error };
  }
}

export async function startDriver(body, { signal } = {}) {
  refuseErrors(startErrors(body));
  const expected = {
    sessionId: body.sessionId, objective: normalizeText('objective', body.objective).value, agentId: body.agentId, effort: body.effort,
    agentRevision: body.agentRevision, promptCap: body.promptCap, state: 'driving', activity: 'waiting_for_agent', promptsSent: 0,
  };
  return request(DRIVERS, {
    method: 'POST', body, status: 201, signal,
    parse(value) {
      const driver = parseDriver(value);
      for (const [field, wanted] of Object.entries(expected)) check(driver[field] === wanted);
      return driver;
    },
  });
}

export async function replyToDriver(id, seq, answer, { signal } = {}) {
  const body = { seq, answer };
  refuseErrors(replyErrors(body));
  return request(`${requireId(id)}/replies`, {
    method: 'POST', body, signal,
    parse(value) {
      const receipt = parseFields(value, { driverId: passes(uuidError), seq: passes(integerError, 1) });
      check(receipt.driverId === id && receipt.seq === seq);
      return receipt;
    },
  });
}

const EXCHANGE_FIELDS = {
  seq: passes(integerError, 1), question: text('chatQuestion'), status: oneOf(DRIVER_CHAT_STATUSES), answer: nullable(text('chatAnswer')),
  failure: nullable(nonblank), createdAt: passes(timestampError), settledAt: nullable(passes(timestampError)),
};
function parseExchange(value) {
  const exchange = parseFields(value, EXCHANGE_FIELDS);
  check((exchange.status === 'answered') === (exchange.answer !== null) && (exchange.status === 'failed') === (exchange.failure !== null));
  check((exchange.status === 'pending') === (exchange.settledAt === null));
  return exchange;
}

/** Everything the owner asked this driver about its session, oldest first. Only the last question can wait for its answer. */
export async function getDriverChat(id, { signal } = {}) {
  const exchanges = await readAll(`${requireId(id)}/chat`, {}, parseExchange, signal);
  exchanges.forEach((exchange, index) => check(exchange.seq === index + 1 && (exchange.status !== 'pending' || index === exchanges.length - 1)));
  return exchanges;
}

/** Resolves once the question is taken. Its answer comes with getDriverChat, up to minutes later. */
export async function askDriver(id, question, { signal } = {}) {
  const body = { question };
  refuseErrors(chatErrors(body));
  return request(`${requireId(id)}/chat`, {
    method: 'POST', body, status: 202, signal,
    parse(value) {
      const exchange = parseExchange(value);
      check(exchange.question === normalizeText('chatQuestion', question).value);
      return exchange;
    },
  });
}

/** Resolves with the record of the first stop, which may be another one than this. */
export async function stopDriver(id, { signal } = {}) {
  return request(requireId(id), {
    method: 'PUT', body: { state: 'stopped' }, signal,
    parse(value) {
      const driver = parseDriver(value);
      check(driver.id === id && driver.state === 'stopped');
      return driver;
    },
  });
}

export function getDriverSettings({ signal } = {}) {
  return request(SETTINGS, { signal, parse: parseSettings });
}

export async function saveDriverSettings(settings, { signal } = {}) {
  refuseErrors(settingsErrors(settings));
  return request(SETTINGS, {
    method: 'PUT', body: settings, signal,
    parse(value) {
      const saved = parseSettings(value);
      for (const field of Object.keys(settings)) check(saved[field] === settings[field]);
      return saved;
    },
  });
}
