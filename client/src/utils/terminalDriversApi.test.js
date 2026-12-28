import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DriverApiError, getDriver, getDriverRecord, getDriverSettings, latestDriver, listDriving, replyToDriver, saveDriverSettings, startDriver, stopDriver,
} from './terminalDriversApi.js';
import { DRIVER_ID, TARGET, TRACE_ID, askTurn, blockedRow, closingTurn, driverRow, envelope, problem, promptTurn, reply, stoppedRow, uuid } from './__tests__/driverFixture.js';

const FALLBACK = 'Something went wrong. Please try again.';
const start = (over = {}) => ({
  sessionId: 'demo-1', objective: 'Find the cause', agentId: uuid(2), effort: 'high', agentRevision: 3, promptCap: 15, target: TARGET, ...over,
});
const failure = promise => promise.then(() => { throw new Error('expected a failure'); }, error => error);
/** What the call throws for this answer, which must be the invalid-response error. */
async function expectInvalid(call, response) {
  fetch.mockResolvedValueOnce(response);
  const error = await failure(call());
  expect(error).toBeInstanceOf(DriverApiError);
  expect([error.kind, error.message]).toEqual(['invalid', 'The server sent an invalid driver response']);
  expect(fetch).toHaveBeenCalledTimes(1);
}

beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('direct driver replies', () => {
  const receipt = { driverId: DRIVER_ID, seq: 5 };
  it('posts the exact answer once and checks the receipt', async () => {
    fetch.mockResolvedValueOnce(reply(receipt));
    const answer = 'No.\nKeep this local.';
    expect(await replyToDriver(DRIVER_ID, 5, answer)).toEqual(receipt);
    expect(fetch).toHaveBeenCalledWith(`/api/terminal-drivers/${DRIVER_ID}/replies`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ seq: 5, answer }),
    }));
  });
  it.each([[0, 'Yes'], [null, 'Yes'], [1, null], [1, ' '], [1, 'x'.repeat(1001)]])('refuses bad reply %# locally', async (seq, answer) => {
    await expect(replyToDriver(DRIVER_ID, seq, answer)).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([{ driverId: uuid(7) }, { seq: 2 }, { seq: null }, { driverId: null }, { extra: true }])('refuses wrong receipt %#', async over => {
    await expectInvalid(() => replyToDriver(DRIVER_ID, 5, 'No.'), reply({ ...receipt, ...over }));
  });
});

