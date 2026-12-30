import { dialogTail, screenLines } from './live-region.js';

export const id = 'kiro';
export const skillPrefix = '/';

// The status row above the input: `Default · claude-haiku-5.5 · thinking · medium · ◔ 2%   ~/path ·`.
// The pie glyph fills with the context used.
const STATUS_ROW = / · [○◔◑◕●] \d+%/u;
const PROMPT = /^[›>❯](?:\s|$)/u;
const PLACEHOLDER = /^(?:ask a question,? or describe a task\b|\/ for commands\b)/iu;
const WORKING_PROMPT = /^Kiro is working · /u;
// `ᗣ Thinking... (esc to cancel)` between the transcript and the status row.
const THINKING = /^(?:\S{1,2} )?Thinking\.\.\.(?: \(esc to cancel\))?$/u;
const RULE = /^[─━\s]+$/u;
const LINES_ABOVE_STATUS = 3;
const CHROME = [/· \/quit to exit$/u, /^\/sessions to resume · /u, /^\/ for commands\b/u];
const BAR = '│';
const BOX_SHARE = 0.6;
const MIN_PANE = 8;

/**
 * kmux draws a boxed Sessions sidebar and a boxed conversation pane. The pane
 * is the right-hand box: frequent `│` columns mark its borders. A plain chat
 * screen has no such columns and keeps the original lines.
 */
function barColumns(raw) {
  const nonempty = raw.filter(line => line.trim());
  if (nonempty.length < 4) return [];
  const counts = new Map();
  for (const line of nonempty) {
    const seen = new Set();
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] !== BAR || seen.has(i)) continue;
      seen.add(i);
      counts.set(i, (counts.get(i) || 0) + 1);
    }
  }
  const min = Math.ceil(nonempty.length * BOX_SHARE);
  return [...counts.entries()].filter(([, count]) => count >= min).map(([index]) => index).sort((a, b) => a - b);
}

function conversationBoxes(raw) {
  const cols = barColumns(raw);
  const boxes = [];
  for (let i = 0; i < cols.length - 1; i += 1) {
    if (cols[i + 1] - cols[i] >= MIN_PANE) boxes.push({ left: cols[i], right: cols[i + 1] });
  }
  return boxes;
}

function interior(raw, box) {
  return raw.map(line => {
    if (line.length <= box.left) return '';
    const end = line[box.right] === BAR ? box.right : Math.min(line.length, box.right);
    return line.slice(box.left + 1, end).trim();
  });
}

function paneLines(lines) {
  const raw = lines.map(line => String(line).replace(/\r/g, ''));
  // Prefer the rightmost box that still holds Kiro's status row and prompt, so a
  // Sessions sidebar on the left is skipped and a plain chat screen is unchanged.
  for (const box of conversationBoxes(raw).reverse()) {
    const text = interior(raw, box);
    if (inputRow(text)) return text;
  }
  return screenLines(lines);
}
const DIALOGS = [
  /^Allow this action\?/u,
  /^Trust this workspace\?/u,
  /\bLogin now\?/u,
  /^Welcome to Kiro CLI, let's get you signed in!/u,
  /^Kiro CLI 3\.0 is here\./u,
];

export function matches({ foregroundCommand, lines }) {
  if (['kiro', 'kiro-cli', 'kiro-cli-chat'].includes(foregroundCommand)) return true;
  const text = paneLines(lines);
  return Boolean(inputRow(text))
    || text.some(line => CHROME.some(pattern => pattern.test(line)))
    || dialogTail(text).some(line => DIALOGS.some(pattern => pattern.test(line)));
}

// The prompt is the first prompt line after the last status row; transcript `>` lines come before it.
function inputRow(text) {
  const status = text.findLastIndex(line => STATUS_ROW.test(line));
  if (status < 0) return null;
  const offset = text.slice(status + 1).findIndex(line => PROMPT.test(line));
  if (offset < 0) return null;
  const index = status + 1 + offset;
  return { status, index, input: text[index].replace(PROMPT, '').trim() };
}

/**
 * Kiro is live at the bottom of the screen: its input row with only its hint line below, or its
 * approval question as the last line. Used when tmux names a shell, because Kiro's shell integration
 * (`zsh (kiro-cli-term)`) hides Kiro from tmux; after Kiro exits, the shell prompt is below this.
 */
export function liveAtBottom(lines) {
  const text = paneLines(lines);
  const row = inputRow(text);
  // Kiro draws its hint line under the input row; a shell prompt that looks like the row has none.
  const below = text.slice(row ? row.index + 1 : 0).filter(Boolean);
  if (row && below.length > 0 && below.every(line => CHROME.some(pattern => pattern.test(line)))) return true;
  return /^Allow this action\? \[y\/n\/t\]:/u.test(text.filter(Boolean).at(-1) ?? '');
}

export function promptVisible(lines) {
  return inputRow(paneLines(lines)) !== null;
}

export function read(lines) {
  const text = paneLines(lines);
  const row = inputRow(text);
  // A dialog replaces the input; one above the status row was answered already.
  const dialogFrom = row ? row.status + 1 : 0;
  const tail = dialogTail(text);
  const dialogStart = text.filter(Boolean).length - tail.length;
  const nonBlank = text.map((line, index) => ({ line, index })).filter(({ line }) => line);
  const pendingDialog = tail.some((line, at) => nonBlank[dialogStart + at].index >= dialogFrom
    && DIALOGS.some(pattern => pattern.test(line)));
  if (pendingDialog) return { turn: 'needs_input', backgroundShells: 0 };
  if (!row) return { turn: 'idle', backgroundShells: 0 };
  const above = text.slice(0, row.status).filter(line => line && !RULE.test(line)).slice(-LINES_ABOVE_STATUS);
  const working = WORKING_PROMPT.test(row.input) || above.some(line => THINKING.test(line));
  return { turn: working ? 'working' : 'idle', backgroundShells: 0 };
}

/** A prompt still in the input row: Kiro took the Enter after the paste as ending the paste. */
export function draftPending(lines) {
  const row = inputRow(paneLines(lines));
  return row !== null && row.input !== '' && !PLACEHOLDER.test(row.input) && !WORKING_PROMPT.test(row.input);
}
