import { describe, expect, it } from 'vitest';
import { initialState, transition } from '../src/terminal/states.js';

const OLD = '1a2b3c4d-1';
const NEW = '1a2b3c4d-2';
// The texts CodeDeck types, with invented content.
const passPrompt = id => `/develop the ledger\n\nAs your final output, emit exactly one signal. Do not print a signal as an example.\nIteration identifier: ${id}\nCopy the iteration identifier verbatim; do not reconstruct or invent it. Construct the signal by joining these parts without spaces: opening [[CDW: ; the iteration identifier ; a colon ; the chosen uppercase status ; closing ]] .`;
const correction = id => `The note is missing. Then emit your final signal again using the iteration identifier ${id}. Construct it by joining these parts without spaces: opening [[CDW: ; ${id} ; a colon ; your chosen uppercase status (CONTINUE, COMPLETE, or NEEDS_INPUT) ; closing ]] .`;
const reminder = id => `CodeDeck: the signal identifier you emitted did not match the current iteration. Do not redo any work — emit your final signal again using the exact iteration identifier ${id}. Construct the signal by joining these parts without spaces.`;
const ownerAnswer = id => `Use the second schema.\n\nCodeDeck: from here on in this pass, use the iteration identifier ${id} in your signal and your questions marker, in place of the earlier one.`;
const questions = [{ question: 'Which schema?', recommended: 'The second' }];

function run(...events) {
  let state = initialState();
  let effects = [];
  for (const event of events) ({ state, effects } = transition(state, event));
  return { state, effects };
}
const submit = text => ({ type: 'submit', text });
const interrupt = { type: 'interrupt' };
const ready = [submit(passPrompt(OLD)), { type: 'reported', status: 'complete' }];
const working = [submit(passPrompt(OLD))];
const asking = [submit(passPrompt(OLD)), { type: 'asked', questions }];
const from = { ready, working, asking };
const signal = (status, identifier = OLD) => ({ type: 'signal', identifier, status, ...(status === 'needs_input' && { questions }) });

describe('the input table: every row in every state', () => {
  it.each([
    // [input, state before, state after, effects]
    ['/clear', 'ready', submit('/clear'), 'ready', [{ type: 'clear' }]],
    ['/clear', 'working', submit('/clear'), 'working', [{ type: 'refuse', reason: 'Work goes on: /clear is not taken while the crew is working.' }]],
    ['/clear', 'asking', submit('/clear'), 'asking', [{ type: 'clear' }]],
    ['a prompt with a new identifier', 'ready', submit(passPrompt(NEW)), 'working', [{ type: 'brief', brief: passPrompt(NEW), identifier: NEW, round: 'new' }]],
    ['a prompt with a new identifier', 'working', submit(passPrompt(NEW)), 'working', [{ type: 'brief', brief: passPrompt(NEW), identifier: NEW, round: 'continued' }]],
    ['a prompt with a new identifier', 'asking', submit(passPrompt(NEW)), 'working', [{ type: 'brief', brief: passPrompt(NEW), identifier: NEW, round: 'continued' }]],
    ['the current identifier', 'ready', submit(reminder(OLD)), 'ready', [signal('complete')]],
    ['the current identifier', 'working', submit(reminder(OLD)), 'working', []],
    ['the current identifier', 'asking', submit(reminder(OLD)), 'asking', []],
    ['other text with a new identifier', 'ready', submit(correction(NEW)), 'working', [{ type: 'correction', text: correction(NEW), identifier: NEW }]],
    ['other text with a new identifier', 'working', submit(correction(NEW)), 'working', [{ type: 'correction', text: correction(NEW), identifier: NEW }]],
    ['other text with a new identifier', 'asking', submit(ownerAnswer(NEW)), 'working', [{ type: 'answer', text: ownerAnswer(NEW), identifier: NEW }]],
    ['text without an identifier', 'ready', submit('hello'), 'ready', [{ type: 'refuse', reason: 'A prompt is needed: this text has no iteration identifier.' }]],
    ['text without an identifier', 'working', submit('hello'), 'working', [{ type: 'refuse', reason: 'Work goes on: only a prompt or a correction is taken while the crew is working.' }]],
    ['text without an identifier', 'asking', submit('the second'), 'working', [{ type: 'answer', text: 'the second', identifier: OLD }]],
    ['Ctrl-C', 'ready', interrupt, 'ready', [{ type: 'leave' }]],
    ['Ctrl-C', 'working', interrupt, 'ready', [{ type: 'pause' }]],
    ['Ctrl-C', 'asking', interrupt, 'ready', [{ type: 'pause' }]],
  ])('%s while %s', (_input, before, event, after, effects) => {
    const start = run(...from[before]).state;
    expect(start.mode).toBe(before);
    const result = transition(start, event);
    expect(result.state.mode).toBe(after);
    expect(result.effects).toEqual(effects);
  });
});

