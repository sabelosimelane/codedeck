import { describe, expect, it } from 'vitest';
import { showsLine, showsPrefix, withoutSuggestion } from '../terminal-driver/input-readers.js';
import { driverBench, prompt, settle } from './helpers/driver-bench.js';
import { observationOf } from './helpers/driver-screens.js';

const hint = 'Ask anything… "Fix broken tests"';
const keys = 'shift+tab agents  ctrl+p commands';
const parts = ['Compare the failing example with the passing example. Explain which', 'assumption needs to change and show a focused regression test.'];
const line = parts.join(' ');

// OpenCode 2.6.6 and 2.7.0 at 189x31. The welcome card recenters as it grows.
// In a session the composer grows upwards beside a stationary sidebar.
function screen({ home = true, update = false, draft = null, working = false } = {}) {
  const rows = Array(31).fill('');
  const input = draft ?? [home ? hint : ''];
  const left = home ? 57 : 2;
  const right = home ? 132 : 145;
  const bar = ' '.repeat(left) + '┃';
  const growth = input.length - 1;
  const top = home ? 16 + Number(update) - Math.floor(growth / 2) : 24 - growth;
  rows[0] = '   + New session';
  if (home) {
    rows[top - 4] = ' '.repeat(75) + '█▀▀█ █▀▀█';
    if (update) rows[top - 2] = ' '.repeat(82) + '/update to install v2.7.0';
    rows[29] = '  ⊙ 0 MCP /mcps' + '2.6.6'.padStart(172);
  } else rows[5] = '  The old answer.';
  const end = top + input.length + 1;
  rows[top] = bar;
  input.forEach((row, i) => { rows[top + 1 + i] = (bar + '  ' + row).replace(/ +$/, ''); });
  rows[end] = bar;
  rows[end + 1] = bar + '  Build · DeepSeek V4.1 Flash 1214 DeepSeek · max';
  rows[end + 2] = ' '.repeat(left) + '╹' + '▀'.repeat(right - left - 1);
  const status = working ? '   ⬝⬝⬝⬝⬝⬝⬝⬝ esc interrupt' : ' '.repeat(left) + '~/demo:main';
  rows[end + 3] = status.padEnd(right - keys.length) + keys;
  if (!home) {
    rows[23] = rows[23].padEnd(149) + 'Getting started';
    rows[25] = rows[25].padEnd(149) + 'Notes';
    rows[29] = rows[29].padEnd(149) + '~';
  }
  const styled = rows.join('\n');
  const example = '\x1b[38;2;128;128;128m' + hint + '\x1b[38;2;255;255;255m';
  return { rows, styled: home && !draft ? styled.replace(hint, example) : styled, width: 189, cursorRow: end - 1, cursorColumn: left + 3 + (draft?.at(-1).length ?? 0) };
}

const observe = image => observationOf(image, { command: 'opencode' });

