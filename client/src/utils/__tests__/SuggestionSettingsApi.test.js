import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SuggestionApiError, getAgentBackground, getSuggestionSettings, saveAgentBackground, saveSuggestionSettings,
} from '../promptSuggestionsApi.js';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const SETTINGS_URL = '/api/prompt-suggestions/settings';
const BACKGROUND_URL = `/api/prompt-suggestions/agents/${AGENT_ID}/background`;
const FALLBACK = 'Something went wrong. Please try again.';
const INVALID = 'The server sent an invalid suggestion settings response.';
const UNREACHABLE = 'The CodeDeck backend cannot be reached.';
const EXECUTABLE = '/opt/example/advisor';
const ARGUMENT = '--text-only';

const SWITCHES = { claude: false, codex: true, cursor: true, agy: true, opencode: true, muse: true, kiro: true, aider: true };
const settings = (over = {}) => ({ revision: 4, agentId: AGENT_ID, enabled: { ...SWITCHES }, ...over });
const background = (over = {}) => ({
  agentId: AGENT_ID, agentRevision: 3, revision: 4, mode: 'explicit', executable: EXECUTABLE, args: [ARGUMENT], ...over,
});
const automatic = (over = {}) => background({ mode: 'auto', executable: null, args: [], ...over });
const without = (value, field) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const problem = (status, over = {}) => reply({
  type: 'about:blank', title: 'Refused', timestamp: '2026-12-26T10:00:00.000Z', status, error: 'Refused',
  message: 'The server refused it.', path: SETTINGS_URL, traceId: 'example-001', ...over,
}, status);
const failure = promise => promise.then(() => { throw new Error('expected a failure'); }, error => error);

/** Each export with a valid answer (`answer`) and the revision that answer must carry. */
const CALLS = [
  { name: 'getSuggestionSettings', call: options => getSuggestionSettings(options), answer: settings, method: 'GET', url: SETTINGS_URL },
  { name: 'saveSuggestionSettings', call: () => saveSuggestionSettings(settings({ revision: 3 })), answer: settings, method: 'PUT', url: SETTINGS_URL, body: settings({ revision: 3 }) },
  { name: 'getAgentBackground', call: options => getAgentBackground(AGENT_ID, options), answer: background, method: 'GET', url: BACKGROUND_URL },
  { name: 'saveAgentBackground', call: () => saveAgentBackground(background({ revision: 3 })), answer: background, method: 'PUT', url: BACKGROUND_URL, body: background({ revision: 3 }) },
];
const SETTINGS_CALLS = CALLS.filter(entry => entry.url === SETTINGS_URL);
const BACKGROUND_CALLS = CALLS.filter(entry => entry.url === BACKGROUND_URL);
const READS = CALLS.filter(entry => entry.method === 'GET');
const SAVES = CALLS.filter(entry => entry.method === 'PUT');

async function expectFailure(call, { kind, message, status = 0, errors = [] }) {
  const error = await failure(call());
  expect(error).toBeInstanceOf(SuggestionApiError);
  expect(error).toBeInstanceOf(Error);
  expect({ name: error.name, kind: error.kind, message: error.message, status: error.status, errors: error.errors })
    .toEqual({ name: 'SuggestionApiError', kind, message, status, errors });
  expect(error.message).not.toContain(EXECUTABLE);
  expect(error.message).not.toContain(ARGUMENT);
  expect(fetch).toHaveBeenCalledTimes(1);
}
async function expectInvalid(call, body) {
  fetch.mockResolvedValueOnce(reply(body));
  await expectFailure(call, { kind: 'invalid', message: INVALID });
}

beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe.each(CALLS)('$name timeout', ({ call }) => {
  it.each(['response', 'body'])('aborts a stalled %s after ten seconds and reports a safe error', async stage => {
    vi.useFakeTimers();
    const stalled = signal => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason));
    });
    fetch.mockImplementationOnce((_url, { signal }) => stage === 'response'
      ? stalled(signal)
      : Promise.resolve({ ok: true, status: 200, json: () => stalled(signal) }));
    const result = vi.fn();
    const request = failure(call()).then(result);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toHaveBeenCalledWith(expect.objectContaining({
      name: 'SuggestionApiError',
      kind: 'timeout',
      message: 'The CodeDeck backend did not answer within 10 seconds.',
    }));
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await request;
  });
});

