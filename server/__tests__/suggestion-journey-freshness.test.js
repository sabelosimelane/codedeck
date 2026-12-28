// Socket journeys for current evidence and complete history: what the advisor process really received
// and which frames reached the tab, over the real service, SQLite and provider records on disk.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createSuggestionBench, RULES, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const MAIN = 'fresh-main';
const FIRST = ['Trace the violet task', 'The violet task is in the parser.'];
const NEXT = ['Check the indigo fix', 'The indigo fix passes.'];
const NEW_RULES = 'Write a changelog line for each change.\n';
const STAGES = ['pending', 'visible'];
const MOVING = ['claude', 'codex', 'cursor', 'agy', 'opencode', 'kiro'];
const answer = ([request]) => `Go on after: ${request}`;

let bench;
let expectedWrites;

beforeEach(async () => {
  expectedWrites = [];
  bench = await createSuggestionBench();
  bench.configure();
});

afterEach(async () => {
  try {
    if (!bench) return;
    await bench.close();
    expect(bench.writes).toEqual(expectedWrites);
  } finally {
    bench = undefined;
  }
});

const packet = ({ input }) => JSON.parse(input.slice(input.indexOf('{'))).context;
const packets = () => bench.starts().map(packet);
const visible = tab => tab.states().filter(({ state }) => state === 'visible').map(({ text }) => text);
const grants = tab => tab.frames.filter(({ type }) => type === 'suggestion_insert');

/** A terminal whose first turn was claimed: its advice is still `pending`, or already `visible`. */
async function claimed(provider, stage) {
  const terminal = bench.terminal(MAIN, provider, 1);
  terminal.turn(...FIRST);
  if (stage === 'pending') bench.advise('hold');
  const tab = await bench.look(MAIN);
  const shown = await tab.shows(stage);
  await bench.started(1);
  expect(packets()).toEqual([expect.objectContaining({ currentRequest: FIRST[0], latestReply: FIRST[1] })]);
  expect(packets()[0]).not.toHaveProperty('instructions');
  const seen = tab.states().length;
  return {
    terminal, tab, seen,
    /** The advisor answers, or the owner asks for the text that is on the screen. */
    proceed() {
      if (stage === 'pending') bench.release();
      else tab.insert(shown.id);
    },
    /** What the tab may have been shown of the first turn: nothing that came after the change. */
    shownBefore: stage === 'pending' ? [] : [answer(FIRST)],
  };
}

function anotherProject() {
  const folder = path.join(path.dirname(bench.cwd), 'second-project');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'AGENTS.md'), NEW_RULES);
  return folder;
}

describe.each(STAGES)('evidence that changed while advice was %s', stage => {
  it.each(SUGGESTION_PROVIDERS)('drops advice on an earlier %s turn and asks once about the new one', async provider => {
    const { terminal, tab, proceed, shownBefore } = await claimed(provider, stage);
    terminal.record(...NEXT);
    proceed();
    await until(() => visible(tab).includes(answer(NEXT)), () => `the new advice, got ${JSON.stringify(tab.states())}`);
    await bench.pass();

    expect(visible(tab)).toEqual([...shownBefore, answer(NEXT)]);
    expect(grants(tab)).toEqual([]);
    expect(bench.requests()).toEqual([FIRST[0], NEXT[0]]);
    expect(packets()[1]).toMatchObject({
      currentRequest: NEXT[0], latestReply: NEXT[1], exchanges: [{ user: FIRST[0], assistant: FIRST[1] }],
    });
  });

  const rulesFile = () => path.join(bench.cwd, 'AGENTS.md');
  it.each([
    ['a removed conversation', 'claude', terminal => fs.rmSync(terminal.file), { state: 'withheld', reason: 'missing_objective' }],
    ['a gap in the record', 'codex', terminal => terminal.damage(), { state: 'withheld', reason: 'incomplete_history' }],
    ['a malformed record', 'claude', terminal => fs.appendFileSync(terminal.file, 'timer, not JSON\n'), { state: 'failed', reason: 'invalid_data' }],
  ])('drops it on %s', async (_change, provider, change, expected) => {
    const { terminal, tab, seen, proceed, shownBefore } = await claimed(provider, stage);
    change(terminal);
    proceed();
    // Unlike a move, this is seen only once the advisor's answer is in, and that takes real time the
    // scheduler's clock does not shorten: the runner first looks through the process table.
    await until(() => tab.states().length > seen, () => `news of the first turn, got ${JSON.stringify(tab.states())}`);
    await bench.pass();

    expect(visible(tab)).toEqual(shownBefore);
    expect(grants(tab)).toEqual([]);
    expect(tab.last()).toEqual(expected);
    // The same turn is never asked about again, whatever became of its evidence.
    expect(bench.starts()).toHaveLength(1);
  });

  it.each([
    ['unchanged', () => {}],
    ['unreadable', () => { fs.rmSync(rulesFile()); fs.mkdirSync(rulesFile()); }],
    ['revised', () => fs.writeFileSync(rulesFile(), NEW_RULES)],
  ])('keeps advice when project instructions are %s', async (_change, change) => {
    const { tab, proceed } = await claimed('claude', stage);
    change();
    proceed();
    if (stage === 'pending') tab.insert((await tab.shows('visible')).id);
    const grant = await until(() => grants(tab)[0], 'the insertion');
    expectedWrites = [[MAIN, answer(FIRST)]];
    expect(tab.paste(grant)).toBe(true);
    await vi.waitFor(() => expect(bench.writes).toEqual(expectedWrites));
    await bench.pass();

    expect(visible(tab)).toEqual([answer(FIRST)]);
    expect(grants(tab)).toHaveLength(1);
    expect(bench.starts()).toHaveLength(1);
  });

  it.each(MOVING)('drops it when %s moves to another project', async provider => {
    const { terminal, tab, seen, proceed, shownBefore } = await claimed(provider, stage);
    terminal.moveTo(anotherProject());
    proceed();
    await bench.pass();

    expect(visible(tab)).toEqual(shownBefore);
    expect(grants(tab)).toEqual([]);
    expect(tab.states().length).toBeGreaterThan(seen);
    expect(bench.starts()).toHaveLength(1);
  });
});

