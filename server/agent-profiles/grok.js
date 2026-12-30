import { dialogTail, screenLines } from './live-region.js';

export const id = 'grok';
// How this CLI invokes a skill; workflow prompts are written with `/name`.
export const skillPrefix = '/';

// tmux on macOS cuts the process name at 15 characters, e.g. `agent-host-2.0.`.
const COMMAND = /^(?:grok|agent-host(?:-.*)?)$/;
// After trim the input sits in a box: `│ ❯` or `│ ❯ draft`.
const INPUT_PROMPT = /^│ ❯(?:\s|$)/u;
const BOX_FOOTER = /Grok \d+(?:\.\d+)*(?: \([^)]+\))? · /u;
const SHORTCUTS = /Shift\+Tab:mode/u;
const CANCEL = /\bCtrl\+c:cancel\b/u;
const BOX_DRAWING_ONLY = /^[─━╌═│╭╰╮╯▔▁\s]+$/u;
const TURN_COMPLETE = /^Worked for \d/u;
// `⠙ Capture the live Grok screen 0.1s … [↓][stop]`
const LIVE_STATUS = /^[⠀-⣿]\s+\S/u;
const LIVE_STATUS_MARK = /(?:\d+(?:\.\d+)?s\b|\[stop\])/u;
const TASKS_HEADER = /^▾ Tasks ([1-9]\d*)$/u;
const TRUST_QUESTION = /^Do you trust the contents of this directory\?$/u;
const TRUST_HINT = /^(?:Enter or y to trust|y Yes, proceed)$/u;
const PERMISSION_ALLOW = /^Allow once$/u;
const PERMISSION_CHOICE = /^(?:Yes, proceed|Reject once)$/u;
const PLAN_WAIT = /^Waiting for plan approval$/u;
const PLAN_CHANGES = /^s request changes$/u;
const LIVE_ABOVE = 8;

const isGrokCommand = name => typeof name === 'string' && COMMAND.test(name);
const SIDEBAR_BAR = '│';
const SIDEBAR_SHARE = 0.6;

/**
 * Grok can draw a session sidebar to the left of the conversation. The divider
 * is a `│` in the same column on most rows. Hidden-sidebar screens only use
 * that bar on the input box, so they keep the original lines.
 */
function sidebarColumn(raw) {
  const nonempty = raw.filter(line => line.trim());
  if (nonempty.length < 4) return -1;
  const counts = new Map();
  for (const line of nonempty) {
    const seen = new Set();
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] !== SIDEBAR_BAR || seen.has(i)) continue;
      seen.add(i);
      counts.set(i, (counts.get(i) || 0) + 1);
    }
  }
  let column = -1;
  let best = 0;
  for (const [index, count] of counts) {
    if (count > best) {
      column = index;
      best = count;
    }
  }
  if (best < Math.ceil(nonempty.length * SIDEBAR_SHARE)) return -1;
  if (!nonempty.some(line => line.slice(0, column).trim())) return -1;
  return column;
}

/** Conversation rows with the sidebar removed, then trimmed like other profiles. */
function paneLines(lines) {
  const raw = lines.map(line => String(line).replace(/\r/g, ''));
  const column = sidebarColumn(raw);
  if (column < 0) return screenLines(lines);
  return raw.map(line => line.slice(column + 1).trim());
}

function promptIndex(text) {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (INPUT_PROMPT.test(text[i])) return i;
  }
  return -1;
}

/** Live rows just above the input box, stopping at the finished-turn line. */
function liveAbove(text, index) {
  const above = [];
  for (let i = index - 1; i >= 0 && above.length < LIVE_ABOVE; i -= 1) {
    const line = text[i];
    if (!line || BOX_DRAWING_ONLY.test(line)) continue;
    if (TURN_COMPLETE.test(line)) break;
    above.unshift(line);
  }
  return above;
}

function needsInput(lines) {
  const text = paneLines(lines);
  const index = promptIndex(text);
  // A card still waiting sits at the bottom. Once the input box is back, the same
  // words above it are an answered card, not a live one.
  const region = index < 0 ? dialogTail(text) : text.slice(index).filter(Boolean);
  const trust = region.some(line => TRUST_QUESTION.test(line)) && region.some(line => TRUST_HINT.test(line));
  const permission = region.some(line => PERMISSION_ALLOW.test(line)) && region.some(line => PERMISSION_CHOICE.test(line));
  const plan = region.some(line => PLAN_WAIT.test(line)) && region.some(line => PLAN_CHANGES.test(line));
  return trust || permission || plan;
}

export function matches({ foregroundCommand, lines }) {
  if (isGrokCommand(foregroundCommand)) return true;
  const text = paneLines(lines);
  return text.some(line => BOX_FOOTER.test(line)) && text.some(line => SHORTCUTS.test(line));
}

export function promptVisible(lines) {
  return promptIndex(paneLines(lines)) >= 0;
}

export function read(lines) {
  if (needsInput(lines)) return { turn: 'needs_input', backgroundShells: 0 };

  const text = paneLines(lines);
  const index = promptIndex(text);
  const above = index < 0 ? [] : liveAbove(text, index);
  const below = index < 0 ? [] : text.slice(index + 1).filter(Boolean);
  const tasks = above.map(line => TASKS_HEADER.exec(line)).find(Boolean);
  const backgroundShells = tasks ? Number(tasks[1]) : 0;
  const working = below.some(line => CANCEL.test(line))
    || above.some(line => LIVE_STATUS.test(line) && LIVE_STATUS_MARK.test(line));
  return { turn: working ? 'working' : 'idle', backgroundShells };
}
