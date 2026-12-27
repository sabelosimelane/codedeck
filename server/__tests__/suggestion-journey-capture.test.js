import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const MAIN = 'capture-main';
const T1 = ['Trace the violet task', 'The violet task is in the parser.'];
const T2 = ['Check the indigo fix', 'The indigo fix passes.'];
const answer = ([request]) => `Go on after: ${request}`;
const grants = tab => tab.frames.filter(({ type }) => type === 'suggestion_insert');
const shown = tab => tab.states().filter(({ state }) => state === 'visible').map(({ text }) => text);

let bench;
afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await bench?.close();
  } finally {
    bench = undefined;
  }
});

const captures = [
  { name: 'earlier', reads: 1, trace: ['capture', 'instructions read', 'capture'] },
  { name: 'last', reads: 2, trace: ['capture', 'instructions read', 'capture', 'instructions read', 'capture'] },
];
const cases = captures.flatMap(capture => ['claude', 'codex'].flatMap(provider =>
  ['removed', 'replaced', 'unchanged'].map(change => ({ ...capture, provider, change })),
));

// The project's rules change while the conversation stays as it was.
const APPEARING = { claude: 'CLAUDE.md', codex: 'AGENTS.override.md' };
const STOP = 'Stop. Do not continue the review.\n';
const ruleChanges = {
  'rules revised': file => fs.writeFile(file, STOP),
  'rules removed': file => fs.unlink(file),
  'rules added': (file, provider) => fs.writeFile(path.join(path.dirname(file), APPEARING[provider]), STOP),
  'rules replaced by a folder': async file => {
    await fs.unlink(file);
    await fs.mkdir(file);
  },
  'rules replaced by a broken link': async file => {
    await fs.unlink(file);
    await fs.symlink('missing.md', file);
  },
};
const last = captures.at(-1);
const ruleCases = ['claude', 'codex'].flatMap(provider => Object.keys(ruleChanges).map(change => ({ ...last, provider, change })));

describe.each(['delivery', 'insert'])('evidence during %s capture', stage => {
  it.each([...cases, ...ruleCases])('$provider evidence $change during the $name capture', async ({ reads, trace: expectedTrace, provider, change }) => {
    const trace = [];
    let armed = false;
    let captureCompleted = false;
    let evidenceReads = 0;
    let terminal;
    let instructions;
    bench = await createSuggestionBench({
      async onPaneCapture(sessionId) {
        if (!armed || sessionId !== MAIN) return;
        trace.push('capture');
        if (evidenceReads !== reads) return;
        armed = false;
        if (change === 'removed') await fs.unlink(terminal.file);
        if (change === 'replaced') terminal.record(...T2);
        await ruleChanges[change]?.(instructions, provider);
        captureCompleted = true;
      },
    });
    bench.configure();
    terminal = bench.terminal(MAIN, provider, 1);
    terminal.turn(...T1);

    instructions = path.join(await fs.realpath(bench.cwd), 'AGENTS.md');
    const readFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(async (file, ...args) => {
      const contents = await readFile(file, ...args);
      if (armed && file === instructions) {
        evidenceReads += 1;
        trace.push('instructions read');
      }
      return contents;
    });

    if (stage === 'delivery') bench.advise('hold');
    const tab = await bench.look(MAIN);
    const initial = await tab.shows(stage === 'delivery' ? 'pending' : 'visible');
    await bench.started(1);
    expect(bench.requests()).toEqual([T1[0]]);
    const shownBefore = stage === 'insert' ? [answer(T1)] : [];
    expect(shown(tab)).toEqual(shownBefore);
    expect(grants(tab)).toEqual([]);
    expect(bench.writes).toEqual([]);

    armed = true;
    if (stage === 'delivery') bench.release();
    else tab.insert(initial.id);
    await until(() => captureCompleted, () => `the selected capture, saw ${JSON.stringify(trace)}`);
    // While a released advisor exits, idle polling can add captures before the action starts.
    const actionStart = trace.indexOf('instructions read') - 1;
    expect(trace.slice(0, actionStart)).not.toContain('instructions read');
    expect(trace.slice(actionStart)).toEqual(expectedTrace);

    if (change === 'unchanged') {
      if (stage === 'delivery') tab.insert((await tab.shows('visible')).id);
      const grant = await until(() => grants(tab)[0], 'the insertion grant');
      expect(tab.paste(grant)).toBe(true);
      await vi.waitFor(() => expect(bench.writes).toEqual([[MAIN, answer(T1)]]));
      await bench.pass();

      expect(shown(tab)).toEqual([answer(T1)]);
      expect(grants(tab)).toHaveLength(1);
      expect(bench.writes).toEqual([[MAIN, answer(T1)]]);
      expect(bench.requests()).toEqual([T1[0]]);
      return;
    }

    if (change === 'replaced') {
      await until(() => shown(tab).includes(answer(T2)) || grants(tab).length > 0
        || shown(tab).slice(shownBefore.length).includes(answer(T1)), 'an outcome for the replacement');
    }
    await bench.pass();
    // A real tab pastes on receipt. If an invalid grant arrives, exercise that path too.
    const [unexpectedGrant] = grants(tab);
    if (unexpectedGrant && tab.paste(unexpectedGrant)) {
      await vi.waitFor(() => expect(bench.writes).toHaveLength(1));
    }
    expect({ shown: shown(tab), grants: grants(tab), writes: bench.writes }).toEqual({
      shown: change === 'replaced' ? [...shownBefore, answer(T2)] : shownBefore,
      grants: [],
      writes: [],
    });
    expect(tab.last()).not.toMatchObject({ state: 'visible', text: answer(T1) });
    expect(bench.requests()).toEqual(change === 'replaced' ? [T1[0], T2[0]] : [T1[0]]);
  });
});
