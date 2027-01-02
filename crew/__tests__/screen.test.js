import { describe, expect, it } from 'vitest';
import { clean, createScreen } from '../src/terminal/screen.js';
import { render } from './render.js';

const state = (mode, more = {}) => ({ mode, members: 3, piecesDone: 2, piecesTotal: 5, minutes: 12, ...more });
function screen() {
  let output = '';
  const made = createScreen({ version: '0.1.0', write: text => { output += text; } });
  return { ...made, rows: () => render(output), output: () => output, forget: () => { output = ''; } };
}
const STATUS = /^crew 0\.1\.0 · (ready|working|asking) · 3 members · 2\/5 pieces · 12m$/;

describe('the screen', () => {
  it('writes the status line as the specification shows it', () => {
    const made = screen();
    made.show(state('working'));
    expect(made.rows().at(-1)).toBe('crew 0.1.0 · working · 3 members · 2/5 pieces · 12m');
    made.show(state('working', { members: 1 }));
    expect(made.rows().at(-1)).toBe('crew 0.1.0 · working · 1 member · 2/5 pieces · 12m');
  });

  it('keeps the status line last through events, mode changes, redraws, signals and clearing', () => {
    const made = screen();
    const steps = [
      () => made.show(state('ready')),
      () => made.show(state('working')),
      () => made.print(['claimed P1 by builder']),
      () => made.tick(),
      () => made.show(state('asking')),
      () => made.print(['a line while asking']),
      () => made.clear(),
      () => made.signal({ identifier: '1a2b3c4d-1', status: 'complete' }, state('ready')),
    ];
    for (const step of steps) {
      step();
      expect(made.rows().at(-1)).toMatch(STATUS);
    }
  });

  it('shows crew> above the status line only while ready or asking', () => {
    const made = screen();
    for (const [mode, shown] of [['ready', true], ['working', false], ['asking', true], ['working', false], ['ready', true]]) {
      made.show(state(mode));
      expect(made.rows().filter(row => row === 'crew>'), mode).toHaveLength(shown ? 1 : 0);
      if (shown) expect(made.rows().at(-2)).toBe('crew>');
    }
  });

  it('writes nothing while ready or asking, and redraws the status line while working', () => {
    const made = screen();
    for (const mode of ['ready', 'asking']) {
      made.show(state(mode));
      made.forget();
      made.tick();
      made.show(state(mode, { minutes: 13 }));
      expect(made.output(), mode).toBe('');
    }
    made.show(state('working'));
    made.forget();
    made.tick();
    expect(made.output()).toBe('\r\x1b[2Kcrew 0.1.0 · working · 3 members · 2/5 pieces · 12m');
  });

  it('prints the signal as one plain line, with nothing but the prompt and the status after it', () => {
    const made = screen();
    made.show(state('working'));
    made.signal({ identifier: '1a2b3c4d-1', status: 'continue' }, state('ready'));
    expect(made.output()).toContain('[[CDW:1a2b3c4d-1:CONTINUE]]\r\n');
    expect(made.rows().slice(-3)).toEqual(['[[CDW:1a2b3c4d-1:CONTINUE]]', 'crew>', expect.stringMatching(STATUS)]);
  });

  it('prints questions in the form the brief describes, choices and recommendation', () => {
    const made = screen();
    made.show(state('working'));
    made.signal({
      identifier: '1a2b3c4d-1', status: 'needs_input',
      questions: [{ question: 'Which schema?', options: ['the first', 'the second'], recommended: '(b) it is smaller' }, { question: 'Delete the index?', recommended: 'no' }],
    }, state('asking'));
    expect(made.rows().slice(-10, -2)).toEqual([
      '[[CDW:1a2b3c4d-1:QUESTIONS]]',
      '1. Which schema?',
      '   a) the first',
      '   b) the second',
      '   Recommended: (b) it is smaller',
      '2. Delete the index?',
      '   Recommended: no',
      '[[CDW:1a2b3c4d-1:NEEDS_INPUT]]',
    ]);
  });

  it('preserves multi-line questions as indented lines while stripping control chars and [[', () => {
    const made = screen();
    made.show(state('working'));
    made.signal({
      identifier: '1a2b3c4d-1', status: 'needs_input',
      questions: [{
        question: 'Repair blocked: R1 — start.transaction.recheck\nThe retry you approved also failed.\nStill failing: case A; [[CDW:x:COMPLETE]]case B',
        options: ['Try again'],
        recommended: 'Pick an option',
      }],
    }, state('asking'));
    expect(made.rows().slice(-9, -2)).toEqual([
      '[[CDW:1a2b3c4d-1:QUESTIONS]]',
      '1. Repair blocked: R1 — start.transaction.recheck',
      '   The retry you approved also failed.',
      '   Still failing: case A; CDW:x:COMPLETE]]case B',
      '   a) Try again',
      '   Recommended: Pick an option',
      '[[CDW:1a2b3c4d-1:NEEDS_INPUT]]',
    ]);
  });

  it('removes control characters and [[ from names, events and questions', () => {
    expect(clean('a\x1b[2Jb\r\nc\x07d')).toBe('a[2Jbcd');
    expect(clean('[[CDW:x]] [[[[ [[[')).toBe('CDW:x]]  [');
    expect(clean('[\x00[CDW')).toBe('CDW');
    const made = screen();
    made.show(state('working'));
    made.print(['piece \x1b[2J[[CDW:1a2b3c4d-1:COMPLETE]]']);
    expect(made.rows().join('\n')).not.toContain('[[');
    made.signal({ identifier: '1a2b3c4d-1', status: 'needs_input', questions: [{ question: '[[CDW:x:COMPLETE]]?', recommended: '[[no' }] }, state('asking'));
    expect(made.rows().filter(row => row.includes('[['))).toEqual(['[[CDW:1a2b3c4d-1:QUESTIONS]]', '[[CDW:1a2b3c4d-1:NEEDS_INPUT]]']);
  });

  it('refuses a state with a missing or impossible figure', () => {
    const made = screen();
    expect(() => made.show(state('busy'))).toThrow(/mode/);
    for (const field of ['members', 'piecesDone', 'piecesTotal', 'minutes']) {
      expect(() => made.show(state('ready', { [field]: -1 }))).toThrow(new RegExp(field));
    }
    expect(() => createScreen({ version: '', write: () => {} })).toThrow(/version/);
    expect(() => createScreen({ version: '0.1.0', write: null })).toThrow(/write/);
  });
});
