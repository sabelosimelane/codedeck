import { count, dialogTail, promptRegion, screenLines } from './live-region.js';

export const id = 'claude';
// How this CLI invokes a skill; workflow prompts are written with `/name`.
export const skillPrefix = '/';

const INPUT_PROMPT = /^❯(?:\s|$)/u;
// A draft longer than its box scrolls the prompt row away. The rule above it then counts the hidden rows.
const SCROLLED_INPUT = /^─+ ↑ \d+ more ─+$/u;
const startsInput = line => INPUT_PROMPT.test(line) || SCROLLED_INPUT.test(line);
const MODE_FOOTER = /^⏵⏵ /u;
const DIALOG_HINT = /\bEsc to cancel\b/;
// `✽ Hatching… (17s · ↓ 88 tokens)`: a spinner glyph, a verb phrase, an ellipsis.
const SPINNER = /^[·✢✳✶✻✽✼✱*] \S.*…/u;
// `✻ Baked for 24s · done 22:05` is the finished form of the same line.
const TURN_COMPLETE = /^[·✢✳✶✻✽✼✱*] \S+ for .* · done\b/u;
// The count after the mode in the footer: `· 2 shells`, or `· 3 background tasks` when they are
// not all shells. `· ← 2 agents` is the agent list, which an idle session shows too.
const BACKGROUND_SHELLS = /· (\d+) (?:shells?|background tasks?)\b/;
// `✻ Waiting for 1 background agent to finish` ends a turn in place of `✻ Baked for 24s · done`.
// Its glyph and its end may be missing: only the last line above the prompt is ever tested against this.
const WAITING_FOR_AGENTS = /^(?:\S )?Waiting for (\d+) background agents?\b/u;

