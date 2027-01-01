// A reply that asked the advisor once, then work that something other than the owner started: a finished
// background task wakes Claude Code, and its new final message is a completion of its own.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSuggestionBench } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const MAIN = 'woken-main';
const REQUEST = 'Run the long check';
const WAITING = 'The check runs in the background.';
const REPORT = 'The check passed. Shall I look at the slow query next?';

let bench;
afterEach(async () => {
  await bench?.close();
  bench = undefined;
});

/** Appends what Claude Code writes when a background task wakes it, and the working screen. */
function wake(terminal) {
  const last = JSON.parse(fs.readFileSync(terminal.file, 'utf8').trimEnd().split('\n').at(-1));
  const common = { sessionId: last.sessionId, cwd: last.cwd, entrypoint: 'cli', isSidechain: false, timestamp: '2026-01-02T03:09:05Z' };
  const append = row => fs.appendFileSync(terminal.file, `${JSON.stringify({ ...common, ...row })}\n`);
  append({
    type: 'user', uuid: 'woken-1', parentUuid: last.uuid, origin: { kind: 'task-notification' }, promptSource: 'system',
    message: { role: 'user', content: '<task-notification>Finished</task-notification>' },
  });
  terminal.terminal.working = true;
  terminal.report('running');
  return {
    finish(reply) {
      append({
        type: 'assistant', uuid: 'woken-2', parentUuid: 'woken-1',
        message: { role: 'assistant', id: 'final-woken', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] },
      });
      bench.terminals.answer(MAIN, reply);
      terminal.report('idle');
    },
  };
}

const replies = () => bench.starts().map(({ input }) => JSON.parse(input.slice(input.indexOf('{'))).context.latestReply);

describe('the report of a finished background task', () => {
  it.each([
    ['in the same backend', async tab => tab],
    ['after a restart of the backend', async () => {
      await bench.restart();
      return null;
    }],
  ])('is asked about once, although the reply before it was, %s', async (_name, between) => {
    bench = await createSuggestionBench();
    bench.configure();
    const terminal = bench.terminal(MAIN, 'claude', 1);
    terminal.turn(REQUEST, WAITING);
    let tab = await bench.look(MAIN);
    await tab.shows('visible');
    expect(replies()).toEqual([WAITING]);

    const work = wake(terminal);
    await bench.pass(3);
    const same = await between(tab);
    work.finish(REPORT);
    tab = same ?? await bench.look(MAIN);

    await bench.started(2);
    await tab.shows('visible');
    expect(replies()).toEqual([WAITING, REPORT]);

    // The report is used up as any other reply.
    await bench.pass();
    await bench.restart();
    await bench.look(MAIN);
    await bench.pass();
    expect(replies()).toEqual([WAITING, REPORT]);
  });
});