describe('Full-screen OpenCode', () => {
  it.each([false, true])('recognizes an idle welcome card and removes only the hint (update %s)', update => {
    const image = screen({ update });
    expect(observe(image).input.kind).toBe('empty');
    expect(withoutSuggestion('opencode', image)).toEqual(image.rows.map(row => row.replace('  ' + hint, '')));
    const typed = screen({ draft: [hint] });
    expect(showsLine(observe(typed).input, hint, 0)).toBe(true);
    expect(withoutSuggestion('opencode', typed)).toEqual(typed.rows);
  });

  it('distinguishes a styled hint from the same text typed with the cursor moved Home', () => {
    const image = screen();
    const typed = { ...screen({ draft: [hint] }), cursorColumn: image.cursorColumn };
    expect(observe(typed).input.kind).toBe('draft');
    expect(withoutSuggestion('opencode', typed)).toEqual(typed.rows);
    expect(observe({ ...image, styled: image.styled.replace(hint, 'different') }).input.kind).not.toBe('empty');
  });

  it('preserves nonbreaking spaces at a wrap and in a seemingly blank input', () => {
    for (const home of [true, false]) {
      const wrapped = observe(screen({ home, draft: ['one\u00a0', 'two'] }));
      expect(showsLine(wrapped.input, 'one two', 0)).toBe(false);
      expect(showsLine(wrapped.input, 'one\u00a0two', 0)).toBe(true);
    }
    const blank = screen({ home: false, draft: ['\u00a0'] });
    expect(observe({ ...blank, cursorColumn: 5 }).input.kind).not.toBe('empty');
  });

  it('requires a complete box, idle shortcuts and an empty input at the cursor', () => {
    for (const index of [16, 18, 19, 20, 21]) {
      const image = screen();
      image.rows[index] = '';
      expect(observe(image).input.kind).toBe('unreadable');
    }
    expect(observe({ ...screen(), cursorColumn: 61 }).input.kind).not.toBe('empty');
    expect(observe({ ...screen({ draft: ['existing draft'] }), cursorColumn: 60 }).input.kind).not.toBe('empty');
    expect(observe(screen({ draft: ['[Pasted Content 300 chars]'] })).input.kind).toBe('unreadable');
    expect(observe(screen({ draft: ['before', '', ''] })).input.kind).not.toBe('empty');
  });

  it('recognizes the interrupt footer only under the live input', () => {
    const idle = screen({ home: false });
    idle.rows[3] = '  ╹' + '▀'.repeat(142);
    idle.rows[4] = '   ⬝⬝⬝⬝⬝⬝⬝⬝ esc interrupt';
    expect(observe(idle).executionReason).toBe('agent_prompt_idle');
    expect(withoutSuggestion('opencode', idle)).toEqual(idle.rows);
    const busy = observe(screen({ home: false, working: true }));
    expect(busy.executionReason).toBe('agent_working');
    expect(busy.input.kind).not.toBe('empty');
  });

  it.each(['welcome', 'session', 'partial', 'cursor', 'sidebar', 'model', 'answer'])('checks the full draft before one Enter (%s)', async scenario => {
    const bench = driverBench();
    try {
      const home = scenario === 'welcome';
      const terminal = bench.terminals.add('demo-1', { command: 'opencode', screen: screen({ home }) });
      bench.engine.start();
      const { id } = bench.drive('demo-1', { agentCli: 'opencode' });
      await bench.advance(5000);
      expect(bench.calls).toHaveLength(1);
      bench.calls[0].answer(prompt(line));
      await settle();
      const typed = screen({ home, draft: scenario === 'partial' ? parts.slice(0, 1) : parts });
      if (scenario === 'cursor') typed.cursorColumn -= 1;
      if (scenario === 'sidebar') typed.rows[25] += ' changed';
      if (scenario === 'model') typed.rows[27] = typed.rows[27].replace('Build', 'Plan');
      if (scenario === 'answer') typed.rows[5] += ' changed';
      terminal.screen = typed;
      await bench.advance(100);
      const literal = ['literal', 'demo-1', line];
      if (!['welcome', 'session'].includes(scenario)) {
        await bench.advance(5000);
        expect(bench.inputs).toEqual([literal]);
        expect(bench.record(id)[2][0][3]).toBe('unconfirmed');
        return;
      }
      expect(bench.inputs).toEqual([literal, ['enter', 'demo-1']]);
      terminal.screen = screen({ home: false, working: true });
      await bench.advance(1000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
    } finally {
      await bench.engine.close();
      bench.db.close();
    }
  });
});

it.each([true, false])('checks hidden spaces on full OpenCode (home %s)', home => {
  const input = observe(screen({ home, draft: ['Check '] })).input;
  expect(showsPrefix(input, 'Check now')).toBe(true);
  expect(showsPrefix(input, 'Checkmate')).toBe(false);
  expect(showsLine(input, 'Check', 0)).toBe(false);
});

it('recognizes the docked usage footer after the first reply and keeps its counters for comparison', () => {
  const usage = '23.6K (2%) · $0.00 · 85% cache  ctrl+p commands';
  const read = (draft, status = usage) => {
    const image = screen({ home: false, draft });
    image.rows[29] = '  ~/demo'.padEnd(145 - status.length) + status + '    ~/demo:main';
    return observe(image);
  };
  expect(read(null).input.kind).toBe('empty');
  expect(read(parts).input.kind).toBe('draft');
  expect(read(parts).around.below.some(row => row.endsWith(usage))).toBe(true);
  expect(read(null, usage.replace('85%', '99.4%')).input.kind).toBe('empty');
  expect(read(null, usage.replace('85%', '100.1%')).input.kind).toBe('unreadable');
  for (const footer of ['ctrl+p commands', usage.replace('85%', '185%'), usage.replace('cache', 'warning'), usage + ' alert']) {
    expect(read(null, footer).input.kind).toBe('unreadable');
  }
});

it.each(['unchanged', 'warning', 'resized', 'expired'])('rechecks a delayed empty OpenCode frame (%s)', async scenario => {
  const bench = driverBench();
  try {
    const terminal = bench.terminals.add('demo-1', { command: 'opencode', screen: screen({ home: false }) });
    bench.engine.start();
    const { id } = bench.drive('demo-1', { agentCli: 'opencode' });
    await bench.advance(5000);
    bench.calls[0].answer(prompt(line));
    await settle();
    if (scenario === 'warning') terminal.screen.rows[4] = 'Warning';
    if (scenario === 'resized') terminal.screen.width += 1;
    await bench.advance(scenario === 'expired' ? 1000 : 100);
    expect(bench.inputs).toEqual([['literal', 'demo-1', line]]);
    expect(bench.record(id)[2][0][3]).toBe(scenario === 'unchanged' ? 'pending' : 'unconfirmed');
    terminal.screen = screen({ home: false, draft: parts });
    await bench.advance(100);
    expect(bench.inputs.map(([name]) => name)).toEqual(scenario === 'unchanged' ? ['literal', 'enter'] : ['literal']);
  } finally {
    await bench.engine.close();
    bench.db.close();
  }
});