// In a narrow pane each of these lines takes several rows, broken between words or inside one, so
// they are also read with the rows put together and without any space.
const unwrapped = rows => rows.join('').replace(/\s+/gu, '');
const WRAPPED_SPINNER = /^[·✢✳✶✻✽✼✱*][^…]+…\(\d+[dhms]/u;
// The whole working line down to the prompt, its counter closed, with at most Claude's task list
// (`⎿ ✔ …`) under it. A task may hold any glyph; what replaces the line is told by its rows, below.
const WHOLE_SPINNER = /^[·✢✳✶✻✽✼✱*][^…]+…\((?:\d+[dhms])+(?!\p{L})[^()]*\)(?:⎿.*)?$/u;
// A row that opens a reply or a later status line, at the left edge: a row of a task is indented.
// `·` and `*` are left out, because a row of the working line itself can open with them.
const LATER_ROW = /^[⏺✢✳✶✻✽✼✱]/u;
// A turn that ended, put together from its first row on: `✻ Baked for 24s`, with or without
// `· done 22:05`, or the waiting line in its place.
const ENDED_TURN = /^[·✢✳✶✻✽✼✱*](?:[\p{L}-]+for(?:\d+[dhms])+(?:·(?:[^()⎿]*·)?done|$)|Waitingfor\d+backgroundagents?(?:tofinish)?$)/u;
const WRAPPED_SHELLS = /·(\d+)(?:shells?|backgroundtasks?)(?!\p{L})/u;
// The whole line and nothing after it: what follows an old waiting line is a later turn.
const WRAPPED_WAITING = /^\S?Waitingfor(\d+)backgroundagents?(?:tofinish)?$/u;

export function matches({ foregroundCommand, lines }) {
  // tmux reports Claude Code's foreground command as `claude`, or as its version, e.g. `2.1.321`.
  if (/^(?:claude|\d+\.\d+\.\d+)$/.test(foregroundCommand)) return true;
  const text = screenLines(lines);
  return text.some(line => /Claude Code v\d|Claude Code'll be able/.test(line))
    || text.some(line => MODE_FOOTER.test(line));
}

export function promptVisible(lines) {
  return Boolean(promptRegion(lines, startsInput).prompt);
}

export function read(lines) {
  const tail = dialogTail(lines);
  // A selection dialog replaces the prompt box, so its mode footer is gone.
  if (tail.some(line => INPUT_PROMPT.test(line))
    && tail.slice(-4).some(line => DIALOG_HINT.test(line))
    && !tail.some(line => MODE_FOOTER.test(line))) {
    return { turn: 'needs_input', backgroundShells: 0 };
  }

  const footer = modeFooter(lines);
  const backgroundShells = count(footer.join(' '), BACKGROUND_SHELLS) || count(unwrapped(footer), WRAPPED_SHELLS);
  const rows = currentRows(lines);
  const status = screenLines(rows.slice(-3));
  const working = status.some((line, index) => (SPINNER.test(line) && !TURN_COMPLETE.test(line))
    || WRAPPED_SPINNER.test(unwrapped(status.slice(index))))
    || endsAtPrompt(rows, WHOLE_SPINNER) !== null;
  return { turn: working ? 'working' : 'idle', backgroundShells };
}

const abovePrompt = lines => promptRegion(lines, startsInput, lines.length);

/**
 * The rows above the prompt, as they are drawn, that came after the last turn that ended: a working
 * line above it is an old one. Claude draws the end of a turn at the left edge and indents its task
 * list, so a task that quotes such a line does not end the turn.
 */
function currentRows(lines) {
  const { above, drawn } = abovePrompt(lines);
  let text = '';
  for (let index = above.length - 1; index >= 0; index -= 1) {
    text = unwrapped([above[index]]) + text;
    if (/^\S/u.test(drawn[index]) && ENDED_TURN.test(text)) return drawn.slice(index + 1);
  }
  return drawn;
}

/**
 * The text at the end of `rows` that `pattern` accepts as a whole, without its spaces, or null. It
 * is put together from the last row up, one more row at a time, so it starts at the start of a row
 * and ends at the prompt. It does not reach above a reply or a later status line, which is told by
 * the left edge, so `rows` keep their indentation. No limit on the rows: a word can be cut into any
 * number of them.
 */
function endsAtPrompt(rows, pattern) {
  let text = '';
  for (const row of rows.toReversed()) {
    text = unwrapped([row]) + text;
    if (pattern.test(text)) return text;
    if (LATER_ROW.test(row)) return null;
  }
  return null;
}

/** The rows of the mode footer. A blank row ends it; the agent list may follow. */
function modeFooter(lines) {
  const text = screenLines(lines);
  const prompt = text.findLastIndex(startsInput);
  const start = prompt < 0 ? -1 : text.findIndex((line, index) => index > prompt && MODE_FOOTER.test(line));
  if (start < 0) return [];
  const end = text.indexOf('', start);
  return text.slice(start, end < 0 ? text.length : end);
}

/**
 * How many agents the turn that just ended left running. Only the last line above the prompt
 * counts, in however many rows it is drawn: the line stays in the transcript, so an older copy says nothing about now.
 */
export function backgroundAgents(lines) {
  const { above, drawn } = abovePrompt(lines);
  return count(above.at(-1) ?? '', WAITING_FOR_AGENTS) || count(endsAtPrompt(drawn, WRAPPED_WAITING) ?? '', WRAPPED_WAITING);
}

// Claude Code 2.1.330 composes the refusal from its rate-limit names and a reset time that is
// "9pm"/"9:30pm" within a day and "Nov 28, 9pm" (with the year when it differs) beyond it.
const RESET_TIME = String.raw`(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, (?:\d{4}, )?)?(?:[1-9]|1[0-2])(?::[0-5]\d)?[ap]m`;
const SESSION_LIMIT = new RegExp(String.raw`^You've hit your (?:(?:session|5-hour|weekly|Opus|Sonnet|Fable|usage) )?limit · resets ${RESET_TIME} \([A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)*\)(?: · progress saved)?$`);
// Its upsell table; "you’re" is printed with a curly apostrophe.
const LIMIT_ADVICE = /^(?:Use your limit reset to reset it now: clau\.de\/reset|\/upgrade to increase your usage limit\.|\/upgrade or \/usage-credits to finish what you[’']re working on\.|\/usage-credits to finish what you[’']re working on\.|\/usage-credits to adjust your monthly spend limit\.|\/usage-credits to request more usage from your admin\.|\/login to switch to an API usage-billed account\.)$/u;
const INPUT_RULE = /^[─━▔▁]+$/u;
const SHORT_TURN_COMPLETE = /^[·✢✳✶✻✽✼✱*] \S+ for \d+(?:m \d+)?s$/u;

export function usageLimit(lines) {
  const { above, below, prompt } = promptRegion(lines, line => INPUT_PROMPT.test(line), 5);
  if (prompt !== '❯' || !INPUT_RULE.test(below[0]) || !MODE_FOOTER.test(below.at(-1)) || below.length > 3) return null;
  const turn = read(lines);
  if (turn.turn !== 'idle' || turn.backgroundShells || / · [1-9]\d* agents?\b/.test(below.at(-1))) return null;

  const heading = above.findLastIndex(line => SESSION_LIMIT.test(line));
  if (heading < 0) return null;
  const trailing = above.slice(heading + 1);
  if (trailing.at(-1) && (TURN_COMPLETE.test(trailing.at(-1)) || SHORT_TURN_COMPLETE.test(trailing.at(-1)))) trailing.pop();
  return trailing.length <= 2 && trailing.every(line => LIMIT_ADVICE.test(line))
    ? "You've hit your usage limit."
    : null;
}
