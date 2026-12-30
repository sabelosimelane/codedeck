/** How the agents that take turns to start a crew run are judged. Runs and agents are invented. */
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  starterAdvice, STARTER_MIN_RUNS, STARTER_MORE, STARTER_ROTATIONS, STARTER_TIMES, validateCrewStarters, validateStarterPage,
} from '../../shared/crew-starters.mjs';
import { checkedOutcome, scoreStarters } from '../pipelines/crew-starters.js';
import { createNoteStore } from '../pipelines/note-store.js';

const EFFORTS = ['low', 'medium', 'high'];
const W = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-01-05T09:00:00.000Z';
const agent = (name, more = {}) => ({ name, provider: 'claude', model: `model-${name}`, effort: 'medium', efforts: EFFORTS, startedWith: ['medium'], waiting: true, ...more });
const started = (n, by, more = {}) => ({ workflowRunId: W(n), at, rotation: 1, agent: by, agentMs: 60_000, ...more });
const reply = (more = {}) => ({ asOf: at, profile: 'trial', rotation: 1, agents: [agent('ash'), agent('birch')], runs: [started(1, 'ash')], ...more });
const request = { profile: 'trial', rotations: STARTER_ROTATIONS };

describe('the advice about an agent', () => {
  const advice = (sentBack, others, more = {}) => starterAdvice({ sentBack, others, effort: 'medium', efforts: EFFORTS, startedWith: ['medium'], ...more });
  const none = { advice: null, nextEffort: null };
  const five = [1, 1, 1, 1, 1];

  it('is none until it and the others together have enough checked runs', () => {
    expect(STARTER_MIN_RUNS).toBe(5);
    expect(advice([9, 9, 9, 9], five)).toEqual(none);
    expect(advice([9, 9, 9, 9, 9], [1, 1, 1, 1])).toEqual(none);
    expect(advice([9, 9, 9, 9, 9], five)).toEqual({ advice: 'raise_effort', nextEffort: 'high' });
    expect(advice([], [])).toEqual(none);
  });

  it('needs its work sent back twice as often, and once more in a run', () => {
    expect([STARTER_TIMES, STARTER_MORE]).toEqual([2, 1]);
    expect(advice([4, 4, 4, 4, 4], [2, 2, 2, 2, 2]).advice).toBe('raise_effort');
    expect(advice([4, 4, 4, 4, 3], [2, 2, 2, 2, 2])).toEqual(none);
    // Twice as often, of very little.
    expect(advice([1, 0, 1, 0, 1], [0, 1, 0, 0, 0])).toEqual(none);
    expect(advice([1, 1, 1, 1, 1], [0, 0, 0, 0, 0]).advice).toBe('raise_effort');
    // A third is not a number a computer holds: exactly twice as often still counts.
    expect(advice([2, 2, 2, 2, 2, 4], [1, 1, 1, 1, 1, 2]).advice).toBe('raise_effort');
  });

  it('is more effort first, and another agent when that was tried or there is none', () => {
    const behind = more => advice([5, 5, 5, 5, 5], five, more);
    expect(behind({ effort: 'low', startedWith: ['low'] })).toEqual({ advice: 'raise_effort', nextEffort: 'medium' });
    expect(behind({ effort: 'high', startedWith: ['high'] })).toEqual({ advice: 'replace', nextEffort: null });
    expect(behind({ effort: 'medium', startedWith: ['low', 'medium'] })).toEqual({ advice: 'replace', nextEffort: null });
    // Less effort was tried since, not more.
    expect(behind({ effort: 'medium', startedWith: ['high', 'medium'] })).toEqual({ advice: 'raise_effort', nextEffort: 'high' });
    // The CLI's own effort is not one of the list, so nobody can say which comes next.
    expect(behind({ effort: null, startedWith: [null] })).toEqual({ advice: 'raise_effort', nextEffort: null });
    expect(behind({ effort: 'medium', startedWith: [null, 'medium'] })).toEqual({ advice: 'replace', nextEffort: null });
    expect(behind({ effort: null, efforts: [], startedWith: [null] })).toEqual({ advice: 'replace', nextEffort: null });
  });

  it.each([
    ['sentBack', { sentBack: null }], ['sentBack', { sentBack: [-1] }], ['sentBack', { sentBack: [1.5] }], ['others', { others: ['1'] }],
    ['effort', { effort: 'huge' }], ['efforts', { efforts: null }], ['startedWith', { startedWith: 'low' }],
  ])('refuses an invalid %s (%j)', (field, change) => {
    expect(() => starterAdvice({ sentBack: five, others: five, effort: 'medium', efforts: EFFORTS, startedWith: [], ...change })).toThrow(new RegExp(`starter ${field}`));
  });
});