describe('the cases around the table', () => {
  it('takes the same prompt twice as one: ignored while working, the signal again once reported', () => {
    const twice = run(submit(passPrompt(OLD)), submit(passPrompt(OLD)));
    expect(twice.effects).toEqual([]);
    expect(twice.state.mode).toBe('working');
    const after = run(...ready, submit(passPrompt(OLD)));
    expect(after.effects).toEqual([signal('complete')]);
    expect(after.state.mode).toBe('ready');
  });

  it('reports a correction under the identifier the correction brought', () => {
    expect(run(...ready, submit(correction(NEW)), { type: 'reported', status: 'continue' }).effects).toEqual([signal('continue', NEW)]);
    expect(run(...working, submit(correction(NEW)), { type: 'reported', status: 'complete' }).effects).toEqual([signal('complete', NEW)]);
  });

  it('asks the owner with its questions, and reports the answer under the new identifier', () => {
    expect(run(...asking).effects).toEqual([signal('needs_input')]);
    expect(run(...asking, submit(ownerAnswer(NEW)), { type: 'reported', status: 'complete' }).effects).toEqual([signal('complete', NEW)]);
  });

  it('recognises a host answer in flight when the quota wake won the race', () => {
    const wake = { type: 'resumeQuota', identifier: OLD };
    expect(run(...asking, wake, submit(ownerAnswer(NEW))).effects)
      .toEqual([{ type: 'answer', text: ownerAnswer(NEW), identifier: NEW }]);
    expect(run(...asking, wake, submit(correction(NEW))).effects[0].type).toBe('correction');
  });

  it('keeps working through /clear: the round still reports', () => {
    const after = run(...working, submit('/clear'), { type: 'reported', status: 'complete' });
    expect(after.effects).toEqual([signal('complete')]);
  });

  it('continues a paused round with the next prompt, and prints nothing for the old identifier', () => {
    expect(run(...working, interrupt, submit(reminder(OLD))).effects).toEqual([]);
    expect(run(...working, interrupt, submit(passPrompt(NEW))).effects)
      .toEqual([{ type: 'brief', brief: passPrompt(NEW), identifier: NEW, round: 'continued' }]);
  });

  it('takes the last identifier of a text that names several', () => {
    const text = `${passPrompt(OLD)}\nfrom here on use the iteration identifier ${NEW} in your signal`;
    expect(run(submit(text)).state.identifier).toBe(NEW);
  });

  it('ignores an empty submission', () => {
    expect(run(submit('  \n ')).effects).toEqual([]);
  });

  it('refuses what it cannot be told: bad events, and reports while no work is on', () => {
    expect(() => transition(null, interrupt)).toThrow(/state/);
    expect(() => transition(initialState(), { type: 'other' })).toThrow(/event type/);
    expect(() => transition(initialState(), { type: 'submit' })).toThrow(/text/);
    expect(() => transition(initialState(), { type: 'reported', status: 'complete' })).toThrow(/not working/);
    expect(() => run(...working, { type: 'reported', status: 'done' })).toThrow(/status/);
    expect(() => run(...working, { type: 'asked', questions: [] })).toThrow(/questions/);
    expect(() => run(...working, { type: 'asked', questions: [{ question: '', recommended: 'x' }] })).toThrow(/question/);
    expect(() => run(...working, { type: 'asked', questions: [{ question: 'Q?' }] })).toThrow(/recommended/);
    expect(() => run(...working, { type: 'asked', questions: [{ question: 'Q?', recommended: 'x', options: ['a'.repeat(201)] }] })).toThrow(/option/);
  });
});
