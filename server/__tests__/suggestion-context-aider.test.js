import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAiderReader } from '../prompt-suggestions/readers/aider.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const T1 = '2026-01-01 10:00:00';
const T2 = '2026-01-02 10:00:00';
const objective = ['  Find the leak', '', '> quoted by me', '#### and a heading', 'é'.repeat(230)].join('\n');
const answer = ['The leak is here:', '', '> a quote', '', '#### Step 1', 'aider> not a prompt', '', '/clear', '🐈'.repeat(230)].join('\n');

// What aider/io.py writes: `append_chat_history` through `user_input`, `ai_output` and `tool_output`.
const start = time => `\n# aider chat started at ${time}\n\n`;
const input = text => `\n#### ${text.split('\n').join('  \n#### ')}`.trimEnd() + '  \n';
const reply = text => `\n${text.trim()}\n\n`;
const tool = (...lines) => lines.map(line => `> ${line}`.trimEnd() + '  \n').join('');
const TOKENS = 'Tokens: 2.4k sent, 1.1k cache hit, 180 received. Cost: $0.01 message, $0.0042 session.';
const report = tool(TOKENS);
const interrupt = tool('', '', '^C again to exit');
const banner = tool('Aider v0.86.1', 'Main model: example/model with diff edit format', 'Git repo: .git with 12 files');
const confirm = '(Y)es/(N)o [Yes]:';

let home, cwd, file;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'aider-context-'));
  cwd = path.join(home, 'app');
  fs.mkdirSync(cwd);
  file = path.join(cwd, '.aider.chat.history.md');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const read = (given = {}) => createAiderReader({ home, fs }).conversation({ conversationId: `${file}#${T1}`, cwd, ...given });
function correlated(...parts) {
  fs.writeFileSync(file, start(T1) + banner + parts.join(''));
  return correlateTurns(read());
}
function turnsOf(...parts) {
  const { turns, continuous } = correlated(...parts);
  expect(continuous).toBe(true);
  return turns.map(({ user, assistant, status }) => [user, assistant, status]);
}
const HELLO = [input('Hi') + reply('Hello') + report, ['Hi', 'Hello', 'completed']];

