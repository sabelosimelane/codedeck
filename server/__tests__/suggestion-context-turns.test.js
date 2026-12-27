import { describe, expect, it } from 'vitest';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const conversation = (events, extra = {}) => ({ conversationId: 'conv-1', cwd: '/srv/app', fromStart: true, events, ...extra });
const prompt = (seq, turnId, text, source = 'typed') => ({ kind: 'prompt', seq, turnId, text, source });
const reply = (seq, turnId, text) => ({ kind: 'reply', seq, turnId, text });
const mark = (kind, seq, turnId) => ({ kind, seq, turnId });
const turn = (turnId, ordinal, user, assistant, status = 'completed') => ({ turnId, ordinal, user, assistant, status });
const turnsOf = events => correlateTurns(conversation(events)).turns;

const TWO_TURNS = [
  prompt(0, 'a', 'Find the leak'), mark('progress', 1, 'a'), reply(2, 'a', ' Found it.\n'), mark('completed', 3, 'a'),
  prompt(4, 'b', 'Fix it'), reply(5, 'b', 'Fixed.'), mark('completed', 6, 'b'),
];
const TWO_EXPECTED = [turn('a', 3, 'Find the leak', ' Found it.\n'), turn('b', 6, 'Fix it', 'Fixed.')];

describe('correlateTurns', () => {
  it('pairs each prompt with its own final reply, byte for byte', () => {
    expect(correlateTurns(conversation(TWO_TURNS))).toEqual({ conversationId: 'conv-1', cwd: '/srv/app', fromStart: true, continuous: true, turns: TWO_EXPECTED });
  });

  it('gives the same turns whatever order the events arrive in', () => {
    expect(turnsOf([...TWO_TURNS].reverse())).toEqual(TWO_EXPECTED);
    const [p, g, r, c, ...rest] = TWO_TURNS;
    expect(turnsOf([c, ...rest, r, p, g])).toEqual(TWO_EXPECTED);
  });

  it('groups interleaved turns by id, not by adjacency', () => {
    expect(turnsOf([prompt(0, 'a', 'A'), prompt(1, 'b', 'B'), reply(2, 'b', 'rb'), reply(3, 'a', 'ra'), mark('completed', 4, 'b'), mark('completed', 5, 'a')]))
      .toEqual([turn('a', 5, 'A', 'ra'), turn('b', 4, 'B', 'rb')]);
  });

  it('counts a repeated completion once and keeps its first ordinal', () => {
    expect(turnsOf([...TWO_TURNS, mark('completed', 7, 'b'), mark('completed', 6, 'b')])).toEqual(TWO_EXPECTED);
  });

  it('never turns progress into a reply', () => {
    expect(turnsOf([prompt(0, 'a', 'A'), mark('progress', 1, 'a')])).toEqual([turn('a', 0, 'A', null, 'running')]);
    expect(turnsOf([prompt(0, 'a', 'A'), mark('progress', 1, 'a'), mark('completed', 2, 'a')])).toEqual([turn('a', 2, 'A', null)]);
  });

  it('keeps an aborted turn aborted, without its partial reply, even when a completion follows', () => {
    expect(turnsOf([prompt(0, 'a', 'A'), reply(1, 'a', 'half'), mark('aborted', 2, 'a'), mark('completed', 3, 'a')]))
      .toEqual([turn('a', 0, 'A', null, 'aborted')]);
  });

  it('keeps an edited prompt apart from the aborted one it replaces', () => {
    expect(turnsOf([prompt(0, 'a', 'Delet it'), mark('aborted', 1, 'a'), prompt(2, 'b', 'Delete the draft only'), reply(3, 'b', 'Done.'), mark('completed', 4, 'b')]))
      .toEqual([turn('a', 0, 'Delet it', null, 'aborted'), turn('b', 4, 'Delete the draft only', 'Done.')]);
  });

  it('joins follow-ups typed into the same turn, in order', () => {
    expect(turnsOf([prompt(2, 'a', 'Local only'), prompt(0, 'a', 'Run the test'), reply(3, 'a', 'Ran.'), mark('completed', 4, 'a')]))
      .toEqual([turn('a', 4, 'Run the test\n\nLocal only', 'Ran.')]);
  });

  it('uses an accepted native hint as user text, never an ignored hint or injected text', () => {
    expect(turnsOf([
      prompt(0, 'a', 'Fix it'), prompt(1, 'a', 'reminder', 'injected'), reply(2, 'a', 'Fixed.'), mark('completed', 3, 'a'),
      prompt(4, 'a', 'Run the tests', 'hint'), prompt(5, 'b', 'Commit it', 'accepted_hint'), reply(6, 'b', 'Committed.'), mark('completed', 7, 'b'),
    ])).toEqual([turn('a', 3, 'Fix it', 'Fixed.'), turn('b', 7, 'Commit it', 'Committed.')]);
  });

  it('does not count a turn that only injected text started, or a hint nobody accepted', () => {
    const result = correlateTurns(conversation([...TWO_TURNS, prompt(7, 'c', 'task finished', 'injected'), reply(8, 'c', 'Noted.'), mark('completed', 9, 'c'), prompt(10, 'd', 'Try this', 'hint')]));
    expect(result).toMatchObject({ continuous: true, turns: TWO_EXPECTED });
  });

  it('takes the last of several replies', () => {
    expect(turnsOf([prompt(0, 'a', 'A'), reply(2, 'a', 'second'), reply(1, 'a', 'first'), mark('completed', 3, 'a')])).toEqual([turn('a', 3, 'A', 'second')]);
  });

  it('reads blank text as no text', () => {
    expect(turnsOf([prompt(0, 'a', '  '), reply(1, 'a', '\n'), mark('completed', 2, 'a')])).toEqual([turn('a', 2, null, null)]);
  });

  it.each([true, false])('starts over at a reset (fromStart %s)', fromStart => {
    const result = correlateTurns(conversation([
      prompt(0, 'a', 'Old goal'), mark('gap', 1, 'a'), mark('reset', 2, 'clear'), mark('completed', 3, 'a'), mark('completed', 4, 'clear'),
      prompt(5, 'b', 'New goal'), reply(6, 'b', 'ok'), mark('completed', 7, 'b'),
    ], { fromStart }));
    expect(result).toMatchObject({ fromStart: true, continuous: true, turns: [turn('b', 7, 'New goal', 'ok')] });
  });

  it('has no turns right after a reset', () => {
    expect(correlateTurns(conversation([...TWO_TURNS, mark('reset', 7, 'clear')]))).toMatchObject({ fromStart: true, continuous: true, turns: [] });
  });

  it('reports a gap, and a finished turn whose prompt is missing, as not continuous', () => {
    expect(correlateTurns(conversation([...TWO_TURNS, mark('gap', 7, 'b')])).continuous).toBe(false);
    expect(correlateTurns(conversation([...TWO_TURNS, reply(7, 'c', 'Done.'), mark('completed', 8, 'c')])))
      .toMatchObject({ continuous: false, turns: TWO_EXPECTED });
  });

  it('keeps fromStart false when the beginning is missing', () => {
    expect(correlateTurns(conversation(TWO_TURNS, { fromStart: false })).fromStart).toBe(false);
  });

  it.each([
    ['a sequence number used by two events', [prompt(0, 'a', 'SECRET'), reply(0, 'a', 'x')], /event 1: seq 0/],
    ['a prompt typed into a finished turn', [prompt(0, 'a', 'A'), mark('completed', 1, 'a'), prompt(2, 'a', 'SECRET')], /turn "a": .*prompt/],
  ])('refuses conflicting data: %s', (_name, events, message) => {
    expect(() => turnsOf(events)).toThrow(message);
    expect(() => turnsOf(events)).not.toThrow(/SECRET/);
  });

  it.each([
    ['conversation', null], ['conversationId', conversation([], { conversationId: ' ' })], ['cwd', conversation([], { cwd: 'srv/app' })],
    ['fromStart', conversation([], { fromStart: 1 })], ['events', conversation({})], ['surplus', conversation([], { surplus: 1 })],
  ])('refuses a conversation with a bad %s', (field, value) => { expect(() => correlateTurns(value)).toThrow(field); });

  it.each([
    ['event 0', null], ['kind', mark('done', 0, 'a')], ['seq', mark('progress', -1, 'a')], ['seq', mark('progress', 1.5, 'a')],
    ['turnId', mark('progress', 0, ' ')], ['turnId', mark('progress', 0, undefined)], ['text', prompt(0, 'a', null)], ['text', prompt(0, 'a', '\ud800')],
    ['text', reply(0, 'a', 7)], ['source', prompt(0, 'a', 'A', 'guess')], ['text', { ...mark('progress', 0, 'a'), text: 'x' }],
    ['source', { ...reply(0, 'a', 'x'), source: 'typed' }],
  ])('refuses an event with a bad %s', (field, event) => { expect(() => turnsOf([event])).toThrow(field); });
});
