import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTerminalDrivers } from './useTerminalDrivers.js';
import { DRIVER_ID, TARGET, askTurn, blockedRow, closingTurn, driverBackend, driverRow, envelope, problem, promptTurn, reply, stoppedRow, uuid } from '../utils/__tests__/driverFixture.js';

const LIST = '/api/terminal-drivers?state=driving&page=0&size=100';
const OTHER = uuid(3);
const showToast = vi.fn();
let backend;

const wait = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function mount(titles = {}) {
  const view = renderHook(({ sessionTitles }) => useTerminalDrivers(showToast, sessionTitles), { initialProps: { sessionTitles: titles } });
  await wait(0);
  return view;
}
const shown = ({ result }) => [...result.current.activeBySession].map(([sessionId, driver]) => [sessionId, driver.id]);
const toasts = () => showToast.mock.calls.map(([toast]) => toast);
function gate() {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { promise, open };
}
const lists = () => backend.calls.filter(call => call.url === LIST).length;
const isTurns = call => call.url.includes('/turns');

beforeEach(() => {
  vi.useFakeTimers();
  backend = driverBackend();
  vi.stubGlobal('fetch', backend.fetch);
  showToast.mockReset();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('5.2 the page-wide poll', () => {
  it('reads at once and again 2 seconds after each finished cycle, never two at a time', async () => {
    const held = gate();
    backend.before = () => held.promise;
    await mount();
    await wait(6_000);
    expect(lists()).toBe(1);
    backend.before = () => undefined;
    await act(async () => { held.open(); });
    await wait(1_999);
    expect(lists()).toBe(1);
    await wait(1);
    expect(lists()).toBe(2);
  });

  it('shows the drivers of every page by their terminal', async () => {
    backend.drivers = Array.from({ length: 130 }, (_, index) => driverRow({ id: uuid(100 + index), sessionId: `demo-${index}` }));
    const view = await mount();
    expect(view.result.current.activeBySession.size).toBe(130);
    expect(view.result.current.activeBySession.get('demo-129').id).toBe(uuid(229));
  });

  it('does not show a driver whose terminal is gone or was replaced', async () => {
    backend.drivers = [driverRow({ currentTerminal: false }), driverRow({ id: OTHER, sessionId: 'demo-2' })];
    expect(shown(await mount())).toEqual([['demo-2', OTHER]]);
  });

  it('keeps the same map while nothing changed', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    const before = view.result.current.activeBySession;
    await wait(2_000);
    expect(view.result.current.activeBySession).toBe(before);
    backend.change(DRIVER_ID, { promptsSent: 3 });
    await wait(2_000);
    expect(view.result.current.activeBySession.get('demo-1').promptsSent).toBe(3);
  });

  it.each([
    ['a refused page', () => problem(503, 'Driver records are busy. Try again'), 'Driver records are busy. Try again'],
    ['an unreachable server', () => Promise.reject(new TypeError('Failed to fetch')), 'Server unreachable'],
    ['an invalid row', () => reply(envelope([driverRow({ state: 'x' })], { size: 100 })), 'The server sent an invalid driver response'],
    ['totals that do not add up', () => reply(envelope([], { size: 100, totalElements: 1 })), 'The server sent an invalid driver response'],
  ])('after %s it keeps what it knew, warns, and proves no stop', async (_name, failure, message) => {
    backend.drivers = [driverRow()];
    const view = await mount();
    expect(view.result.current.stale).toBeNull();
    backend.stop(DRIVER_ID, 'needs_owner');
    backend.before = failure;
    await wait(2_000);
    expect([shown(view), view.result.current.stale]).toEqual([[['demo-1', DRIVER_ID]], message]);
    expect(showToast).not.toHaveBeenCalled();
    // No retry of its own: the next scheduled cycle is the first to ask again.
    const asked = backend.calls.length;
    await wait(1_999);
    expect(backend.calls.length).toBe(asked);
    backend.before = () => undefined;
    await wait(1);
    expect([shown(view), view.result.current.stale]).toEqual([[], null]);
    expect(toasts()).toHaveLength(1);
  });

  it('warns while a driver that left the list cannot be read by its ID, and still shows it', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.stop(DRIVER_ID, 'needs_owner');
    backend.before = call => (call.url.endsWith(DRIVER_ID) ? problem(503, 'The terminals could not be read', { path: call.url }) : undefined);
    await wait(2_000);
    expect([shown(view), view.result.current.stale]).toEqual([[['demo-1', DRIVER_ID]], 'The terminals could not be read']);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('keeps a driver that a page missed and that is still on', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.before = call => (call.url === LIST ? reply(envelope([], { size: 100 })) : undefined);
    await wait(2_000);
    expect([shown(view), view.result.current.stale, toasts()]).toEqual([[['demo-1', DRIVER_ID]], null, []]);
  });

  it('cancels its reads on unmount and ignores what comes later', async () => {
    const signals = [];
    vi.stubGlobal('fetch', (_url, { signal }) => { signals.push(signal); return new Promise(() => {}); });
    const view = await mount();
    view.unmount();
    expect(signals.map(signal => signal.aborted)).toEqual([true]);
    await wait(30_000);
    expect(signals).toHaveLength(1);
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('5.2 the toast at the end', () => {
  it.each([
    ['end_state_reached', 'success', 'Driver finished: Parser fix'],
    ['session_ended', 'warning', 'Driver stopped: Parser fix'], ['driver_failed', 'warning', 'Driver stopped: Parser fix'],
    ['owner', 'warning', 'Driver stopped: Parser fix'],
  ])('says once that a driver ended with %s', async (reason, type, message) => {
    backend.drivers = [driverRow({ promptCap: 2 })];
    await mount({ 'demo-1': { title: 'Parser fix' } });
    backend.stop(DRIVER_ID, reason);
    await wait(10_000);
    expect(toasts()).toEqual([{ type, message }]);
  });

  it('names the terminal by its ID when it has no title, and by its last title when that is gone', async () => {
    backend.drivers = [driverRow(), driverRow({ id: OTHER, sessionId: 'demo-2' })];
    const view = await mount({ 'demo-2': { title: 'Index check' } });
    view.rerender({ sessionTitles: {} });
    backend.stop(DRIVER_ID, 'needs_owner');
    backend.stop(OTHER, 'needs_owner');
    await wait(2_000);
    expect(toasts().map(toast => toast.message).sort()).toEqual(['Driver stopped: Index check', 'Driver stopped: demo-1']);
  });

  it('does not give a replaced terminal the title of its successor', async () => {
    backend.drivers = [driverRow()];
    const view = await mount({ 'demo-1': { title: 'Old work' } });
    backend.change(DRIVER_ID, { currentTerminal: false });
    await wait(2_000);
    view.rerender({ sessionTitles: { 'demo-1': { title: 'New work' } } });
    backend.stop(DRIVER_ID, 'session_ended');
    await wait(2_000);
    expect(toasts().map(toast => toast.message)).toEqual(['Driver stopped: Old work']);
  });

  it('says nothing about drivers that had ended before the page opened', async () => {
    backend.drivers = [stoppedRow({ stopReason: 'needs_owner', message: 'Approve?' })];
    await mount();
    await wait(4_000);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('notices the end of a driver that was replaced between two reads', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.stop(DRIVER_ID, 'end_state_reached');
    backend.drivers = [driverRow({ id: OTHER }), ...backend.drivers];
    await wait(2_000);
    expect(shown(view)).toEqual([['demo-1', OTHER]]);
    expect(toasts().map(toast => toast.message)).toEqual(['Driver finished: demo-1']);
  });
});

describe('a driver that asks its owner', () => {
  const title = { 'demo-1': { title: 'Parser fix' } };
  const NEEDS_YOU = { type: 'warning', message: 'Driver needs you: Parser fix' };

  const decision = 'Ship release 4?\n\nWhy it matters\nChanges production.\n\nRecommendation\nWait for tests.';
  async function asking() {
    backend.drivers = [driverRow({ promptsSent: 0 })];
    const controls = { open: vi.fn(), dismiss: vi.fn() };
    showToast.mockReturnValue(42);
    const view = renderHook(() => useTerminalDrivers(showToast, title, controls));
    await wait(0);
    backend.block(DRIVER_ID, decision);
    await wait(2_000);
    return { ...view, ...controls, notice: toasts()[0] };
  }

  it.each(['lookup', 'panel', 'list'])('ignores a late waiting snapshot from a %s but accepts a later resume', async source => {
    const { result, dismiss } = await asking();
    backend.goOn(DRIVER_ID);
    await wait(2_000);
    dismiss.mockClear();
    const held = gate();
    const old = backend.find(DRIVER_ID);
    let reading;
    if (source === 'lookup') {
      backend.before = call => call.url.includes('sessionId=') ? held.promise : undefined;
      reading = result.current.lookup('demo-1');
    } else if (source === 'panel') {
      backend.before = call => call.url.endsWith(DRIVER_ID) ? held.promise : undefined;
      reading = result.current.openRecord(DRIVER_ID);
    } else {
      backend.before = call => call.url === LIST ? held.promise : undefined;
      await wait(2_000);
    }
    backend.block(DRIVER_ID, decision);
    if (source === 'lookup') await wait(2_000);
    else await act(async () => result.current.lookup('demo-1'));
    expect(result.current.activeBySession.get('demo-1').questionSeq).toBe(2);
    backend.before = () => undefined;
    held.open(source === 'panel' ? reply(old) : reply(envelope([old], { size: source === 'list' ? 100 : 1 }), { target: TARGET }));
    await act(async () => {
      const found = await reading;
      if (source === 'lookup') expect(found.driver.questionSeq).toBe(2);
    });
    if (source === 'panel') expect(result.current.record.driver.questionSeq).toBe(2);
    expect(result.current.activeBySession.get('demo-1').questionSeq).toBe(2);
    await wait(4_000);
    expect(dismiss).not.toHaveBeenCalled();
    expect(toasts()).toHaveLength(2);
    backend.goOn(DRIVER_ID);
    await wait(2_000);
    expect(result.current.activeBySession.get('demo-1').activity).toBe('waiting_for_agent');
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('keeps the second notice when a lookup for the first question arrives late', async () => {
    const { result, dismiss } = await asking();
    const held = gate();
    const old = reply(envelope(backend.drivers), { target: TARGET });
    backend.before = call => call.url.includes('sessionId=') ? held.promise : undefined;
    const lookup = result.current.lookup('demo-1');
    backend.block(DRIVER_ID, decision);
    await wait(2_000);
    expect(toasts()).toHaveLength(2);
    dismiss.mockClear();
    held.open(old);
    await act(async () => {
      expect((await lookup).driver.questionSeq).toBe(2);
    });
    expect(result.current.activeBySession.get('demo-1').questionSeq).toBe(2);
    expect(dismiss).not.toHaveBeenCalled();
    await act(async () => toasts()[1].reply('New'));
    expect(backend.sent('POST')[0][2].seq).toBe(2);
  });

  it('keeps the later question when a panel read returns after a lookup', async () => {
    const { result } = await asking();
    const held = gate();
    const old = reply(backend.find(DRIVER_ID));
    backend.before = call => call.url.endsWith(DRIVER_ID) ? held.promise : undefined;
    const opening = result.current.openRecord(DRIVER_ID);
    backend.block(DRIVER_ID, decision);
    await act(async () => result.current.lookup('demo-1'));
    held.open(old);
    await act(async () => opening);
    expect(result.current.record.driver.questionSeq).toBe(2);
    expect(result.current.activeBySession.get('demo-1').questionSeq).toBe(2);
  });

  it('keeps a newer decision pending while its record still shows an earlier question', async () => {
    const { result } = await asking();
    const old = reply(backend.find(DRIVER_ID));
    backend.block(DRIVER_ID, decision);
    backend.before = call => call.url.endsWith(DRIVER_ID) ? old : undefined;
    await wait(2_000);
    expect(result.current.activeBySession.get('demo-1').questionSeq).toBe(2);
    backend.before = () => undefined;
    await wait(2_000);
    expect(toasts()).toHaveLength(2);
    expect(toasts()[1].reply).toBeTypeOf('function');
  });

  it('replaces an identical question and sends only the new sequence', async () => {
    const { notice, dismiss, open } = await asking();
    backend.block(DRIVER_ID, decision, 2);
    backend.turns.set(DRIVER_ID, [askTurn(1, { message: decision }), askTurn(2, { message: decision })]);
    await wait(2_000);
    expect(dismiss).toHaveBeenCalledWith(42);
    expect(toasts()).toHaveLength(2);
    notice.action.onClick();
    expect(open).not.toHaveBeenCalled();
    await expect(notice.reply('Old')).rejects.toThrow(/no longer open/);
    await act(async () => toasts()[1].reply('New'));
    expect(backend.sent('POST')).toEqual([['POST', `/api/terminal-drivers/${DRIVER_ID}/replies`, { seq: 2, answer: 'New' }]]);
  });

  it('ignores a list begun before reply and never re-fetches the answered question', async () => {
    const { result, notice } = await asking();
    const old = reply(envelope(backend.drivers, { size: 100 }));
    const held = gate();
    backend.before = call => {
      if (call.url === LIST) return held.promise;
      if (call.method === 'POST') return reply({ driverId: DRIVER_ID, seq: 1 });
    };
    await wait(2_000);
    await act(async () => notice.reply('Yes'));
    backend.before = () => undefined;
    held.open(old);
    await wait(0);
    expect(result.current.activeBySession.get('demo-1').activity).toBe('waiting_for_agent');
    backend.goOn(DRIVER_ID);
    await wait(4_000);
    expect(backend.calls.filter(isTurns)).toHaveLength(1);
  });

  it('adopts a later driver record while checking a pending decision', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.block(DRIVER_ID, decision);
    backend.before = call => {
      if (call.url.endsWith(DRIVER_ID)) backend.goOn(DRIVER_ID);
    };
    await wait(2_000);
    expect(view.result.current.activeBySession.get('demo-1').activity).toBe('waiting_for_agent');
    expect(toasts()).toEqual([]);
  });

  it('refuses opening and replying while stale, recovers, and guards a stop in flight', async () => {
    const { notice, open, result } = await asking();
    backend.before = () => problem(503, 'Busy');
    await wait(2_000);
    await expect(notice.reply('Wait')).rejects.toThrow(/refresh before replying/);
    expect(notice.action.onClick()).toBe(false);
    expect(toasts().at(-1).message).toMatch(/until driver status refreshes/);
    backend.before = () => undefined;
    await wait(2_000);
    const held = gate();
    backend.before = () => held.promise;
    let stopping;
    act(() => { stopping = result.current.stop(DRIVER_ID); });
    await expect(notice.reply('Wait')).rejects.toThrow(/no longer open/);
    expect(notice.action.onClick()).toBe(false);
    expect(open).not.toHaveBeenCalled();
    held.open();
    await act(async () => stopping);
  });

  it.each(['unmount', 'replaced'])('disables both actions after %s', async reason => {
    const { notice, open, unmount } = await asking();
    if (reason === 'unmount') unmount();
    else {
      backend.change(DRIVER_ID, { currentTerminal: false });
      await wait(2_000);
    }
    await expect(notice.reply('Wait')).rejects.toThrow(/no longer open/);
    notice.action.onClick();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([400, 409])('preserves the %i refusal when replying', async status => {
    const { notice } = await asking();
    const errors = status === 400 ? [{ field: 'answer', message: 'Please revise' }] : [];
    backend.before = call => problem(status, 'Refused', { path: call.url, errors });
    await expect(notice.reply('Wait')).rejects.toMatchObject({ name: 'DriverApiError', status, errors, message: 'Refused' });
  });

  it('never replies against the next turn when history advanced but the wording did not', async () => {
    backend.drivers = [driverRow({ promptsSent: 0 })];
    await mount();
    backend.block(DRIVER_ID, decision);
    backend.turns.set(DRIVER_ID, [askTurn(1, { message: decision }), askTurn(2, { message: decision })]);
    await wait(2_000);
    expect(toasts()).toEqual([]);
    backend.change(DRIVER_ID, { questionSeq: 2 });
    await wait(2_000);
    expect(toasts()[0].reply).toBeTypeOf('function');
  });

  it('binds a reply to the last question even after earlier questions and skips duplicate sends', async () => {
    backend.drivers = [driverRow({ promptsSent: 0 })];
    const open = vi.fn();
    const dismiss = vi.fn();
    showToast.mockReturnValue(42);
    renderHook(() => useTerminalDrivers(showToast, title, { open, dismiss }));
    await wait(0);
    backend.block(DRIVER_ID, decision, 2);
    backend.turns.set(DRIVER_ID, [askTurn(1), askTurn(2, { message: decision })]);
    await wait(2_000);
    const send = toasts()[0].reply;
    const pending = gate();
    backend.before = call => call.method === 'POST' ? pending.promise : undefined;
    const sending = send('No.');
    await expect(send('Yes.')).rejects.toThrow(/already/);
    backend.goOn(DRIVER_ID);
    pending.open(reply({ driverId: DRIVER_ID, seq: 2 }));
    await act(async () => sending);
    expect(dismiss).toHaveBeenCalledWith(42);
    expect(open).not.toHaveBeenCalled();
    expect(toasts().at(-1)).toMatchObject({ type: 'success', message: 'Reply sent to driver' });
    await wait(2_000);
    await expect(send('Yes.')).rejects.toThrow(/no longer/);
    expect(backend.sent('POST')).toEqual([['POST', `/api/terminal-drivers/${DRIVER_ID}/replies`, { seq: 2, answer: 'No.' }]]);
  });

  it('only offers a verified decision and never replays a failed reply on poll', async () => {
    backend.drivers = [driverRow()];
    await mount(title);
    backend.block(DRIVER_ID, decision);
    backend.turns.set(DRIVER_ID, [promptTurn(1), promptTurn(2), askTurn(3, { message: decision }), askTurn(4)]);
    await wait(2_000);
    expect(toasts().some(item => item.reply)).toBe(false);
    // The history advanced between the driver and history reads. Wait for a new sequence.
    await wait(4_000);
    expect(backend.calls.filter(isTurns)).toHaveLength(1);
    backend.block(DRIVER_ID, decision);
    await wait(2_000);
    const send = toasts().at(-1).reply;
    backend.before = call => call.method === 'POST' ? Promise.reject(new Error('network')) : undefined;
    await expect(send('No.')).rejects.toThrow(/confirm/);
    await wait(4_000);
    expect(backend.sent('POST')).toHaveLength(1);
  });

  it('announces a decision with its stakes and recommendation, and opens only its current terminal', async () => {
    backend.drivers = [driverRow()];
    const open = vi.fn();
    const dismiss = vi.fn();
    showToast.mockReturnValue(42);
    renderHook(() => useTerminalDrivers(showToast, title, { open, dismiss }));
    await wait(0);
    const message = 'Deploy release 4?\n\nWhy it matters\nLive users will see the change.\n\nRecommendation\nWait for the final checks.';
    backend.block(DRIVER_ID, message);
    await wait(6_000);
    expect(toasts()).toEqual([{ ...NEEDS_YOU, detail: message, reply: expect.any(Function), action: { label: 'Open terminal', onClick: expect.any(Function) } }]);
    const click = toasts()[0].action.onClick;
    click();
    expect(open).toHaveBeenCalledWith('demo-1');
    backend.goOn(DRIVER_ID);
    await wait(2_000);
    expect(dismiss).toHaveBeenCalledWith(42);
    click();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Input could not be confirmed. Inspect the terminal before continuing.', 'Driver delivery issue', 'error'],
    ['Grok still shows the prompt with a blank line after it. Check the draft before continuing.', 'Driver delivery issue', 'error'],
    ['No work or dialog was observed within 30 seconds. Check the terminal before continuing.', 'Driver delivery issue', 'error'],
    ['Agent Reviewer did not return a valid decision.', 'Driver paused', 'warning'],
  ])('announces a technical issue once without asking for approval (%s)', async (message, heading, type) => {
    backend.drivers = [driverRow()];
    await mount(title);
    backend.block(DRIVER_ID, message);
    await wait(6_000);
    expect(toasts()).toEqual([{ type, message: `${heading}: Parser fix`, detail: message }]);
  });

  it('stays shown as blocked, and says so once for each question', async () => {
    backend.drivers = [driverRow()];
    const view = await mount(title);
    backend.block(DRIVER_ID);
    await wait(10_000);
    expect(view.result.current.activeBySession.get('demo-1')).toMatchObject({ id: DRIVER_ID, activity: 'blocked', message: 'Approve the deploy?' });
    expect(toasts()).toEqual([NEEDS_YOU]);
    // The next question can follow before the page has seen the driver go on.
    backend.block(DRIVER_ID, 'And the second one?');
    await wait(4_000);
    expect(toasts()).toEqual([NEEDS_YOU, NEEDS_YOU]);
    backend.goOn(DRIVER_ID);
    await wait(4_000);
    expect(view.result.current.activeBySession.get('demo-1').activity).toBe('waiting_for_agent');
    backend.block(DRIVER_ID, 'And the second one?');
    await wait(4_000);
    expect(toasts()).toHaveLength(3);
  });

  it('says nothing about a question from before the page opened, but shows it', async () => {
    backend.drivers = [blockedRow()];
    const view = await mount(title);
    await wait(4_000);
    expect(view.result.current.activeBySession.get('demo-1').activity).toBe('blocked');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('changes nothing for the other drivers', async () => {
    backend.drivers = [driverRow(), driverRow({ id: OTHER, sessionId: 'demo-2' })];
    const view = await mount(title);
    backend.block(DRIVER_ID);
    await wait(4_000);
    expect(shown(view)).toEqual([['demo-1', DRIVER_ID], ['demo-2', OTHER]]);
    expect(view.result.current.activeBySession.get('demo-2').activity).toBe('waiting_for_agent');
    expect(toasts()).toEqual([NEEDS_YOU]);
  });

  it('is switched off like any other', async () => {
    backend.drivers = [blockedRow()];
    const view = await mount(title);
    await act(async () => { await view.result.current.stop(DRIVER_ID); });
    expect([shown(view), toasts()]).toEqual([[], [{ type: 'success', message: 'Driver off' }]]);
  });
});

describe('5.2 switching off', () => {
  it('shows the confirmed stop at once and says only that', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    await act(async () => { await view.result.current.stop(DRIVER_ID); });
    expect(shown(view)).toEqual([]);
    await wait(6_000);
    expect(toasts()).toEqual([{ type: 'success', message: 'Driver off' }]);
  });

  it('waits for the answer before it changes anything, and sends one request for two clicks', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    const held = gate();
    backend.before = call => (call.method === 'PUT' ? held.promise : undefined);
    let both;
    act(() => { both = Promise.all([view.result.current.stop(DRIVER_ID), view.result.current.stop(DRIVER_ID)]); });
    expect([[...view.result.current.stopping], shown(view)]).toEqual([[DRIVER_ID], [['demo-1', DRIVER_ID]]]);
    await act(async () => { held.open(); await both; });
    expect([...view.result.current.stopping]).toEqual([]);
    expect(backend.sent('PUT')).toHaveLength(1);
    expect(toasts()).toHaveLength(1);
  });

  it('keeps two stops at the same time apart', async () => {
    backend.drivers = [driverRow(), driverRow({ id: OTHER, sessionId: 'demo-2' })];
    const view = await mount();
    const held = gate();
    backend.before = call => (call.method === 'PUT' && call.url.endsWith(DRIVER_ID) ? held.promise : undefined);
    let first;
    await act(async () => { first = view.result.current.stop(DRIVER_ID); await view.result.current.stop(OTHER); });
    expect([[...view.result.current.stopping], shown(view)]).toEqual([[DRIVER_ID], [['demo-1', DRIVER_ID]]]);
    await act(async () => { held.open(); await first; });
    expect([shown(view), toasts().map(toast => toast.message)]).toEqual([[], ['Driver off', 'Driver off']]);
  });

  it('holds the end it sees in a poll until its own request is answered', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    const held = gate();
    backend.before = call => (call.method === 'PUT' ? held.promise : undefined);
    let stopped;
    act(() => { stopped = view.result.current.stop(DRIVER_ID); });
    backend.stop(DRIVER_ID, 'owner');
    await wait(4_000);
    expect(showToast).not.toHaveBeenCalled();
    await act(async () => { held.open(); await stopped; });
    expect(toasts()).toEqual([{ type: 'success', message: 'Driver off' }]);
  });

  it('reports the stop that came first instead of its own', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.stop(DRIVER_ID, 'end_state_reached');
    await act(async () => { await view.result.current.stop(DRIVER_ID); });
    await wait(4_000);
    expect(toasts()).toEqual([{ type: 'success', message: 'Driver finished: demo-1' }]);
  });

  it('says why a stop failed, keeps the driver and leaves the rest to the poll', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.before = call => (call.method === 'PUT' ? problem(500, 'The request could not be completed', { path: call.url }) : undefined);
    await act(async () => { await view.result.current.stop(DRIVER_ID); });
    expect([shown(view), toasts()]).toEqual([[['demo-1', DRIVER_ID]], [{ type: 'error', message: 'The request could not be completed' }]]);
    expect(backend.sent('PUT')).toHaveLength(1);
    // The stop was stored although its answer failed.
    backend.stop(DRIVER_ID, 'owner');
    await wait(2_000);
    expect(shown(view)).toEqual([]);
    expect(toasts()).toHaveLength(2);
  });

  it('releases a held end when its request fails', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.before = call => (call.method === 'PUT' ? new Promise(() => {}) : undefined);
    act(() => { view.result.current.stop(DRIVER_ID); });
    backend.stop(DRIVER_ID, 'needs_owner');
    await wait(9_999);
    expect(showToast).not.toHaveBeenCalled();
    await wait(1);
    expect(toasts().map(toast => toast.message)).toEqual(['The server did not answer within 10 seconds', 'Driver stopped: demo-1']);
  });

  it('ignores a list that was read before the stop and arrives after it', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    const held = gate();
    const old = envelope([driverRow()], { size: 100 });
    backend.before = call => (call.url === LIST ? held.promise.then(() => reply(old)) : undefined);
    await wait(2_000);
    await act(async () => { await view.result.current.stop(DRIVER_ID); });
    await act(async () => { held.open(); });
    await wait(0);
    expect(shown(view)).toEqual([]);
    expect(toasts()).toHaveLength(1);
  });
});

describe('5.2 looking up a terminal', () => {
  it('gives the latest record and the target, and starts to watch a driver that is on', async () => {
    const view = await mount();
    backend.drivers = [driverRow()];
    let found;
    await act(async () => { found = await view.result.current.lookup('demo-1'); });
    expect([found.driver.id, found.target, shown(view)]).toEqual([DRIVER_ID, TARGET, [['demo-1', DRIVER_ID]]]);
  });
  it('prefers a driver it knows to be on over an older record', async () => {
    backend.drivers = [stoppedRow({ id: OTHER }), driverRow()];
    const view = await mount();
    let found;
    await act(async () => { found = await view.result.current.lookup('demo-1'); });
    expect(found.driver.id).toBe(DRIVER_ID);
  });
  it('gives the record when the driver it knew has ended meanwhile', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    backend.stop(DRIVER_ID, 'needs_owner');
    backend.drivers = [stoppedRow({ id: OTHER }), ...backend.drivers];
    let found;
    await act(async () => { found = await view.result.current.lookup('demo-1'); });
    expect(found.driver.id).toBe(OTHER);
  });
  it('fails when the lookup fails', async () => {
    const view = await mount();
    backend.before = () => problem(503, 'The terminals could not be read');
    await act(async () => { await expect(view.result.current.lookup('demo-1')).rejects.toThrow('The terminals could not be read'); });
  });
  it('shows a driver the page just started without waiting for the poll', async () => {
    const view = await mount();
    act(() => { view.result.current.noteStarted(driverRow({ promptsSent: 0 })); });
    expect(shown(view)).toEqual([['demo-1', DRIVER_ID]]);
  });
});

describe('5.2 the open record', () => {
  const open = async (view, id = DRIVER_ID) => { await act(async () => { await view.result.current.openRecord(id); }); };

  it('reads the driver and its turns, and again in every cycle', async () => {
    backend.drivers = [driverRow({ promptsSent: 1 })];
    const view = await mount();
    await open(view);
    expect([view.result.current.record.driver.id, view.result.current.record.turns.length]).toEqual([DRIVER_ID, 1]);
    // The count stays the same: only the status of the turn moves on.
    backend.turns.set(DRIVER_ID, [promptTurn(1, { status: 'unconfirmed' })]);
    await wait(2_000);
    expect(view.result.current.record.turns[0].status).toBe('unconfirmed');
  });

  it('reads once more at the end, also when the count did not change', async () => {
    backend.drivers = [driverRow({ promptsSent: 1 })];
    const view = await mount();
    await open(view);
    backend.turns.set(DRIVER_ID, [promptTurn(1), closingTurn(2, 'ask_owner')]);
    backend.stop(DRIVER_ID, 'needs_owner', 'Approve the deploy?');
    await wait(2_000);
    const { driver, turns } = view.result.current.record;
    expect([driver.message, turns.map(turn => turn.action)]).toEqual(['Approve the deploy?', ['prompt', 'ask_owner']]);
    expect(toasts()).toHaveLength(1);
  });

  it('shows its own stop with the final turns before the next cycle', async () => {
    backend.drivers = [driverRow({ promptsSent: 1, activity: 'sending' })];
    backend.turns.set(DRIVER_ID, [promptTurn(1, { status: 'pending' })]);
    const view = await mount();
    await open(view);
    backend.turns.set(DRIVER_ID, [promptTurn(1, { status: 'unconfirmed' })]);
    await act(async () => { await view.result.current.stop(DRIVER_ID); });
    expect([view.result.current.record.driver.state, view.result.current.record.turns[0].status]).toEqual(['stopped', 'unconfirmed']);
  });

  it('ignores a read of the record that began before the stop', async () => {
    backend.drivers = [driverRow({ promptsSent: 1 })];
    const view = await mount();
    await open(view);
    const held = gate();
    let first = true;
    backend.before = call => {
      if (!call.url.endsWith(DRIVER_ID) || call.method === 'PUT' || !first) return undefined;
      first = false;
      return held.promise.then(() => reply(driverRow({ promptsSent: 1 })));
    };
    await wait(2_000);
    await act(async () => { await view.result.current.stop(DRIVER_ID); });
    await act(async () => { held.open(); });
    await wait(0);
    expect([view.result.current.record.driver.state, shown(view)]).toEqual(['stopped', []]);
  });

  it('keeps the turns it has when they cannot be read, and says why', async () => {
    backend.drivers = [driverRow({ promptsSent: 1 })];
    const view = await mount();
    await open(view);
    backend.before = call => (isTurns(call) ? problem(503, 'Driver records are busy. Try again', { path: call.url.split('?')[0] }) : undefined);
    await wait(2_000);
    expect([view.result.current.record.turns.length, view.result.current.record.turnsError, view.result.current.stale])
      .toEqual([1, 'Driver records are busy. Try again', 'Driver records are busy. Try again']);
    backend.before = () => undefined;
    await wait(2_000);
    expect([view.result.current.record.turnsError, view.result.current.stale]).toEqual([null, null]);
  });

  it('closes a record whose terminal is gone, and shows none that is gone already', async () => {
    backend.drivers = [driverRow()];
    const view = await mount();
    await open(view);
    backend.change(DRIVER_ID, { currentTerminal: false });
    await wait(2_000);
    expect(view.result.current.record).toBeNull();
    expect(toasts()).toEqual([{ type: 'warning', message: 'The terminal changed. Open Driver again' }]);
    await act(async () => { await expect(view.result.current.openRecord(DRIVER_ID)).rejects.toThrow('The terminal changed. Open Driver again'); });
    expect(view.result.current.record).toBeNull();
  });

  it('never shows the turns of one driver with another', async () => {
    backend.drivers = [driverRow({ promptsSent: 1 }), stoppedRow({ id: OTHER, sessionId: 'demo-2', promptsSent: 3 })];
    const view = await mount();
    const held = gate();
    backend.before = call => (isTurns(call) && call.url.includes(DRIVER_ID) ? held.promise : undefined);
    let slow;
    await act(async () => { slow = view.result.current.openRecord(DRIVER_ID); await Promise.resolve(); });
    await open(view, OTHER);
    await act(async () => { held.open(); await slow; });
    expect([view.result.current.record.driver.id, view.result.current.record.turns.length]).toEqual([OTHER, 3]);
  });

  it('stops reading a record that was closed, also one still on its way', async () => {
    backend.drivers = [driverRow({ promptsSent: 1 })];
    const view = await mount();
    const held = gate();
    backend.before = call => (isTurns(call) ? held.promise : undefined);
    let slow;
    await act(async () => { slow = view.result.current.openRecord(DRIVER_ID); await Promise.resolve(); });
    act(() => { view.result.current.closeRecord(); });
    await act(async () => { held.open(); await slow; });
    expect(view.result.current.record).toBeNull();
    const asked = backend.calls.filter(isTurns).length;
    await wait(4_000);
    expect(backend.calls.filter(isTurns).length).toBe(asked);
  });
});