describe('5.1 requests', () => {
  it('sends each route exactly as the contract names it', async () => {
    const sent = [];
    const answer = (...responses) => { for (const response of responses) fetch.mockResolvedValueOnce(response); };
    answer(
      reply(envelope([driverRow()], { size: 100 })), reply(envelope([]), { target: TARGET }), reply(driverRow()),
      reply(driverRow()), reply(envelope([], { size: 100 })),
      reply(driverRow({ promptsSent: 0 }), { status: 201 }), reply(stoppedRow()), reply({ agentId: '', effort: null, promptCap: 15 }),
      reply({ agentId: uuid(2), effort: null, promptCap: 7 }),
    );
    await listDriving();
    await latestDriver('demo-1');
    await getDriver(DRIVER_ID);
    await getDriverRecord(DRIVER_ID);
    await startDriver(start());
    await stopDriver(DRIVER_ID);
    await getDriverSettings();
    await saveDriverSettings({ agentId: uuid(2), effort: null, promptCap: 7 });
    for (const [url, options] of fetch.mock.calls) sent.push([options.method, url, options.body === undefined ? null : JSON.parse(options.body)]);
    expect(fetch.mock.calls.map(([, options]) => options.headers?.['X-Driver-Question-Seq'] === '1'))
      .toEqual([true, true, true, true, false, true, true, false, false]);
    expect(sent).toEqual([
      ['GET', '/api/terminal-drivers?state=driving&page=0&size=100', null],
      ['GET', '/api/terminal-drivers?sessionId=demo-1&currentTerminal=true&size=1', null],
      ['GET', `/api/terminal-drivers/${DRIVER_ID}`, null],
      ['GET', `/api/terminal-drivers/${DRIVER_ID}`, null],
      ['GET', `/api/terminal-drivers/${DRIVER_ID}/turns?page=0&size=100`, null],
      ['POST', '/api/terminal-drivers', start()],
      ['PUT', `/api/terminal-drivers/${DRIVER_ID}`, { state: 'stopped' }],
      ['GET', '/api/terminal-driver-settings', null],
      ['PUT', '/api/terminal-driver-settings', { agentId: uuid(2), effort: null, promptCap: 7 }],
    ]);
  });

  it('encodes a terminal name with reserved characters', async () => {
    fetch.mockResolvedValueOnce(reply(envelope([])));
    await latestDriver('a&b c-1');
    expect(new URL(fetch.mock.calls[0][0], 'http://x').searchParams.get('sessionId')).toBe('a&b c-1');
  });

  it.each([
    ['a Start without an objective', () => startDriver(start({ objective: ' ' })), 'objective'],
    ['a Start with an unknown field', () => startDriver(start({ cwd: '/srv/app' })), 'cwd'],
    ['settings over the cap', () => saveDriverSettings({ agentId: '', effort: null, promptCap: 51 }), 'promptCap'],
  ])('refuses %s before sending it', async (_name, call, field) => {
    const error = await failure(call());
    expect([error.kind, error.errors.map(entry => entry.field)]).toEqual(['refused', [field]]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([['getDriver', getDriver], ['stopDriver', stopDriver], ['getDriverRecord', getDriverRecord]])('%s takes only a driver ID', async (_name, call) => {
    expect((await failure(call('../settings'))).message).toMatch(/id/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('5.1 driver fields', () => {
  const wrong = [
    ['id', 'nope'], ['id', null], ['sessionId', ''], ['sessionId', ' demo-1'], ['objective', ''], ['objective', 'x'.repeat(2001)], ['objective', 4],
    ['agentId', ''], ['agentName', 'x'.repeat(65)], ['agentName', null], ['agentRevision', 0], ['agentRevision', '3'], ['effort', 'extreme'], ['effort', ''],
    ['promptCap', 0], ['promptCap', 51], ['promptsSent', -1], ['promptsSent', 16], ['promptsSent', 1.5], ['state', 'paused'], ['activity', null],
    ['activity', 'thinking'], ['stopReason', 'owner'], ['message', 'Over'], ['currentTerminal', 'true'], ['currentTerminal', null],
    ['createdAt', '2026-12-24'], ['createdAt', null], ['stoppedAt', '2026-12-24T10:05:00.000Z'],
  ];
  it.each(wrong)('refuses a driving record whose %s is %j', async (field, value) => {
    await expectInvalid(() => getDriver(DRIVER_ID), reply(driverRow({ [field]: value })));
  });
  it.each(Object.keys(driverRow()))('refuses a record without %s', async field => {
    const row = driverRow();
    delete row[field];
    await expectInvalid(() => getDriver(DRIVER_ID), reply(row));
  });
  it.each([
    ['an activity', { activity: 'deciding' }], ['no stop reason', { stopReason: null }], ['an unknown stop reason', { stopReason: 'tired' }],
    ['a message on an owner stop', { message: 'Over' }], ['no stop time', { stoppedAt: null }],
    ['a stop before its start', { stoppedAt: '2026-12-24T09:59:59.999Z' }], ['no message on a failure', { stopReason: 'driver_failed', message: null }],
    ['a blank message', { stopReason: 'needs_owner', message: ' ' }], ['a limit it did not reach', { stopReason: 'prompt_cap', message: 'Over', promptsSent: 3 }],
    ['a refused prompt it never sent', { stopReason: 'prompt_not_accepted', message: 'Over', promptsSent: 0 }],
  ])('refuses a stopped record with %s', async (_name, over) => {
    await expectInvalid(() => getDriver(DRIVER_ID), reply(stoppedRow(over)));
  });
  it.each([['no question', { message: null }], ['a blank question', { message: ' ' }], ['a stop reason', { stopReason: 'needs_owner' }], ['a stop time', { stoppedAt: '2026-12-24T10:05:00.000Z' }]])('refuses a blocked record with %s', async (_name, over) => {
    await expectInvalid(() => getDriver(DRIVER_ID), reply(blockedRow(over)));
  });
  it('refuses a prompt under way that was never counted', async () => {
    await expectInvalid(() => getDriver(DRIVER_ID), reply(driverRow({ activity: 'sending', promptsSent: 0 })));
  });
  it('refuses unknown fields, another driver and values that are no object', async () => {
    for (const body of [driverRow({ paneId: '%1' }), driverRow({ id: uuid(77) }), [driverRow()], null, 'driver']) {
      fetch.mockReset();
      await expectInvalid(() => getDriver(DRIVER_ID), reply(body));
    }
  });
  it('accepts every activity, stop reason and nullable value the server may send', async () => {
    const rows = [
      ...['waiting_for_agent', 'deciding', 'sending'].map(activity => driverRow({ activity })), driverRow({ effort: null }), blockedRow(), blockedRow({ promptsSent: 0, message: 'Two\nlines' }), stoppedRow(),
      ...['needs_owner', 'end_state_reached', 'no_progress', 'prompt_not_accepted', 'terminal_changing', 'session_ended', 'driver_failed']
        .map(stopReason => stoppedRow({ stopReason, message: 'Two\nlines' })),
      stoppedRow({ stopReason: 'prompt_cap', message: 'Over', promptsSent: 15 }),
    ];
    for (const row of rows) {
      fetch.mockResolvedValueOnce(reply(row));
      expect(await getDriver(DRIVER_ID)).toEqual(row);
    }
  });
});

describe('5.1 turn fields', () => {
  const read = async (driver, turns, page = envelope(turns, { size: 100 })) => {
    fetch.mockReset();
    fetch.mockResolvedValueOnce(reply(driver)).mockResolvedValueOnce(reply(page));
    return getDriverRecord(DRIVER_ID);
  };
  const refused = async (driver, turns) => {
    const { turns: read_, turnsError } = await read(driver, turns);
    expect([read_, turnsError?.kind]).toEqual([null, 'invalid']);
  };
  it('reads questions to the owner anywhere in a history, and the doubtful prompts they are about', async () => {
    const turns = [askTurn(1), promptTurn(2), askTurn(3), promptTurn(4, { status: 'unconfirmed' }), askTurn(5), promptTurn(6, { status: 'not_accepted' }), askTurn(7, { message: 'Is it safe?' })];
    const wanted = { turns, turnsError: null };
    for (const driver of [blockedRow({ promptsSent: 3, message: 'Is it safe?', questionSeq: 7 }), driverRow({ promptsSent: 3 }), stoppedRow({ promptsSent: 3 })]) expect(await read(driver, turns)).toMatchObject(wanted);
    // The driver went on between the two reads.
    expect(await read(driverRow({ promptsSent: 0 }), [askTurn(1)])).toMatchObject({ turnsError: null });
  });
  it.each([
    ['a question without words in a driver that is on', driverRow({ promptsSent: 0 }), [askTurn(1, { message: null })]],
    ['a question without words before another turn', stoppedRow({ promptsSent: 1 }), [askTurn(1, { message: null }), promptTurn(2)]],
    ['blank words', driverRow({ promptsSent: 0 }), [askTurn(1, { message: ' ' })]],
    ['words on a prompt', driverRow({ promptsSent: 1 }), [promptTurn(1, { message: 'Approve?' })]],
    ['words on the end', driverRow({ promptsSent: 0 }), [closingTurn(1, 'done', { message: 'Fixed' })]],
    ['a doubtful prompt nobody was asked about', driverRow({ promptsSent: 2 }), [promptTurn(1, { status: 'unconfirmed' }), promptTurn(2)]],
    ['a refused prompt nobody was asked about', driverRow({ promptsSent: 2 }), [promptTurn(1, { status: 'not_accepted' }), promptTurn(2)]],
    ['no turn for the question it is blocked on', blockedRow({ promptsSent: 1 }), [promptTurn(1)]],
    ['a question in a driver that says it handed back', stoppedRow({ promptsSent: 0, stopReason: 'needs_owner', message: 'Approve?' }), [askTurn(1)]],
  ])('refuses %s', async (_name, driver, turns) => { await refused(driver, turns); });
  it.each([
    ['seq', 0], ['seq', '1'], ['seq', 2], ['action', 'say'], ['prompt', null], ['prompt', 'two\nlines'], ['prompt', '/clear'], ['reason', ''],
    ['reason', null], ['status', 'applied'], ['status', 'lost'], ['createdAt', 'now'],
  ])('refuses a prompt turn whose %s is %j', async (field, value) => {
    await refused(driverRow({ promptsSent: 1 }), [promptTurn(1, { [field]: value })]);
  });
  it.each(Object.keys(promptTurn(1)))('refuses a turn without %s', async field => {
    const turn = promptTurn(1);
    delete turn[field];
    await refused(driverRow({ promptsSent: 1 }), [turn]);
  });
  it.each([
    ['a gap', driverRow({ promptsSent: 2 }), [promptTurn(1), promptTurn(3)]],
    ['a closing turn with a prompt', driverRow({ promptsSent: 0 }), [closingTurn(1, 'done', { prompt: 'More' })]],
    ['a closing turn that is not applied', driverRow({ promptsSent: 0 }), [closingTurn(1, 'done', { status: 'sent' })]],
    ['a turn after the closing one', driverRow({ promptsSent: 1 }), [closingTurn(1, 'done'), promptTurn(2)]],
    ['a pending prompt before another', driverRow({ promptsSent: 2 }), [promptTurn(1, { status: 'pending' }), promptTurn(2)]],
    ['fewer prompts than the driver counted', driverRow({ promptsSent: 2 }), [promptTurn(1)]],
    ['more prompts than a stopped driver counted', stoppedRow({ promptsSent: 1 }), [promptTurn(1), promptTurn(2)]],
    ['a hand-back in a driver that ended for another reason', stoppedRow({ promptsSent: 0 }), [closingTurn(1, 'ask_owner')]],
    ['no hand-back in a driver that handed back', stoppedRow({ promptsSent: 1, stopReason: 'needs_owner', message: 'Approve?' }), [promptTurn(1)]],
    ['an unknown field', driverRow({ promptsSent: 1 }), [promptTurn(1, { driverId: DRIVER_ID })]],
  ])('refuses %s', async (_name, driver, turns) => { await refused(driver, turns); });

  it('keeps the driver when only its turns cannot be read, so it can still be switched off', async () => {
    fetch.mockResolvedValueOnce(reply(driverRow())).mockResolvedValueOnce(problem(503, 'The terminals could not be read', { path: `/api/terminal-drivers/${DRIVER_ID}/turns` }));
    const { driver, turns, turnsError } = await getDriverRecord(DRIVER_ID);
    expect([driver.id, turns, turnsError.message]).toEqual([DRIVER_ID, null, 'The terminals could not be read']);
  });
  it('accepts a driver that went on between the two reads', async () => {
    const turns = [promptTurn(1), promptTurn(2, { status: 'pending' })];
    expect((await read(driverRow({ promptsSent: 1 }), turns)).turns).toEqual(turns);
  });
  it('gives the longest record there is, in numeric order', async () => {
    const turns = [...Array.from({ length: 50 }, (_, index) => promptTurn(index + 1)), closingTurn(51, 'done')];
    const record = await read(stoppedRow({ promptsSent: 50, promptCap: 50, stopReason: 'end_state_reached', message: 'Fixed' }), turns);
    expect(record.turns.map(turn => turn.seq)).toEqual(turns.map(turn => turn.seq));
  });
});

describe('5.1 pages', () => {
  const rows = (count, from = 100) => Array.from({ length: count }, (_, index) => driverRow({ id: uuid(from + index), sessionId: `demo-${from + index}` }));

  it('reads every page of the drivers that are on', async () => {
    const all = rows(230);
    fetch.mockImplementation(async url => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page'));
      return reply(envelope(all.slice(page * 100, page * 100 + 100), { currentPage: page, size: 100, totalElements: 230 }));
    });
    expect((await listDriving()).map(row => row.id)).toEqual(all.map(row => row.id));
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('gives a driver that two pages repeat once', async () => {
    const all = rows(100);
    fetch.mockResolvedValueOnce(reply(envelope(all, { size: 100, totalElements: 101 })))
      .mockResolvedValueOnce(reply(envelope([all[99]], { currentPage: 1, size: 100, totalElements: 101 })));
    expect((await listDriving()).length).toBe(100);
  });
  it('refuses totals that change between pages', async () => {
    fetch.mockResolvedValueOnce(reply(envelope(rows(100), { size: 100, totalElements: 150 })))
      .mockResolvedValueOnce(reply(envelope(rows(49, 200), { currentPage: 1, size: 100, totalElements: 149 })));
    expect((await failure(listDriving())).kind).toBe('invalid');
  });
  it('gives nothing when a later page fails', async () => {
    fetch.mockResolvedValueOnce(reply(envelope(rows(100), { size: 100, totalElements: 150 }))).mockResolvedValueOnce(problem(503, 'Driver records are busy. Try again'));
    expect((await failure(listDriving())).status).toBe(503);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['currentPage', 1], ['size', 20], ['totalElements', 2], ['totalElements', '1'], ['totalPages', 2], ['hasNextPage', true], ['hasNextPage', null], ['extra', 1],
  ])('refuses an envelope whose %s is %j', async (field, value) => {
    const body = envelope([driverRow()], { size: 100 });
    body.page[field] = value;
    await expectInvalid(() => listDriving(), reply(body));
  });
  it.each([
    ['no data', body => { delete body.data; }], ['data that is no list', body => { body.data = {}; }], ['no page', body => { delete body.page; }],
    ['an extra key', body => { body.total = 1; }], ['a missing page field', body => { delete body.page.totalPages; }],
    ['a bad row', body => { body.data[0].state = 'x'; }], ['a stopped row', body => { body.data[0] = stoppedRow(); }],
  ])('refuses an envelope with %s', async (_name, change) => {
    const body = envelope([driverRow()], { size: 100 });
    change(body);
    await expectInvalid(() => listDriving(), reply(body));
  });
});

describe('5.1 headers', () => {
  it('gives the target of a live terminal with or without a record, and null without the header', async () => {
    fetch.mockResolvedValueOnce(reply(envelope([]), { target: TARGET }));
    expect(await latestDriver('demo-1')).toEqual({ driver: null, target: TARGET });
    fetch.mockResolvedValueOnce(reply(envelope([stoppedRow()], { totalElements: 4 }), { target: TARGET }));
    expect(await latestDriver('demo-1')).toEqual({ driver: stoppedRow(), target: TARGET });
    fetch.mockResolvedValueOnce(reply(envelope([])));
    expect(await latestDriver('demo-1')).toEqual({ driver: null, target: null });
  });
  it.each(['', 'A'.repeat(64), 'a'.repeat(63)])('refuses the target %j', async target => {
    await expectInvalid(() => latestDriver('demo-1'), reply(envelope([]), { target }));
  });
  it('refuses the record of another terminal or of one that is gone', async () => {
    await expectInvalid(() => latestDriver('demo-1'), reply(envelope([driverRow({ sessionId: 'demo-2' })]), { target: TARGET }));
    fetch.mockReset();
    await expectInvalid(() => latestDriver('demo-1'), reply(envelope([driverRow({ currentTerminal: false })]), { target: TARGET }));
  });
  it.each([['no trace ID', { trace: null }], ['a trace ID that is none', { trace: 'abc' }], ['another content type', { type: 'text/html' }]])('refuses an answer with %s', async (_name, options) => {
    await expectInvalid(() => getDriver(DRIVER_ID), reply(driverRow(), options));
  });
  it('refuses a body that is not JSON', async () => {
    await expectInvalid(() => getDriver(DRIVER_ID), new Response('<p>', { headers: { 'Content-Type': 'application/json', 'X-Trace-Id': TRACE_ID } }));
  });
  it.each([
    ['a Start answered 200', () => startDriver(start()), () => reply(driverRow({ promptsSent: 0 }))],
    ['a read answered 201', () => getDriver(DRIVER_ID), () => reply(driverRow(), { status: 201 })],
    ['a Start that gives another terminal', () => startDriver(start()), () => reply(driverRow({ promptsSent: 0, sessionId: 'demo-9' }), { status: 201 })],
    ['a Start that gives another limit', () => startDriver(start()), () => reply(driverRow({ promptsSent: 0, promptCap: 9 }), { status: 201 })],
    ['a Start that already asked something', () => startDriver(start()), () => reply(driverRow({ promptsSent: 1 }), { status: 201 })],
    ['a Stop that did not stop', () => stopDriver(DRIVER_ID), () => reply(driverRow())],
    ['saved settings that differ', () => saveDriverSettings({ agentId: '', effort: null, promptCap: 7 }), () => reply({ agentId: '', effort: null, promptCap: 15 })],
  ])('refuses %s', async (_name, call, response) => { await expectInvalid(call, response()); });
  it('compares a Start with the objective as the server keeps it', async () => {
    fetch.mockResolvedValueOnce(reply(driverRow({ promptsSent: 0, objective: 'a\nb' }), { status: 201 }));
    expect((await startDriver(start({ objective: ' a\r\nb ' }))).objective).toBe('a\nb');
  });
});

describe('5.1 settings fields', () => {
  it.each([
    ['agentId', 'x'], ['agentId', null], ['effort', 'extreme'], ['effort', 'high'], ['promptCap', 0], ['promptCap', 51], ['promptCap', '15'], ['extra', 1],
  ])('refuses settings whose %s is %j', async (field, value) => {
    await expectInvalid(getDriverSettings, reply({ agentId: '', effort: null, promptCap: 15, [field]: value }));
  });
  it.each(['agentId', 'effort', 'promptCap'])('refuses settings without %s', async field => {
    const body = { agentId: '', effort: null, promptCap: 15 };
    delete body[field];
    await expectInvalid(getDriverSettings, reply(body));
  });
});

describe('5.1 refusals', () => {
  it('gives the message, status and one error per field', async () => {
    const errors = [{ field: 'objective', message: 'Use 1–2000 characters' }, { field: 'effort', message: 'Must be a known effort or null' }];
    fetch.mockResolvedValueOnce(problem(400, 'One or more fields failed validation.', { errors }));
    const error = await failure(startDriver(start()));
    expect(error).toBeInstanceOf(DriverApiError);
    expect({ ...error, message: error.message }).toMatchObject({ kind: 'refused', status: 400, message: 'One or more fields failed validation.', errors });
  });
  it.each([403, 404, 409, 413, 415, 500, 503])('shows the message of a %i', async status => {
    fetch.mockResolvedValueOnce(problem(status, 'This terminal is closing'));
    const error = await failure(startDriver(start()));
    expect([error.kind, error.status, error.message, error.errors]).toEqual(['refused', status, 'This terminal is closing', []]);
  });
  it.each([
    ['type', 'x'], ['title', 'Other'], ['status', 404], ['detail', 'Other'], ['message', ''], ['timestamp', 'now'], ['path', '/api/other'],
    ['traceId', uuid(9)], ['error', null], ['errors', []], ['errors', [{ field: 'objective' }]], ['errors', [{ field: '', message: 'x' }]], ['errors', undefined],
  ])('does not repeat a problem whose %s is %j', async (field, value) => {
    const errors = [{ field: 'objective', message: 'Text is required' }];
    fetch.mockResolvedValueOnce(problem(400, 'One or more fields failed validation.', { errors, [field]: value }));
    const error = await failure(startDriver(start()));
    expect([error.kind, error.status, error.message, error.errors]).toEqual(['refused', 400, FALLBACK, []]);
  });
  it('falls back when a refusal is no problem document', async () => {
    fetch.mockResolvedValueOnce(new Response('<h1>Bad gateway</h1>', { status: 502 }));
    const error = await failure(getDriver(DRIVER_ID));
    expect([error.kind, error.status, error.message]).toEqual(['refused', 502, FALLBACK]);
  });
});

describe('5.1 time and cancellation', () => {
  const hang = () => fetch.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const calls = [
    ['getDriverRecord', () => getDriverRecord(DRIVER_ID)],
    ['replyToDriver', () => replyToDriver(DRIVER_ID, 5, 'Wait.')], ['listDriving', () => listDriving()], ['latestDriver', () => latestDriver('demo-1')], ['getDriver', () => getDriver(DRIVER_ID)], ['startDriver', () => startDriver(start())],
    ['stopDriver', () => stopDriver(DRIVER_ID)], ['getDriverSettings', () => getDriverSettings()], ['saveDriverSettings', () => saveDriverSettings({ agentId: '', effort: null, promptCap: 5 })],
  ];
  it.each(calls)('%s gives up after 10 seconds, says so and sends nothing again', async (_name, call) => {
    vi.useFakeTimers();
    hang();
    let error = null;
    call().catch(failed => { error = failed; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(error).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect([error.kind, error.message]).toEqual(['timeout', 'The server did not answer within 10 seconds']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('gives up on a body that never ends', async () => {
    vi.useFakeTimers();
    fetch.mockImplementation(async (_url, { signal }) => ({
      ok: true, status: 200, headers: new Headers({ 'X-Trace-Id': TRACE_ID, 'Content-Type': 'application/json' }),
      json: () => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); }),
    }));
    let error = null;
    getDriver(DRIVER_ID).catch(failed => { error = failed; });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(error.kind).toBe('timeout');
  });
  it('says the server is unreachable without trying again', async () => {
    fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    const error = await failure(startDriver(start()));
    expect([error.kind, error.message]).toEqual(['network', 'Server unreachable']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('cancels a pending reply and never posts an already cancelled reply', async () => {
    hang();
    const controller = new AbortController();
    const post = () => failure(replyToDriver(DRIVER_ID, 5, 'Wait.', { signal: controller.signal }));
    const running = post();
    controller.abort();
    expect((await running).kind).toBe('cancelled');
    expect((await post()).kind).toBe('cancelled');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('tells a cancelled request apart, before and while it runs', async () => {
    hang();
    const controller = new AbortController();
    const running = failure(getDriver(DRIVER_ID, { signal: controller.signal }));
    controller.abort();
    expect((await running).kind).toBe('cancelled');
    expect((await failure(listDriving({ signal: controller.signal }))).kind).toBe('cancelled');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('leaves no timer behind', async () => {
    vi.useFakeTimers();
    fetch.mockResolvedValueOnce(reply(driverRow()));
    await getDriver(DRIVER_ID);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.each([null, 0, -1, 1.5, '1', undefined])('rejects invalid open question sequence %j', async questionSeq => {
  await expectInvalid(() => getDriver(DRIVER_ID), reply(blockedRow({ questionSeq })));
});
it('rejects an open question sequence on an unblocked driver', async () => {
  await expectInvalid(() => getDriver(DRIVER_ID), reply(driverRow({ questionSeq: 1 })));
});
it('reads the requested open question sequence', async () => {
  fetch.mockResolvedValueOnce(reply(blockedRow({ questionSeq: 7 })));
  expect((await getDriver(DRIVER_ID)).questionSeq).toBe(7);
});
