import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 20_000 });

const turns = [
  ['Find the leak', 'It is the timer.'],
  ['Keep the fix local', 'Understood.'],
  ['Fix the leak', 'The timer is cleared now.'],
];
const request = turns.at(-1)[0];
const suggestion = `Go on after: ${request}`;
let bench;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  bench = await createSuggestionBench();
});
afterEach(async () => {
  try { await bench?.close(); } finally { vi.restoreAllMocks(); }
});

describe.each(SUGGESTION_PROVIDERS)('%s', provider => {
  it('sends only conversation history despite oversized, sensitive project files and waits for manual submission', async () => {
    fs.writeFileSync(path.join(bench.cwd, 'CLAUDE.md'), 'password: synthetic-test-value\n' + 'x'.repeat(70_464));
    if (provider === 'claude') bench.configure({ off: ['claude'] });
    else bench.configure();
    const entry = bench.terminal('app-1', provider, 1, turns.slice(0, -1));
    entry.turn(...turns.at(-1));
    const tab = await bench.look('app-1', { bracketed: true });
    if (provider === 'claude') {
      await tab.shows('inactive');
      await bench.pass();
      expect(bench.starts()).toEqual([]);
      bench.configure();
      tab.blur();
      tab.focus();
      entry.report('idle');
    }
    const decision = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'eligibility');
    expect(decision.state, decision.reason).toBe('pending');
    const visible = await tab.shows('visible');
    expect(visible.text).toBe(suggestion);
    expect(bench.starts()).toHaveLength(1);
    const { input } = bench.starts()[0];
    expect(input).not.toContain('synthetic-test-value');
    expect(JSON.parse(input.slice(input.indexOf('{'))).context).toEqual({
      objective: turns[0][0],
      exchanges: turns.slice(0, -1).map(([user, assistant]) => ({ user, assistant })),
      currentRequest: request,
      latestReply: turns.at(-1)[1],
    });
    expect(bench.writes).toEqual([]);
    tab.insert(visible.id);
    const grant = await until(() => tab.frames.find(frame => frame.type === 'suggestion_insert'), 'insert grant');
    expect(tab.paste(grant)).toBe(true);
    const paste = ['app-1', `\x1b[200~${suggestion}\x1b[201~`];
    await until(() => bench.writes.length, 'terminal paste');
    expect(bench.writes).toEqual([paste]);
    tab.type('\r');
    await until(() => bench.writes.length === 2, 'manual Enter');
    await bench.pass();
    expect(bench.writes).toEqual([paste, ['app-1', '\r']]);
    expect(bench.starts()).toHaveLength(1);
  });

  it('withholds when evidence is damaged without starting the advisor', async () => {
    bench.configure();
    const entry = bench.terminal('app-1', provider, 1, turns.slice(0, -1));
    entry.turn(...turns.at(-1));
    entry.damage();
    const tab = await bench.look('app-1');
    expect(await tab.shows('withheld')).toMatchObject({ reason: entry.missingReason });
    await bench.pass();
    expect(bench.starts()).toEqual([]);
    expect(bench.writes).toEqual([]);
  });
});

it('uses one saved custom advisor across separate terminals in the same folder', async () => {
  const agent = bench.installAdvisor('Custom advisor');
  bench.configure({ agentId: agent.id });
  for (const [index, provider] of ['aider', 'aider', 'kiro'].entries()) {
    const session = `app-${index + 1}`;
    const prompt = `Check only terminal ${index + 1}`;
    const entry = bench.terminal(session, provider, index + 1);
    entry.turn(prompt, 'Checked.');
    const tab = await bench.look(session);
    expect(await tab.shows('visible')).toMatchObject({ text: `Go on after: ${prompt}` });
    await tab.close();
  }
  expect(bench.requests()).toEqual(['Check only terminal 1', 'Check only terminal 2', 'Check only terminal 3']);
  const { executable } = bench.settings.background(agent.id);
  expect(bench.starts().map(start => start.executable)).toEqual([executable, executable, executable]);
  expect(bench.writes).toEqual([]);
});