describe('a resumed conversation in another project', () => {
  it.each(MOVING)('omits both projects’ instructions when %s resumes there', async provider => {
    const { terminal, tab } = await claimed(provider, 'visible');
    terminal.moveTo(anotherProject());
    terminal.turn(...NEXT);
    await until(() => visible(tab).includes(answer(NEXT)), () => `the new advice, got ${JSON.stringify(tab.states())}`);
    await bench.pass();

    expect(bench.requests()).toEqual([FIRST[0], NEXT[0]]);
    expect(packets()[1]).not.toHaveProperty('instructions');
    expect(bench.starts()[1].input).not.toContain(NEW_RULES.trim());
    expect(bench.starts()[1].input).not.toContain(RULES.trim());
  });

  it.each(MOVING)('asks nothing while the records of %s still name the old project', async provider => {
    const { terminal, tab } = await claimed(provider, 'visible');
    terminal.moveTo(anotherProject(), { recorded: false });
    terminal.turn(...NEXT);
    await bench.pass();

    expect(tab.last().state).toBe('withheld');
    expect(bench.starts()).toHaveLength(1);
    expect(visible(tab)).toEqual([answer(FIRST)]);
  });
});

const OBJECTIVE = 'Implement the service with PostgreSQL';
const SIX_LATER = Array.from({ length: 6 }, (_, index) => `Review part ${index + 1}`);

/** A tab on a conversation in which these requests were all answered. */
async function lookAfter(requests) {
  const terminal = bench.terminal(MAIN, 'claude', 1, requests.slice(0, -1).map(request => [request, 'OK']));
  terminal.turn(requests.at(-1), 'OK');
  return bench.look(MAIN);
}

/** The exchanges the advisor got about the last of these turns. */
async function exchangesOf(requests) {
  const tab = await lookAfter(requests);
  await tab.shows('visible');
  expect(bench.starts()).toHaveLength(1);
  const [context] = packets();
  expect(context).toMatchObject({ objective: requests[0], currentRequest: requests.at(-1) });
  return context.exchanges.map(({ user }) => user);
}

describe('the history the advisor receives', () => {
  it.each([1, 3, 4, 5, 6, 7])('holds the latest of %i earlier exchanges, six at most', async count => {
    const earlier = Array.from({ length: count }, (_, index) => `Review part ${index + 1}`);
    expect(await exchangesOf([...earlier, 'Check the result'])).toEqual(earlier.slice(-6));
  });

  it.each([
    'Replace PostgreSQL with SQLite', 'Use SQLite in place of PostgreSQL', 'Switch to SQLite',
    'Change the database to SQLite', 'Actually use SQLite', 'Use SQLite instead',
    'Swap PostgreSQL for SQLite', 'Move from PostgreSQL to SQLite', 'Drop PostgreSQL and use SQLite',
    'Switch from PostgreSQL to SQLite', 'Switch from PostgreSQL to SQLite.',
  ])('keeps the replacement "%s" beyond the six latest exchanges', async correction => {
    const requests = [OBJECTIVE, correction, ...SIX_LATER, 'Check the result'];
    expect(await exchangesOf(requests)).toEqual([correction, ...SIX_LATER.slice(-5)]);
  });

  it.each([
    'Swap PostgreSQL for SQLite', 'Move from PostgreSQL to SQLite', 'Drop PostgreSQL and use SQLite',
  ])('keeps the replacement "%s" when the owner only said Continue since', async correction => {
    const requests = [OBJECTIVE, correction, ...Array(6).fill('Continue'), 'Check the result'];
    expect(await exchangesOf(requests)).toEqual([correction, ...Array(5).fill('Continue')]);
  });

  it('lets an ordinary request that moves something go like any other old one', async () => {
    const requests = [OBJECTIVE, 'Move the helper to utils', ...SIX_LATER, 'Check the result'];
    expect(await exchangesOf(requests)).toEqual(SIX_LATER);
  });

  it.each([
    'Swap PostgreSQL for SQLite', 'Move from PostgreSQL to SQLite', 'Drop PostgreSQL and use SQLite',
  ])('asks no advisor when seven replacements like "%s" cannot all be shown', async correction => {
    const tab = await lookAfter([OBJECTIVE, ...Array(7).fill(correction), 'Check the result']);
    await tab.shows('withheld');
    await bench.pass();

    expect(tab.last()).toEqual({ state: 'withheld', reason: 'context_too_large' });
    expect(visible(tab)).toEqual([]);
    expect(bench.starts()).toEqual([]);
  });
});
