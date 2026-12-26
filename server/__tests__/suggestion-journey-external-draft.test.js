// A draft typed in another client of the same terminal: the pane shows it, but this browser never
// sends an input event for it. The backend must notice it through its last evidence read.
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const MAIN = 'external-draft-main';
const TURN = ['Trace the violet task', 'The violet task is in the parser.'];
const ADVICE = `Go on after: ${TURN[0]}`;
const DRAFT = 'typed in another client';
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

/** Brings the terminal to the action, with a draft appearing during evidence read `draftAt` of it. */
async function act(stage, draftAt) {
  bench = await createSuggestionBench();
  bench.configure();
  const { terminal, turn } = bench.terminal(MAIN, 'claude', 1);
  turn(...TURN);

  // Each evidence read of a ready conversation ends with the project's instructions.
  const instructions = path.join(await fs.realpath(bench.cwd), 'AGENTS.md');
  const readFile = fs.readFile;
  const evidence = { armed: false, reads: 0, draftedAt: null };
  vi.spyOn(fs, 'readFile').mockImplementation(async (file, ...args) => {
    const contents = await readFile(file, ...args);
    if (evidence.armed && file === instructions) {
      evidence.reads += 1;
      if (evidence.reads === draftAt) {
        terminal.draft = DRAFT;
        evidence.draftedAt = evidence.reads;
      }
    }
    return contents;
  });

  if (stage === 'delivery') bench.advise('hold');
  const tab = await bench.look(MAIN);
  const initial = await tab.shows(stage === 'delivery' ? 'pending' : 'visible');
  await bench.started(1);
  const shownBefore = stage === 'insert' ? [ADVICE] : [];
  expect(shown(tab)).toEqual(shownBefore);
  expect(grants(tab)).toEqual([]);
  expect(bench.writes).toEqual([]);

  const statesBefore = tab.states().length;
  evidence.armed = true;
  if (stage === 'delivery') bench.release();
  else tab.insert(initial.id);
  await until(() => evidence.reads >= (draftAt ?? 1), () => `evidence read ${draftAt ?? 1}, saw ${evidence.reads}`);
  await until(() => tab.states().length > statesBefore || grants(tab).length > 0,
    () => `an outcome, got ${JSON.stringify(tab.states())}`);
  return { tab, terminal, evidence, shownBefore };
}

describe.each(['delivery', 'insert'])('a draft from another client during %s', stage => {
  it.each([['first', 1], ['second', 2]])('withholds the suggestion when it appears during the %s evidence read', async (_name, draftAt) => {
    const { tab, terminal, evidence, shownBefore } = await act(stage, draftAt);
    // A real tab pastes on receipt, so a wrong grant also shows what it does to the draft.
    const [wrongGrant] = grants(tab);
    if (wrongGrant && tab.paste(wrongGrant)) await until(() => bench.writes.length > 0, 'the paste');
    await bench.pass();

    expect(evidence.draftedAt).toBe(draftAt);
    expect({ shown: shown(tab), grants: grants(tab), writes: bench.writes, draft: terminal.draft }).toEqual({
      shown: shownBefore, grants: [], writes: [], draft: DRAFT,
    });
    expect(tab.last().state).not.toBe('visible');
    expect(bench.requests()).toEqual([TURN[0]]);
  });

  it('goes ahead when the prompt stays empty', async () => {
    const { tab, terminal, evidence } = await act(stage, null);
    if (stage === 'insert') {
      const grant = await until(() => grants(tab)[0], 'the insertion grant');
      expect(tab.paste(grant)).toBe(true);
      await until(() => bench.writes.length > 0, 'the paste');
    }
    await bench.pass();

    // Both reads the drafts above aim at belong to an ordinary action.
    expect(evidence.reads).toBeGreaterThanOrEqual(2);
    expect(shown(tab)).toEqual([ADVICE]);
    expect(grants(tab)).toHaveLength(stage === 'insert' ? 1 : 0);
    expect(bench.writes).toEqual(stage === 'insert' ? [[MAIN, ADVICE]] : []);
    expect(terminal.draft ?? '').toBe(stage === 'insert' ? ADVICE : '');
    if (stage === 'delivery') expect(tab.last()).toMatchObject({ state: 'visible', text: ADVICE });
    expect(bench.requests()).toEqual([TURN[0]]);
  });
});
