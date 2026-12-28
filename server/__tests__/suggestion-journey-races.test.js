// Socket journeys for Spec §9.2 and §10, using the real scheduler and fixture advisor children.
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createSuggestionBench } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const MAIN = 'race-main';
const PEER = 'race-peer';
const FIRST = ['Trace the private violet task', 'The violet task is in the parser.'];
const NEXT = ['Check the private indigo fix', 'The indigo fix passes.'];
const INTERRUPTED = 'Measure the private orange experiment';
const PEER_TURN = ['Review the private amber task', 'The amber task is in the renderer.'];
const KEYS = ['l', 's', '\x1b[200~draft paste\x1b[201~'];
const CUSTOM_ARG = 'race-private-advisor-argument';
const answer = ([request]) => `Go on after: ${request}`;

let bench;
let consoleSpies;
let expectedWrites;

beforeEach(async () => {
  expectedWrites = [];
  consoleSpies = ['log', 'info', 'debug', 'warn', 'error'].map(method =>
    vi.spyOn(console, method).mockImplementation(() => {}));
  bench = await createSuggestionBench();
  bench.configure();
});

afterEach(async () => {
  try {
    if (!bench) return;
    await bench.close();
    expect(bench.writes).toEqual(expectedWrites);
    const calls = [...Object.values(bench.logger), ...consoleSpies].flatMap(spy => spy.mock.calls);
    const logged = inspect(calls, { depth: null, maxArrayLength: null, maxStringLength: null });
    const privateValues = [
      ...FIRST, ...NEXT, INTERRUPTED, ...PEER_TURN, 'draft paste', CUSTOM_ARG,
      '--output-format', '--no-session-persistence',
    ];
    for (const text of privateValues) expect(logged.includes(text)).toBe(false);
  } finally {
    bench = undefined;
    vi.restoreAllMocks();
  }
});

function packet({ input }) {
  return JSON.parse(input.slice(input.indexOf('{'))).context;
}

function expectTurn(record, [request, reply]) {
  expect(packet(record)).toMatchObject({ currentRequest: request, latestReply: reply });
}

async function held() {
  bench.advise('hold');
  const tab = await bench.look(MAIN);
  await tab.shows('pending');
  await bench.started(1);
  const [start] = bench.starts();
  expectTurn(start, FIRST);
  return { tab, pid: start.pid };
}

function expectNoAdvice(...tabs) {
  for (const tab of tabs) {
    expect(tab.names()).not.toContain('visible');
    expect(tab.frames.some(frame => frame.type === 'suggestion_insert')).toBe(false);
  }
}

// Codex with itself is already covered by suggestion-scheduler-integration.
// The mixed pairs exercise every provider on both sides of the same-folder boundary.
const sameProviderPairs = SUGGESTION_PROVIDERS.filter(provider => provider !== 'codex')
  .map(provider => [provider, provider]);
const mixedProviderPairs = SUGGESTION_PROVIDERS.map((provider, index) =>
  [provider, SUGGESTION_PROVIDERS[(index + 1) % SUGGESTION_PROVIDERS.length]]);

describe('tabs in the same repository', () => {
  it.each([...sameProviderPairs, ...mixedProviderPairs])('keeps %s and %s context separate', async (first, second) => {
    const main = bench.terminal(MAIN, first, 1);
    const peer = bench.terminal(PEER, second, 2);
    expect(main.cwd).toBe(peer.cwd);
    main.turn(...FIRST);
    peer.turn(...PEER_TURN);

    const left = await bench.look(MAIN);
    expect(await left.shows('visible')).toMatchObject({ text: answer(FIRST) });
    // Switching tabs in one window reports blur. Focus alone can be a different browser.
    left.blur();
    const right = await bench.look(PEER);
    expect(await right.shows('visible')).toMatchObject({ text: answer(PEER_TURN) });
    expect(left.last()).toMatchObject({ state: 'visible', text: answer(FIRST) });
    right.blur();
    left.focus();
    await bench.pass();
    expect(right.names()).toEqual(['pending', 'visible']);
    expect(left.names()).toEqual(['pending', 'visible']);

    const starts = bench.starts();
    expect(starts).toHaveLength(2);
    const [leftStart, rightStart] = starts;
    expect(packet(leftStart)).toMatchObject({ objective: FIRST[0], exchanges: [] });
    expect(packet(rightStart)).toMatchObject({ objective: PEER_TURN[0], exchanges: [] });
    expectTurn(leftStart, FIRST);
    expectTurn(rightStart, PEER_TURN);
    for (const text of PEER_TURN) expect(leftStart.input).not.toContain(text);
    for (const text of FIRST) expect(rightStart.input).not.toContain(text);
    expect(left.states().filter(state => state.state === 'visible').map(state => state.text)).toEqual([answer(FIRST)]);
    expect(right.states().filter(state => state.state === 'visible').map(state => state.text)).toEqual([answer(PEER_TURN)]);
  });
});

