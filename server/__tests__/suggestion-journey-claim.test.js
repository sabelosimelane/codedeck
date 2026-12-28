import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClaimStore } from '../prompt-suggestions/claim-store.js';
import { RULES, createSuggestionBench, onTranscriptRead, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const MAIN = 'claim-main';
const TURN = ['Review the schema', 'The schema is reviewed.'];
const STOP = 'Stop the review.\n';
const ADVICE = `Go on after: ${TURN[0]}`;
const SETTLED = ['visible', 'declined', 'finished', 'withheld', 'failed'];

// What the project's rules become while the pane is captured, and what a reader then gets.
const changes = {
  denied: { apply: file => fs.chmod(file, 0), found: 'EACCES' },
  revised: { apply: file => fs.writeFile(file, STOP), found: STOP },
  unchanged: { apply: async () => {}, found: RULES },
};
const advisors = {
  automatic: bench => bench.configure(),
  explicit: bench => bench.configure({ agentId: bench.installAdvisor('Explicit advisor').id }),
};
const cases = Object.keys(changes).flatMap(change => Object.keys(advisors).map(advisor => ({ name: `${advisor} ${change}`, advisor, change })));

let bench;
let instructions;
afterEach(async () => {
  vi.restoreAllMocks();
  try {
    if (instructions) await fs.chmod(instructions, 0o600);
  } finally {
    instructions = undefined;
    await bench?.close();
    bench = undefined;
  }
});

const contextsSent = () => bench.starts().map(({ input }) =>
  JSON.parse(input.slice(input.indexOf('{'))).context);

describe('instructions during the capture before the first claim', () => {
  it.each(cases)('$name', async ({ advisor, change }) => {
    const { apply, found } = changes[change];
    let evidenceRead = false;
    let changed = null;
    let terminal;
    const claimed = () => createClaimStore(bench.db)
      .read({ hostId: 'local', sessionId: MAIN, paneId: terminal.terminal.paneId }) !== null;

    bench = await createSuggestionBench({
      async onPaneCapture(sessionId) {
        if (sessionId !== MAIN || !evidenceRead || changed) return;
        const before = { claimed: claimed(), starts: bench.starts().length };
        await apply(instructions);
        changed = { ...before, found: await fs.readFile(instructions, 'utf8').catch(error => error.code) };
      },
    });
    advisors[advisor](bench);
    terminal = bench.terminal(MAIN, 'claude', 1);
    terminal.turn(...TURN);

    instructions = path.join(await fs.realpath(bench.cwd), 'AGENTS.md');
    onTranscriptRead(terminal.file, () => { evidenceRead = true; });

    const tab = await bench.look(MAIN);
    await until(() => changed, 'the capture after the first evidence read');
    expect(changed).toEqual({ claimed: false, starts: 0, found });
    await until(() => SETTLED.includes(tab.last()?.state), () => `an outcome, got ${JSON.stringify(tab.states())}`);
    await bench.pass(2);

    // Nothing asks a second time, however long the terminal is looked at.
    await bench.pass();

    expect(contextsSent()).toEqual([{
      objective: TURN[0], currentRequest: TURN[0], latestReply: TURN[1], exchanges: [],
    }]);
    expect(tab.last()).toMatchObject({ state: 'visible', text: ADVICE });
    expect(tab.names().filter(name => name === 'pending')).toHaveLength(1);
    expect(claimed()).toBe(true);
    expect(bench.writes).toEqual([]);
  });
});