describe('Aider conversation replay', () => {
  it('pairs exact multi-line prompts with replies, with only the lines of this conversation', () => {
    fs.writeFileSync(file, start('2025-12-31 10:00:00') + banner + input('Older') + reply('Old') + report
      + start(T1) + banner + input(objective) + reply(answer) + report + tool('Applied edit to src/pool.js', 'Commit 1a2b3c4 fix: close the pool')
      + input('Now test it') + reply('Tested.') + report
      + start(T2) + banner + input('Newer') + reply('New') + report);
    const conversation = read();
    expect(conversation).toMatchObject({ conversationId: `${file}#${T1}`, cwd, fromStart: true });
    const { turns, continuous } = correlateTurns(conversation);
    expect(continuous).toBe(true);
    expect(turns.map(({ user, assistant, status }) => [user, assistant, status])).toEqual([
      [objective, answer, 'completed'], ['Now test it', 'Tested.', 'completed'],
    ]);
    expect(new Set(turns.map(turn => turn.turnId)).size).toBe(2);
    expect(JSON.stringify(conversation)).not.toMatch(/Applied edit|Main model|Tokens:/);
  });

  it('leaves a turn without its token report running, and keeps the finished ones unchanged', () => {
    const [before] = correlated(HELLO[0]).turns;
    for (const unfinished of [input('Next'), input('Next') + reply('Partly'), input('Next') + reply('Partly') + report.trimEnd()]) {
      const { turns, continuous } = correlated(HELLO[0], unfinished);
      expect(continuous).toBe(true);
      expect(turns).toEqual([before, expect.objectContaining({ user: 'Next', assistant: null, status: 'running' })]);
    }
  });

  it('reads the two-line token report of a model with a cache', () => {
    const twoLines = '> Tokens: 12k sent, 3.0k cache write, 2.0k cache hit, 180 received.\nCost: $0.01 message, $0.02 session.  \n';
    expect(turnsOf(input('Hi') + reply('Hello') + twoLines, HELLO[0])).toEqual([HELLO[1], HELLO[1]]);
  });

  it('takes the reply to Aider\'s own follow-up for the final one, and waits for it', () => {
    const first = input('Fix it') + reply('First try') + report + tool('The LLM did not conform to the edit format.');
    expect(turnsOf(first + reply('Second try'))).toEqual([['Fix it', null, 'running']]);
    expect(turnsOf(first + reply('Second try') + report)).toEqual([['Fix it', 'Second try', 'completed']]);
  });

  it('drops what a failed request had written before it was sent again', () => {
    expect(turnsOf(input('Hi') + reply('Hel') + tool('The API provider is overloaded.', 'Retrying in 0.2 seconds...') + reply('Hello') + report)).toEqual([HELLO[1]]);
  });

  it('takes an interrupted, failed or cut-off turn for an aborted one', () => {
    expect(turnsOf(
      input('One') + interrupt, input('Two') + interrupt + reply('Partly'), input('Three') + tool('The API key is not valid.'),
      input('Four') + reply('Partly') + tool('The API provider is down.'), input('Five') + reply('Cut') + report + tool('Model example/model has hit a token limit!'),
      HELLO[0],
    )).toEqual([...['One', 'Two', 'Three', 'Four', 'Five'].map(user => [user, null, 'aborted']), HELLO[1]]);
  });

  it('keeps a finished turn when Ctrl-C only emptied the next draft', () => {
    expect(turnsOf(HELLO[0] + interrupt + HELLO[0])).toEqual([HELLO[1], HELLO[1]]);
    expect(turnsOf(HELLO[0] + tool('Attempt to fix lint errors? y') + interrupt + reply('Partly') + HELLO[0])).toEqual([['Hi', null, 'aborted'], HELLO[1]]);
  });

  it('never takes a command, an empty line or a question of Aider for a prompt', () => {
    expect(turnsOf(
      input('/add src/pool.js') + tool('Added src/pool.js to the chat'), input('<blank>'), input('!ls'),
      input('/ask why?') + input('why?') + tool('notes.md') + input(`Add file to the chat? (Y)es/(N)o/(A)ll/(S)kip all [Yes]: a`) + tool(`Add file to the chat? a`) + reply('Because.') + report,
      input('/run npm test') + tool(`Add 1.2k tokens of command output to the chat? ${confirm} y`) + reply('One test fails.') + report,
      HELLO[0],
    )).toEqual([['why?', 'Because.', 'completed'], HELLO[1]]);
  });

  it('reads a message of several lines, which has one `>` and may have blank lines, as output', () => {
    const files = '> Files in chat:\n\nsrc/pool.js\n\n> not a quote\nsrc/app.js  \n';
    expect(turnsOf(HELLO[0] + files, input('/ls') + files, input('Next') + files + reply('Ok') + report, input('/tokens') + files + tool('done') + HELLO[0]))
      .toEqual([HELLO[1], ['Next', 'Ok', 'completed'], HELLO[1]]);
    expect(turnsOf(HELLO[0], input('/ls') + files.trimEnd())).toEqual([HELLO[1]]);
  });

  it('does not keep the reply of a follow-up that got no answer', () => {
    const followed = input('Fix it') + reply('First try') + report + tool('The LLM did not conform to the edit format.', TOKENS);
    expect(turnsOf(followed)).toEqual([['Fix it', null, 'completed']]);
    expect(turnsOf(followed + tool('', 'Model example/model has hit a token limit!') + HELLO[0])).toEqual([['Fix it', null, 'aborted'], HELLO[1]]);
  });

  it('takes a plan that Aider hands to its editor model for part of the same turn', () => {
    const plan = 'Change this:\n\n- the pool';
    expect(turnsOf(input('Fix it') + reply(plan) + report + tool(`Edit the files? ${confirm} y`) + input(plan) + reply('Edited.') + report)).toEqual([['Fix it', 'Edited.', 'completed']]);
  });

  it('starts over after /clear and /reset', () => {
    for (const reset of [input('/clear') + tool('All chat history cleared.'), input('/reset'), input('/cl') + tool('All chat history cleared.')]) {
      expect(turnsOf(input('Before') + reply('Old') + report, reset, HELLO[0])).toEqual([HELLO[1]]);
      expect(turnsOf(input('Before') + reply('Old') + report, reset)).toEqual([]);
    }
  });

  it('leaves out reasoning', () => {
    const tag = `thinking-content-${'0a'.repeat(16)}`;
    expect(turnsOf(input('Hi') + reply(`<${tag}>\n\nprivate\n\n</${tag}>\n\nHello`) + report)).toEqual([HELLO[1]]);
    expect(turnsOf(input('Hi') + reply('<think>\nprivate\n</think>\nHello') + report)).toEqual([HELLO[1]]);
    expect(turnsOf(input('Hi') + reply(`<${tag}>\n\nprivate`) + report)).toEqual([['Hi', null, 'completed']]);
  });

  it('gives no reply for an empty response', () => {
    expect(turnsOf(input('Hi') + tool('Empty response received from LLM. Check your provider account?', TOKENS))).toEqual([['Hi', null, 'completed']]);
  });

  it('does not take the answer to a comment in a watched file for more of the last turn', () => {
    expect(turnsOf(HELLO[0] + tool('Processing your request...') + reply('Done as the comment says.') + report)).toEqual([HELLO[1]]);
  });

  it.each([
    ['a quote that looks like tool output inside a reply', input('Hi') + reply('One\n\n> quoted  \n\nTwo') + report],
    ['a quoted token report inside a reply', input('Hi') + reply(`One\n\n> ${TOKENS}  \n\nTwo`) + report],
    ['a quote and a token report after a reply', input('Hi') + reply('One') + tool('quoted', TOKENS)],
    ['a heading that looks like a prompt inside a reply', input('Hi') + reply('One\n\n\n#### Heading  \nTwo') + report],
    ['a prompt with nothing about the one before it', input('Hi') + input('Again') + reply('Hello') + report],
    ['a reply that opens with what looks like a prompt', input('Hi') + tool('Added a.js') + reply('#### Heading  \nTwo') + report],
    ['a reply before any prompt', reply('Hello') + report],
  ])('marks %s as a gap', (_name, history) => {
    expect(correlated(history).continuous).toBe(false);
  });

  it('marks a start line that occurs twice as a gap', () => {
    expect(correlated(HELLO[0] + input('Show the log') + reply(`It says:\n${start(T1)}`) + HELLO[0]).continuous).toBe(false);
  });

  it('does not claim the beginning when Aider restored an earlier chat', () => {
    fs.writeFileSync(file, start(T1) + banner + tool('Restored previous conversation history.') + HELLO[0]);
    expect(read().fromStart).toBe(false);
  });

  it('gives nothing for another folder, another start time or no file', () => {
    expect(read()).toBeNull();
    fs.writeFileSync(file, start(T1) + HELLO[0]);
    expect(read({ conversationId: `${file}#${T2}` })).toBeNull();
    expect(read({ cwd: path.join(home, 'other') })).toBeNull();
    expect(read({ cwd: home })).toBeNull();
  });

  it('reads a history file with its own name inside the folder', () => {
    const named = path.join(cwd, 'notes/chat.md');
    fs.mkdirSync(path.dirname(named));
    fs.writeFileSync(named, start(T1) + HELLO[0]);
    expect(correlateTurns(read({ conversationId: `${named}#${T1}` })).turns).toHaveLength(1);
  });

  it.each([
    ['conversationId', null], ['conversationId', `relative.md#${T1}`], ['conversationId', '/srv/app/chat.md#yesterday'], ['conversationId', `/srv/app/../x.md#${T1}`],
    ['conversationId', '/srv/app/chat.md'], ['cwd', 'relative'], ['cwd', null], ['cwd', '/a\0b'],
  ])('refuses a bad %s', (field, value) => {
    expect(() => read({ [field]: value })).toThrow(`invalid ${field}`);
  });

  it('refuses text that is not UTF-8 in this conversation, without quoting it', () => {
    fs.writeFileSync(file, Buffer.concat([Buffer.from(`${start(T1)}\n#### SECRET `), Buffer.from([0xff]), Buffer.from('  \n')]));
    expect(() => read()).toThrow(new Error(`${file}:5: invalid text`));
  });
});
