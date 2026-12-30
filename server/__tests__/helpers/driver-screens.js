// Invented agent screens, laid out as the CLIs draw them: an input box at the bottom, chrome below it.
import { classifyTerminalExecution } from '../../terminal-execution-classifier.js';
import { readInput } from '../../terminal-driver/input-readers.js';

const rule = width => '─'.repeat(width);
const right = (text, width) => text.padStart(width);
const bar = (left, end, width) => left + right(end, width - left.length);

/** Word wrap as the CLIs do it: the space at a break is not drawn, and a word too long for a row is cut. */
export function wrapWords(text, width) {
  const rows = [''];
  for (const word of text.split(' ')) {
    let rest = word;
    const last = rows.at(-1);
    if (last !== '' && last.length + 1 + rest.length <= width) { rows[rows.length - 1] = `${last} ${rest}`; continue; }
    if (last !== '') rows.push('');
    while (rest.length > width) { rows[rows.length - 1] = rest.slice(0, width); rest = rest.slice(width); rows.push(''); }
    rows[rows.length - 1] = rest;
  }
  return rows;
}

// `head` rows, the input from `first`/`next`, then `tail` rows. `empty` is the placeholder of an empty input.
const LAYOUTS = {
  claude: { first: '❯\u00a0', next: '  ', empty: '', head: w => ['', rule(w)], tail: (w, typed) => [rule(w), `  ⏵⏵ auto mode on (shift+tab to cycle)${typed ? '' : ' · ← for agents'}`], working: '✽ Hatching… (17s · ↓ 88 tokens)' },
  codex: { first: '› ', next: '  ', empty: 'Ask Codex to do anything', head: w => ['', rule(w)], tail: (w, typed) => [rule(w), '  demo default · ~/work/demo', ...(typed ? [] : ['  ← for agents · ? for shortcuts'])], working: '• Working (2s • esc to interrupt)' },
  codexUnruled: { first: '› ', next: '  ', empty: 'Ask Codex to do anything', head: () => ['', ''], tail: () => ['', '  GPT-6-Astra high · ~/work/demo…'], working: '• Working (2s • esc to interrupt)' },
  muse: { first: '❯ ', next: '  ', empty: '', head: w => ['', `── Voice input (alt(option)+v to start) ${rule(w - 40)}`], tail: w => [rule(w), '  muse-spark-1.3 · medium · ~/work/demo · YOLO'], working: '◈ Thinking (5s · esc to interrupt)' },
  agy: { first: '> ', next: '  ', empty: '', head: w => ['', rule(w)], tail: w => [rule(w), bar('? for shortcuts', 'Gemini 3.8 Flash · medium', w)] },
  kiro: { first: '› ', next: '  ', empty: 'ask a question or describe a task ↵', head: w => [rule(w), 'Default · claude-haiku-5.5 · thinking · medium · ◔ 2%       ~/work/demo ·', '(task/demo)', ''], tail: w => [right('/sessions to resume · /copy to clipboard', w)] },
  cursor: { first: '  → ', next: '    ', empty: 'Add a follow-up', head: () => ['', ''], tail: w => ['', '', bar('  Composer 2.5 · 6.9%', 'Run Everything', w), '  ~/work/demo · main'] },
  aider: { first: '> ', next: '', empty: '', head: w => ['Tokens: 1.2k sent, 10 received.', rule(w)], tail: () => [] },
  opencode: { first: '┃ ', next: '┃ ', empty: '', head: () => [''], tail: () => ['', 'Build · DeepSeek V4.1 Flash · 23.0K (2%) · OpenRouter · $0.00 · ctrl+p menu'] },
};
const SCREEN_COMMANDS = { '2.1.321': 'claude', 'cursor-agent': 'cursor', 'kiro-cli': 'kiro' };
export const LAYOUT_NAMES = Object.keys(LAYOUTS);

/**
 * One screen: `{ rows, cursorRow, cursorColumn, width }`. `draft` is the text in the input, or a list of
 * its rows; null leaves the input empty. `inputRows` is how many rows of a draft its box shows: the
 * rows above them are only counted, as Claude Code does. Rows are trimmed at the end, as tmux captures them.
 */
export function agentScreen(name, { transcript = ['• The parser test fails on line 12.'], draft = null, placeholder, width = 80, height = 24, working = false, inputRows = Infinity } = {}) {
  const layout = LAYOUTS[SCREEN_COMMANDS[name] ?? name];
  const typed = draft !== null;
  const lines = typed ? (Array.isArray(draft) ? draft : wrapWords(draft, width - 6)) : [placeholder ?? layout.empty];
  const hidden = typed ? Math.max(0, lines.length - inputRows) : 0;
  const input = lines.map((line, index) => (index === 0 ? layout.first : layout.next) + line).slice(hidden);
  const head = [...transcript, ...(working ? ['', layout.working] : []), ...layout.head(width)];
  if (hidden > 0) head[head.length - 1] = `─── ↑ ${hidden} more `.padEnd(width, '─');
  const all = [...head, ...input, ...layout.tail(width, typed)];
  const cut = Math.max(0, all.length - height);
  const rows = [...Array(Math.max(0, height - all.length)).fill(''), ...all.slice(cut)].map(row => row.replace(/ +$/, ''));
  const firstRow = rows.length - all.length + head.length;
  return {
    rows,
    width,
    cursorRow: typed ? firstRow + input.length - 1 : firstRow,
    cursorColumn: typed ? input.at(-1).length : layout.first.length,
  };
}

export const INCARNATION = '22222222-2222-4222-8222-222222222222';

/** What a pane showing this screen is observed as: the real classifier and input reader over invented rows. */
export function observationOf({ rows, cursorRow, cursorColumn, width = 80, styled = '' }, over = {}) {
  const { command = 'codex', sessionId = 'demo-1', incarnationId = INCARNATION, paneId = '%3', observedAt = 0, dead = false, quietSeconds = 0, history = [], ...rest } = over;
  const { executionStatus, executionReason, agentCli, needsInput, backgroundAgents, backgroundShells, foregroundCommand } = classifyTerminalExecution({
    paneCurrentCommand: command, paneDead: dead ? '1' : '0', snapshotText: rows.join('\n'), subagentPanes: [], quietSeconds,
  });
  return {
    sessionId, incarnationId, paneId, observedAt, text: `${[...history, ...rows].join('\n')}\n`, historyOmitted: false, cursorRow, cursorColumn, inMode: false, inputDisabled: false, dead,
    foregroundCommand, agentCli, executionStatus, executionReason, needsInput, backgroundAgents, backgroundShells,
    screenRows: rows.length, screenColumns: width,
    ...readInput(agentCli, { rows, styled, cursorRow, cursorColumn }), ...rest,
  };
}
