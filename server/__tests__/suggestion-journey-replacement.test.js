import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const TERMINAL = 'replacement-history';
const OBJECTIVE = 'Implement the service with PostgreSQL';
const CURRENT_REQUEST = 'Check the result';
const CONTINUATIONS = Array.from({ length: 6 }, (_, index) => ({
  user: 'Continue',
  assistant: `Completed step ${index + 1}.`,
}));

let bench;

beforeEach(async () => {
  bench = await createSuggestionBench();
  bench.configure();
});

afterEach(async () => {
  const closed = bench;
  bench = undefined;
  await closed?.close();
});

async function lookAfter(exchanges) {
  const history = [[OBJECTIVE, 'I will implement the service.']];
  for (const { user, assistant } of exchanges) history.push([user, assistant]);
  const terminal = bench.terminal(TERMINAL, 'claude', 1, history);
  terminal.turn(CURRENT_REQUEST, 'The result is ready.');
  return bench.look(TERMINAL);
}

async function advisorContextAfter(exchanges) {
  const tab = await lookAfter(exchanges);
  await tab.shows('visible');
  const starts = bench.starts();
  expect(starts).toHaveLength(1);
  const [{ input }] = starts;
  const { context } = JSON.parse(input.slice(input.indexOf('{')));
  expect(context).toMatchObject({
    objective: OBJECTIVE,
    currentRequest: CURRENT_REQUEST,
    latestReply: 'The result is ready.',
  });
  return context;
}

// Emphasis on each cue that has to be found for the correction to be kept.
const emphasizedCues = marker => [
  `${marker}Swap${marker} PostgreSQL for SQLite`,
  `Move ${marker}from${marker} PostgreSQL to SQLite`,
  `Drop PostgreSQL and ${marker}use${marker} SQLite`,
];

const LONG_RUN = '_'.repeat(40);

describe('replacement exchanges at advisor stdin', () => {
  it.each([
    '**Swap** PostgreSQL for SQLite',
    '**Move** from PostgreSQL to SQLite',
    '**Drop** PostgreSQL and use SQLite',
    'Swap PostgreSQL for SQLite',
    'Move from PostgreSQL to SQLite',
    'Drop PostgreSQL and use SQLite',
    'Migrate from PostgreSQL to SQLite',
    'Transition from PostgreSQL to SQLite',
    'Ditch PostgreSQL and use SQLite',
    'Switch from PostgreSQL to SQLite',
    ...emphasizedCues('___'),
    ...emphasizedCues('***'),
    // Emphasis has no longest marker run: four or more, one kind or nested, leave the cue a cue.
    '____Swap____ PostgreSQL for SQLite',
    'Move ____from____ PostgreSQL to SQLite',
    'Ditch PostgreSQL and ____use____ SQLite',
    'Switch ____to____ SQLite',
    '**__Swap__** PostgreSQL for SQLite',
    ...emphasizedCues('****'),
    `${LONG_RUN}Swap${LONG_RUN} PostgreSQL for SQLite`,
  ])('preserves the exact pair for "%s" before the five latest Continue pairs', async user => {
    const correction = { user, assistant: 'I will use SQLite.' };
    const context = await advisorContextAfter([correction, ...CONTINUATIONS]);
    expect(context.exchanges).toEqual([correction, ...CONTINUATIONS.slice(1)]);
  });

  it.each([
    '___Swap___ PostgreSQL for SQLite',
    '____Swap____ PostgreSQL for SQLite',
  ])('preserves "%s" for an explicit background command', async user => {
    const installed = bench.installAdvisor('Explicit');
    bench.configure({ agentId: installed.id });
    const correction = { user, assistant: 'I will use SQLite.' };
    const context = await advisorContextAfter([correction, ...CONTINUATIONS]);
    expect(context.exchanges).toEqual([correction, ...CONTINUATIONS.slice(1)]);
    expect(bench.starts()[0].executable).toContain('custom-advisor-');
  });

  it.each([
    ['mixed', [
      '**Swap** Engine A for Engine B',
      '**Move** from Engine B to Engine C',
      '**Drop** Engine C and use Engine D',
      'Migrate from Engine D to Engine E',
      'Transition from Engine E to Engine F',
      'Ditch Engine F and use Engine G',
      '**Swap** Engine G for Engine H',
    ]],
    ['triple underscore', [
      '___Swap___ Engine A for Engine B',
      'Move ___from___ Engine B to Engine C',
      'Drop Engine C and ___use___ Engine D',
      '___Swap___ Engine D for Engine E',
      'Move ___from___ Engine E to Engine F',
      'Drop Engine F and ___use___ Engine G',
      '___Swap___ Engine G for Engine H',
    ]],
    ['four-marker', [
      '____Swap____ Engine A for Engine B',
      'Move ____from____ Engine B to Engine C',
      'Ditch Engine C and ____use____ Engine D',
      '**__Swap__** Engine D for Engine E',
      'Move ****from**** Engine E to Engine F',
      'Drop Engine F and ****use**** Engine G',
      '____Swap____ Engine G for Engine H',
    ]],
  ])('withholds before starting an advisor when seven %s corrections cannot fit', async (_kind, requests) => {
    const corrections = requests.map((user, index) => ({ user, assistant: `Applied correction ${index + 1}.` }));
    const tab = await lookAfter(corrections);
    await until(
      () => ['withheld', 'visible'].includes(tab.last()?.state),
      'a withholding decision or visible advice',
    );
    await bench.pass();

    expect(tab.last()).toEqual({ state: 'withheld', reason: 'context_too_large' });
    expect(tab.states().map(({ state }) => state)).not.toContain('visible');
    expect(bench.starts()).toEqual([]);
  });

  it('evicts a request with a move verb but no explicit replacement', async () => {
    const request = { user: 'Migrate the helper to utils', assistant: 'The helper moved.' };
    const context = await advisorContextAfter([request, ...CONTINUATIONS]);
    expect(context.exchanges).toEqual(CONTINUATIONS);
  });
});