describe('the outcome of a run', () => {
  let notes;
  const steps = [
    { kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build what is asked.' },
    { kind: 'node', name: 'Verify', role: 'Tester', prompt: 'Check what was built.' },
  ];
  const run = (more = {}) => ({ id: W(1), purpose: 'work', status: 'complete', definition: { steps }, ...more });
  beforeEach(() => { notes = createNoteStore(new Database(':memory:')); });
  const note = (attempt, content, step = 1, status = 'written') => notes.add({
    runId: W(1), stepIndex: step, stepName: steps[step].name, attempt, pass: attempt, status,
    summary: status === 'written' ? 'done' : null, content: status === 'written' ? content : null,
  });
  const repair = (attempt, id) => `REPAIR ${attempt} ${id} | src/a.js:1 | expected 1, got 2`;

  it('counts how often the independent check sent the work back, not how much it found', () => {
    note(1, `${repair(1, 'form.empty')}\n${repair(1, 'form.long')}`);
    note(2, repair(2, 'form.long'));
    note(3, 'All checks passed.');
    expect(checkedOutcome(run(), notes)).toEqual({ sentBack: 2, completed: true });
    expect(checkedOutcome(run({ status: 'stopped' }), notes)).toEqual({ sentBack: 2, completed: false });
  });

  it('is nothing sent back when the first check passed', () => {
    note(1, 'All checks passed.');
    expect(checkedOutcome(run(), notes)).toEqual({ sentBack: 0, completed: true });
  });

  it('is unknown while the run goes on, before anyone checked it, for an eval and for a run of another CodeDeck', () => {
    expect(checkedOutcome(null, notes)).toBeNull();
    expect(checkedOutcome(run(), notes)).toBeNull();
    note(1, 'Built it.', 0);
    note(1, null, 1, 'missing');
    expect(checkedOutcome(run(), notes)).toBeNull();
    note(2, repair(2, 'form.empty'));
    for (const status of ['pending', 'running', 'needs_input', 'limit_paused', 'awaiting_approval']) expect(checkedOutcome(run({ status }), notes)).toBeNull();
    for (const status of ['complete', 'stopped', 'error', 'interrupted']) expect(checkedOutcome(run({ status }), notes)).toMatchObject({ sentBack: 1 });
    expect(checkedOutcome(run({ purpose: 'eval' }), notes)).toBeNull();
  });

  it('refuses evidence it cannot read', () => {
    note(1, 'REPAIR 1 what is this');
    expect(() => checkedOutcome(run(), notes)).toThrow(/Invalid verifier evidence in run/);
  });
});

describe('the score of the agents', () => {
  const outcomes = Object.entries({ 1: 4, 2: 1, 3: 5, 4: 0 }).map(([n, sentBack]) => [W(n), { sentBack, completed: sentBack < 5 }]);
  const outcomeOf = id => new Map(outcomes).get(id) ?? null;

  it('puts the runs each started beside those of the others', () => {
    const runs = [started(1, 'ash'), started(2, 'birch'), started(3, 'ash', { agentMs: 30_000 }), started(4, 'birch'), started(5, 'ash'), started(null, 'birch', { workflowRunId: null, agentMs: null })];
    expect(scoreStarters(reply({ runs }), outcomeOf)).toEqual([
      { name: 'ash', provider: 'claude', model: 'model-ash', effort: 'medium', waiting: true, started: 3, sentBack: [4, 5], completed: 1, agentMs: 90_000, othersAverage: 0.5, advice: null, nextEffort: null },
      { name: 'birch', provider: 'claude', model: 'model-birch', effort: 'medium', waiting: true, started: 3, sentBack: [1, 0], completed: 2, agentMs: 120_000, othersAverage: 4.5, advice: null, nextEffort: null },
    ]);
  });

  it('advises about the one that falls behind', () => {
    const counts = [6, 5, 4, 6, 4, 2, 1, 2, 0, 1];
    const runs = counts.map((_, index) => started(index + 1, index < 5 ? 'ash' : 'birch'));
    const rows = scoreStarters(reply({ runs }), id => ({ sentBack: counts[Number(id.slice(-12)) - 1], completed: true }));
    expect(rows.map(row => [row.name, row.advice, row.nextEffort])).toEqual([['ash', 'raise_effort', 'high'], ['birch', null, null]]);
  });

  it('has nothing to compare one agent with', () => {
    const [row] = scoreStarters(reply({ agents: [agent('ash')] }), outcomeOf);
    expect(row).toMatchObject({ sentBack: [4], othersAverage: null, advice: null });
  });

  it('asks about each run once', () => {
    const asked = [];
    scoreStarters(reply({ runs: [started(1, 'ash'), started(2, 'birch')] }), id => { asked.push(id); return null; });
    expect(asked).toEqual([W(1), W(2)]);
  });
});

describe('what Crew answers', () => {
  it('is taken over field by field', () => {
    const extra = reply({ secret: 'x', agents: [agent('ash', { secret: 'x' }), agent('birch', { waiting: false, effort: null })], runs: [started(1, 'ash', { secret: 'x' })] });
    const result = validateCrewStarters(extra, request);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(result).toEqual(reply({ agents: [agent('ash'), agent('birch', { waiting: false, effort: null })] }));
    expect(validateCrewStarters(reply({ runs: [] }), request).runs).toEqual([]);
  });

  it.each([
    ['answer', null], ['asOf', reply({ asOf: 'today' })], ['profile', reply({ profile: 'night' })], ['rotation', reply({ rotation: 0 })],
    ['agents', reply({ agents: [] })], ['agents', reply({ agents: [agent('ash'), agent('ash')], runs: [] })], ['agents', reply({ agents: [agent('ash', { waiting: false }), agent('birch', { waiting: false })] })],
    ['agents[0].name', reply({ agents: [agent('Ash!')], runs: [] })], ['agents[0].provider', reply({ agents: [agent('ash', { provider: '' })] })],
    ['agents[0].model', reply({ agents: [agent('ash', { model: 'two words' })] })], ['agents[0].efforts', reply({ agents: [agent('ash', { efforts: [''] })] })],
    ['agents[0].effort', reply({ agents: [agent('ash', { effort: 'huge' })] })], ['agents[0].startedWith', reply({ agents: [agent('ash', { startedWith: [1] })] })],
    ['agents[0].waiting', reply({ agents: [agent('ash', { waiting: 1 })] })], ['runs', reply({ runs: null })], ['runs', reply({ runs: [started(1, 'ash'), started(1, 'birch')] })],
    ['runs[0].workflowRunId', reply({ runs: [started(1, 'ash', { workflowRunId: 'one' })] })], ['runs[0].at', reply({ runs: [started(1, 'ash', { at: 'now' })] })],
    ['runs[0].rotation', reply({ runs: [started(1, 'ash', { rotation: 2 })] })], ['runs[0].agent', reply({ runs: [started(1, 'gone')] })],
    ['runs[0].agentMs', reply({ runs: [started(1, 'ash', { agentMs: null })] })], ['runs[0].agentMs', reply({ runs: [started(1, 'ash', { workflowRunId: null })] })],
  ])('is refused by the field that is wrong: %s', (field, value) => {
    expect(() => validateCrewStarters(value, request)).toThrow(`Invalid crew starters ${field}`);
  });
});

describe('the page the browser gets', () => {
  const row = (more = {}) => ({
    name: 'ash', provider: 'claude', model: 'opus', effort: 'medium', waiting: true, started: 6, sentBack: [4, 1], completed: 1, agentMs: 60_000,
    othersAverage: 1.5, advice: null, nextEffort: null, ...more,
  });
  const page = (data = [row()], more = {}) => ({
    asOf: at, profile: 'trial', rotation: 2, data, page: { currentPage: 0, size: 20, totalElements: data.length, totalPages: data.length ? 1 : 0, hasNextPage: false }, ...more,
  });

  it('is taken over field by field', () => {
    expect(validateStarterPage({ ...page([{ ...row(), secret: 'x' }]), secret: 'x' })).toEqual(page());
    expect(validateStarterPage(page([row({ advice: 'raise_effort', nextEffort: 'high' })])).data[0].nextEffort).toBe('high');
    expect(validateStarterPage(page([row({ othersAverage: null, sentBack: [], completed: 0, agentMs: 0 })])).data[0].sentBack).toEqual([]);
  });

  it.each([
    ['profile', page([row()], { profile: '' })], ['rotation', page([row()], { rotation: 0 })], ['name', page([row({ name: 7 })])], ['provider', page([row({ provider: null })])],
    ['model', page([row({ model: '' })])], ['effort', page([row({ effort: 3 })])], ['waiting', page([row({ waiting: 'yes' })])], ['started', page([row({ started: 1 })])],
    ['sentBack', page([row({ sentBack: [-1] })])], ['completed', page([row({ completed: 3 })])], ['agentMs', page([row({ agentMs: 1.5 })])],
    ['othersAverage', page([row({ othersAverage: -1 })])], ['advice', page([row({ advice: 'fire' })])], ['nextEffort', page([row({ nextEffort: 'high' })])],
    ['nextEffort', page([row({ advice: 'replace', nextEffort: 'high' })])], ['data ids', page([row(), row()])],
  ])('is refused by the field that is wrong: %s', (field, value) => {
    expect(() => validateStarterPage(value)).toThrow(field);
  });
});