it.each(['codex', 'claude'])('skips an interrupted %s turn and asks once for its next complete turn', async provider => {
  const terminal = bench.terminal(MAIN, provider, 1, [FIRST]);
  terminal.begin(INTERRUPTED);
  const tab = await bench.look(MAIN);
  await tab.shows('waiting');
  expect(bench.starts()).toHaveLength(0);
  terminal.interrupt();
  await bench.pass();
  expect(bench.starts()).toHaveLength(0);
  expectNoAdvice(tab);

  terminal.turn(...NEXT);
  expect(await tab.shows('visible')).toMatchObject({ text: answer(NEXT) });
  await bench.pass();
  const starts = bench.starts();
  expect(starts).toHaveLength(1);
  expectTurn(starts[0], NEXT);
  expect(packet(starts[0])).toMatchObject({
    objective: FIRST[0],
    exchanges: [{ user: FIRST[0], assistant: FIRST[1] }],
  });
  expect(starts[0].input).not.toContain(INTERRUPTED);
});

describe('an advisor in flight on Claude', () => {
  let terminal;
  beforeEach(() => { terminal = bench.terminal(MAIN, 'claude', 1, [FIRST]); });

  it('cancels an old result on a new turn and only shows the new advice', async () => {
    const { tab, pid } = await held();
    terminal.begin(NEXT[0]);
    await bench.gone(pid);
    bench.release();
    terminal.end(NEXT[1]);
    expect(await tab.shows('visible')).toMatchObject({ text: answer(NEXT) });
    await bench.pass();
    const starts = bench.starts();
    expect(starts).toHaveLength(2);
    expectTurn(starts[1], NEXT);
    expect(tab.states().filter(state => state.state === 'visible').map(state => state.text)).toEqual([answer(NEXT)]);
  });

  it('cancels a replaced advisor and sends only the next turn to its replacement', async () => {
    const replacement = await bench.installAdvisor(CUSTOM_ARG);
    const { tab, pid } = await held();
    bench.configure({ agentId: replacement.id });
    await bench.gone(pid);
    bench.release();
    await tab.shows('finished');
    await bench.pass();
    expect(bench.starts()).toHaveLength(1);
    expectNoAdvice(tab);

    terminal.turn(...NEXT);
    expect(await tab.shows('visible')).toMatchObject({ text: answer(NEXT) });
    await bench.pass();
    const starts = bench.starts();
    expect(starts).toHaveLength(2);
    const custom = bench.settings.background(replacement.id);
    expect(starts[0].executable).not.toBe(custom.executable);
    expect(starts[1].executable).toBe(custom.executable);
    expectTurn(starts[1], NEXT);
  });

  it.each(['blur', 'another controller'])('cancels an old result on %s', async change => {
    const { tab, pid } = await held();
    const watched = [tab];
    if (change === 'blur') tab.blur();
    else watched.push(await bench.look(MAIN));

    await bench.gone(pid);
    bench.release();
    if (change === 'blur') tab.focus();
    await watched.at(-1).shows('finished');
    await bench.pass();
    expect(bench.starts()).toHaveLength(1);
    expectNoAdvice(...watched);
  });

  it('does not replay after reconnecting during and after a request', async () => {
    const { tab, pid } = await held();
    await tab.close();
    const replacement = await bench.look(MAIN);
    await bench.gone(pid);
    bench.release();
    await replacement.shows('finished');

    await replacement.close();
    const later = await bench.look(MAIN);
    await later.shows('finished');
    await bench.pass();
    expect(bench.starts()).toHaveLength(1);
    expectNoAdvice(tab, replacement, later);
  });

  it('does not replay a visible result on a fresh attachment', async () => {
    const first = await bench.look(MAIN);
    await first.shows('visible');
    await first.close();

    const reconnected = await bench.look(MAIN);
    await reconnected.shows('finished');
    await bench.pass();
    const starts = bench.starts();
    expect(starts).toHaveLength(1);
    expectTurn(starts[0], FIRST);
    expectNoAdvice(reconnected);
  });

  it('delivers typed keys and a literal paste unchanged while cancelling advice', async () => {
    const { tab, pid } = await held();
    expectedWrites = KEYS.map(key => [MAIN, key]);
    for (const key of KEYS) tab.type(key);
    await vi.waitFor(() => expect(bench.writes).toEqual(expectedWrites));
    await bench.gone(pid);
    bench.release();
    await bench.pass();
    expect(bench.starts()).toHaveLength(1);
    expectNoAdvice(tab);
  });

  it('keeps a crashing advisor’s stderr out of logs and emits a safe failure', async () => {
    // The crash fixture writes the latest reply verbatim to stderr.
    bench.advise('crash');
    const tab = await bench.look(MAIN);
    expect(await tab.shows('failed')).toMatchObject({ reason: 'execution_failed' });
    await bench.pass();
    const starts = bench.starts();
    expect(starts).toHaveLength(1);
    expectTurn(starts[0], FIRST);
    expectNoAdvice(tab);
  });
});