describe.each(CALLS)('$name', ({ call, answer, method, url, body }) => {
  it('sends one exact request and returns the whole answer', async () => {
    fetch.mockResolvedValueOnce(reply(answer()));
    expect(await call()).toEqual(answer());
    expect(fetch).toHaveBeenCalledTimes(1);
    const [sentUrl, { signal, ...options }] = fetch.mock.calls[0];
    expect(signal.aborted).toBe(false);
    expect([sentUrl, options.body === undefined ? undefined : JSON.parse(options.body)]).toEqual([url, body]);
    expect(without(options, 'body')).toEqual(method === 'GET'
      ? { method, cache: 'no-store' }
      : { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' } });
  });

  it('reports every field issue of a 400', async () => {
    const errors = [{ field: 'enabled.kiro', message: 'Expected a boolean' }, { field: 'args.0', message: 'Expected an argument' }];
    fetch.mockResolvedValueOnce(problem(400, { message: 'One or more fields failed validation.', errors }));
    await expectFailure(call, { kind: 'refused', message: 'One or more fields failed validation.', status: 400, errors });
  });

  it.each([401, 403, 404, 409, 500, 503])('reports the message of a %i', async status => {
    fetch.mockResolvedValueOnce(problem(status));
    await expectFailure(call, { kind: 'refused', message: 'The server refused it.', status });
  });

  it.each([
    ['an HTML page', '<html>Bad gateway</html>'], ['an empty body', ''], ['null', 'null'], ['a list', '[]'],
    ['no message', '{"error":"Refused"}'], ['a blank message', '{"message":" "}'], ['a message that is no text', '{"message":{}}'],
    ['errors that are no list', '{"message":"No","errors":{}}'], ['an error without a field', '{"message":"No","errors":[{"message":"Bad"}]}'],
    ['an error without a message', '{"message":"No","errors":[{"field":"args"}]}'], ['an error that is null', '{"message":"No","errors":[null]}'],
  ])('gives the general message for a refusal with %s', async (_name, text) => {
    fetch.mockResolvedValueOnce(new Response(text, { status: 502 }));
    await expectFailure(call, { kind: 'refused', message: FALLBACK, status: 502 });
  });

  it('says that the backend cannot be reached, and does not try again', async () => {
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expectFailure(call, { kind: 'network', message: UNREACHABLE });
  });

  it.each([['HTML', '<html></html>'], ['no body', ''], ['null', 'null'], ['a list', '[]']])('refuses a 200 with %s', async (_name, text) => {
    fetch.mockResolvedValueOnce(new Response(text, { status: 200 }));
    await expectFailure(call, { kind: 'invalid', message: INVALID });
  });

  it('refuses a success that is not a 200', async () => {
    fetch.mockResolvedValueOnce(reply(answer(), 201));
    await expectFailure(call, { kind: 'invalid', message: INVALID });
  });

  it.each(Object.keys(answer()))('refuses an answer without %s', async field => {
    await expectInvalid(call, without(answer(), field));
  });

  it('refuses an answer with an unknown field', async () => {
    await expectInvalid(call, answer({ command: 'x' }));
  });
});

describe.each(SETTINGS_CALLS)('$name settings fields', ({ call }) => {
  it.each([['revision', -1], ['revision', 1.5], ['revision', '4'], ['revision', null], ['agentId', ''], ['agentId', 'nope'], ['agentId', 7], ['enabled', null], ['enabled', []]])(
    'refuses %s %j', async (field, value) => { await expectInvalid(call, settings({ [field]: value })); });

  it.each(Object.keys(SWITCHES))('refuses a missing, null or textual switch for %s', async provider => {
    for (const enabled of [without(SWITCHES, provider), { ...SWITCHES, [provider]: null }, { ...SWITCHES, [provider]: 'true' }]) {
      fetch.mockClear();
      await expectInvalid(call, settings({ enabled }));
    }
  });

  it('refuses a switch for an unknown provider', async () => {
    await expectInvalid(call, settings({ enabled: { ...SWITCHES, other: true } }));
  });

  it('accepts settings without an advisor', async () => {
    fetch.mockResolvedValueOnce(reply(settings({ agentId: null })));
    expect((await call()).agentId).toBeNull();
  });
});

describe.each(BACKGROUND_CALLS)('$name background fields', ({ call }) => {
  it.each([
    ['agentId', OTHER_ID], ['agentId', null], ['agentRevision', 0], ['agentRevision', '3'], ['agentRevision', null],
    ['revision', -1], ['revision', '4'], ['revision', null], ['mode', 'manual'], ['mode', null],
    ['executable', null], ['executable', 'advisor'], ['executable', `/${'x'.repeat(1024)}`], ['executable', '/opt/a\nb'],
    ['args', null], ['args', '--text-only'], ['args', ['']], ['args', [null]], ['args', ['x'.repeat(513)]], ['args', ['a\tb']],
    ['args', Array(33).fill('a')], ['args', ['--token=invented']],
  ])('refuses %s %j', async (field, value) => { await expectInvalid(call, background({ [field]: value })); });

  it.each([['executable', EXECUTABLE], ['args', [ARGUMENT]]])('refuses automatic detection with %s', async (field, value) => {
    await expectInvalid(call, automatic({ [field]: value }));
  });

  it('accepts automatic detection', async () => {
    fetch.mockResolvedValueOnce(reply(automatic()));
    expect(await call()).toEqual(automatic());
  });
});

describe.each(SAVES)('$name revision', ({ call, answer }) => {
  it.each([3, 5, 0])('refuses an answer at revision %i after sending 3', async revision => {
    await expectInvalid(call, answer({ revision }));
  });
});

describe.each(READS)('$name reading', ({ call, answer }) => {
  it('accepts the first-use revision', async () => {
    fetch.mockResolvedValueOnce(reply(answer({ revision: 0 })));
    expect((await call()).revision).toBe(0);
  });

  it('rejects with the AbortError itself when the request is aborted', async () => {
    const controller = new AbortController();
    fetch.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    const failed = failure(call({ signal: controller.signal }));
    controller.abort();
    const error = await failed;
    expect(error).toBe(controller.signal.reason);
    expect(error.name).toBe('AbortError');
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([200, 500])('rejects with the AbortError itself when the body of a %i is aborted', async status => {
    const aborted = new DOMException('Aborted', 'AbortError');
    fetch.mockResolvedValueOnce({ ok: status === 200, status, json: () => Promise.reject(aborted) });
    expect(await failure(call())).toBe(aborted);
  });
});

describe('the agent in the address', () => {
  it.each([undefined, null, '', '../settings'])('never sends a request for the agent %j', async agentId => {
    expect((await failure(getAgentBackground(agentId))).message).toMatch(/agentId/);
    expect((await failure(saveAgentBackground(background({ agentId })))).message).toMatch(/agentId/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
