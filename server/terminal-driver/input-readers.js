// What stands in an agent's input, read from its screen: nothing, a draft, the end of a longer one, or nothing certain.
// Only a certain "nothing" lets the driver type, and only the exact expected draft lets it press Enter.
import * as aider from '../agent-profiles/aider.js';
import { VOICE_RULE } from '../agent-profiles/muse.js';
import * as kiro from '../agent-profiles/kiro.js';

const RULE = /^[─━]{10,}$/u;
const COLLAPSED_PASTE = /\[Pasted (?:text #\d+|Content \d+ chars)/iu;

const lastRow = (rows, pattern) => rows.findLastIndex(row => pattern.test(row));
/** The first row from `start` on that `ends` accepts, or -1. */
const rowAfter = (rows, start, ends) => rows.findIndex((row, index) => index > start && ends(row));

/** An input box between two rules. */
function ruledBox(marker, opening) {
  return rows => {
    const start = lastRow(rows, marker);
    if (start < 1 || !opening.test(rows[start - 1])) return null;
    const end = rowAfter(rows, start, row => RULE.test(row));
    return end < 0 ? null : { start, end };
  };
}

const SCROLLED = /^─+ ↑ \d+ more ─+$/u;
/**
 * A box that shows only the last rows of a long draft: its first rule counts the ones above them.
 * Without the marker of the first row, only this count tells it from the transcript.
 */
function scrollingBox(whole) {
  return rows => {
    const box = whole(rows);
    const start = lastRow(rows, SCROLLED) + 1;
    if (start === 0 || start < (box?.start ?? 0)) return box;
    const end = rowAfter(rows, start - 1, row => RULE.test(row));
    return end <= start ? box : { start, end, scrolled: true };
  };
}

/** An input that only a blank row ends. A draft can hold a blank row, so an empty first row proves nothing here. */
function openBox(marker) {
  return rows => {
    const start = lastRow(rows, marker);
    const end = start < 0 ? -1 : rowAfter(rows, start, row => row === '');
    return end < 0 ? null : { start, end, needsPlaceholder: true };
  };
}

const codexRuled = ruledBox(/^[›»](?: |$)/u, RULE);
const codexOpen = openBox(/^[›»](?: |$)/u);

/** Kiro's input follows its status row, with nothing but its hint line below. */
function kiroBox(rows) {
  const isHint = row => /^\s+\/sessions to resume · | · \/quit to exit$/u.test(row);
  const start = lastRow(rows, /^[›>❯](?: |$)/u);
  const end = start < 0 || !kiro.promptVisible(rows) ? -1 : rowAfter(rows, start, isHint);
  return end < 0 || rows.slice(end).some(row => row !== '' && !isHint(row)) ? null : { start, end, needsPlaceholder: true };
}

/** Aider's input is the end of its screen. An empty one needs Aider's own divider above it. */
function aiderBox(rows) {
  const start = lastRow(rows, /^>(?: |$)/u);
  if (start < 0) return null;
  const end = rows.findLastIndex(row => row !== '') + 1;
  return end === start + 1 && rows[start] === '>' && !aider.promptVisible(rows) ? null : { start, end };
}

/** OpenCode mini draws a bar before every row of its input and its key hints below. */
function opencodeBox(rows) {
  const last = lastRow(rows, /^┃(?: |$)/u);
  if (last < 0 || rowAfter(rows, last, row => /· ctrl\+p menu$/u.test(row)) < 0) return null;
  let start = last;
  while (start > 0 && /^┃(?: |$)/u.test(rows[start - 1])) start -= 1;
  return { start, end: last + 1 };
}

// Grok ends a long branch in the workspace row with `…`. What it hides is only known from the header
// above, which the check around a typed prompt keeps unchanged. Without it a branch switch could not be seen.
function showsWholeBranch(above, shortened) {
  if (shortened === undefined) return true;
  const branch = above.map(row => /^  (?:⎇|\[Sidebar\]) ([\w./-]+) worktree /u.exec(row)).find(Boolean)?.[1];
  return branch !== undefined && branch !== shortened && branch.startsWith(shortened);
}

// Grok pads the draft up to a right rail. Only the full box and known shortcut
// bar identify this layout. A sidebar, suggestion, dialog or clipped box waits.
function grokBox(rows) {
  const start = lastRow(rows, /^  │ ❯ /u);
  // A stashed prompt lives outside the active editor. Keep the exact rail
  // in around.above so a stash change during delivery still vetoes Enter.
  if (start < 1 || !/^  ╭─{10,}(?: Stashed ─)?╮$/u.test(rows[start - 1])) return null;
  const end = rowAfter(rows, start, row => !row.startsWith('  │   '));
  if (end < 0 || !/^  ╰─+ Grok \d+(?:\.\d+)*(?: \([^)]+\))? · .+ ─╯$/u.test(rows[end])) return null;
  const below = rows.slice(end + 1).filter(Boolean);
  if (below.length !== 1) return null;
  const hints = below[0].match(/^  (Enter:send +│ +Opt\+Enter:newline +│ +)?(Shift\+Tab:mode +│ +Ctrl\+x:shortcuts)(?: +(\[unified\]))?$/u);
  // Keep the complete welcome selector so changes of project, branch or mode stop delivery.
  const selector = /^  [\w.-]+ ▾  (?:Local|(?!\S*\.\.)(?:[\w.-]+(?:\/[\w.-]+)*|([\w.-]+(?:\/[\w.-]+)*\/?)…) ▾  Worktree) ▾ +(?:Grok Build  \d+\.\d+\.\d+ )?\[unified\]$/u.exec(below[0]);
  const workspace = selector !== null && showsWholeBranch(rows.slice(0, start), selector[1]);
  if (!hints && !workspace) return null;
  const width = rows[start - 1].length;
  for (let row = start; row < end; row += 1) {
    if (!rows[row].endsWith('│') || cellsOf(rows[row]) !== width) return null;
  }
  // A scrolling Grok box keeps the prompt marker on its first *visible*
  // row. Only a complete scrollbar at the bottom proves we see the tail.
  const body = rows.slice(start, end);
  const track = body.map(row => row.at(-3)).join('');
  const scrolled = /[▁-█]/u.test(track);
  if (scrolled && (!/^ +[▁-▇]?█+$/u.test(track) || !body.every(row => row.endsWith(' │')))) return null;
  if (workspace) return { start, end, scrolled, hasSendHints: false, shortcuts: below[0] };
  // A draft adds two hints and shifts the padding before [unified]. Keep the
  // stable hints and marker for the before/after check, and the model and mode verbatim.
  const shortcuts = '  ' + hints[2] + (hints[3] ? ' [unified]' : '');
  return { start, end, scrolled, hasSendHints: Boolean(hints[1]), shortcuts };
}

// `box` finds the rows of the input, `first` is what precedes its text on the first row and `next`
// on the others, and `placeholder` is what the CLI writes in an empty input.
const READERS = {
  claude: { box: scrollingBox(ruledBox(/^❯(?:[ \u00a0]|$)/u, /^─{10,}(?: @\S+ ─+)?$/u)), scrolls: true, notices: true, first: 2, next: '  ', placeholder: /^Try ".*"$/u },
  codex: { box: rows => codexRuled(rows) ?? codexOpen(rows), first: 2, next: '  ', placeholder: /^Ask Codex to do anything$/u },
  muse: { box: ruledBox(/^❯(?: |$)/u, VOICE_RULE), first: 2, next: '  ' },
  agy: { box: ruledBox(/^>(?: |$)/u, RULE), first: 2, next: '  ', placeholder: /^[A-Z][\w-]* mode: .*\(shift\+tab to cycle\)$/u },
  grok: { box: grokBox, scrolls: true, first: 6, next: '  │   ' },
  kiro: { box: kiroBox, first: 2, next: '  ', placeholder: /^ask a question,? or describe a task\b/iu },
  cursor: { box: openBox(/^ {2}→(?: |$)/u), first: 4, next: '    ', placeholder: /^(?:Add a follow-up|Plan, search, build anything)$/u },
  // Its screen reads as working while a draft stands in the input.
  aider: { box: aiderBox, first: 2, next: '', draftReadsWorking: true },
  opencode: { box: opencodeBox, first: 2, next: '┃ ', placeholder: /^Ask anything, \/ for commands, @ for context…$/u },
};

/** Whether this terminal agent's input can be read, as its fixtures prove. */
export const hasInputReader = agentCli => Object.hasOwn(READERS, agentCli);

/** Whether a draft in the input makes this agent's screen read as working. */
export const draftReadsWorking = agentCli => hasInputReader(agentCli) && READERS[agentCli].draftReadsWorking === true;

/** Whether this agent's input shows only the end of a long draft. Such a draft must be read back while it is typed. */
export const scrollsDraft = agentCli => hasInputReader(agentCli) && READERS[agentCli].scrolls === true;

/** Whether this agent keeps the row right above its input box for its own short notices, which come and go. */
export const hasNoticeRow = agentCli => hasInputReader(agentCli) && READERS[agentCli].notices === true;

// Escape sequences as `tmux capture-pane -e` writes them: SGR, OSC 8 links and the charset shifts.
const ESCAPES = /\x1b\[([\d;:]*)m|\x1b\][^\x07\x1b]*(?:\x1b\\|\x07)|[\x0e\x0f]/g;

function faintAfter(codes, faint) {
  const parts = codes.split(';');
  let current = faint;
  for (let index = 0; index < parts.length; index += 1) {
    const code = parts[index];
    if (code === '' || code === '0' || code === '22') current = false;
    else if (code === '2') current = true;
    // A colour takes its own numbers with it: the 2 of `38;2;r;g;b` is not faint.
    else if (['38', '48', '58'].includes(code)) index += parts[index + 1] === '5' ? 2 : parts[index + 1] === '2' ? 4 : 0;
  }
  return current;
}

/** Which characters of each row are drawn faint. A style lasts until it is changed, across rows too. */
function faintRows(styled) {
  let faint = false;
  return styled.split('\n').map(row => {
    let text = '';
    const marks = [];
    const add = part => { text += part; for (let index = 0; index < part.length; index += 1) marks.push(faint); };
    let from = 0;
    for (const match of row.matchAll(ESCAPES)) {
      add(row.slice(from, match.index));
      from = match.index + match[0].length;
      if (match[1] !== undefined) faint = faintAfter(match[1], faint);
    }
    add(row.slice(from));
    return { text: text.trimEnd(), marks };
  });
}

/** True when every row's text is faint, except the cell the cursor covers, which is drawn inverse. */
function isGhostText(rows, styled, { start, end }, reader) {
  const drawn = faintRows(styled);
  let seen = 0;
  for (let row = start; row < end; row += 1) {
    if (drawn[row]?.text !== rows[row]) return false;
    const from = row === start ? reader.first : reader.next.length;
    for (let at = from; at < rows[row].length; at += 1) {
      if (/\s/u.test(rows[row][at]) || (row === start && at === from)) continue;
      if (!drawn[row].marks[at]) return false;
      seen += 1;
    }
  }
  return seen > 0;
}

const ZERO_WIDTH = /[\p{Mn}\p{Me}\p{Cf}]/u;
const HALF_WIDTH = /[\uff61-\uffdc\u{1f1e6}-\u{1f1ff}]/u;
const DOUBLE_WIDTH = /[\p{Emoji_Presentation}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\u3000-\u303e\uff01-\uff60\uffe0-\uffe6]/u;

/** How many cells a terminal draws this text in. A wrong count only means that a draft is not proved. */
export function cellsOf(text) {
  let cells = 0;
  let previous = '';
  for (const char of text) {
    // What a joiner attaches, and a skin tone, are drawn in the cells of the emoji before them.
    const attached = previous === '\u200d' || (/\p{Emoji_Modifier}/u.test(char) && previous !== '');
    if (!attached && !ZERO_WIDTH.test(char)) cells += !HALF_WIDTH.test(char) && DOUBLE_WIDTH.test(char) ? 2 : 1;
    previous = char;
  }
  return cells;
}

const UNREADABLE = Object.freeze({ input: Object.freeze({ kind: 'unreadable' }), around: null });

const OPENCODE_BORDER = /^( {2,})╹▀{10,}/u;
// Once docked, the usage counters can displace the agents shortcut.
// Keep the entire status in around.below so changes still block delivery.
const OPENCODE_USAGE = / {2,}\d+(?:\.\d+)?[KM]? \((?:100|\d{1,2})%\) · \$\d+\.\d{2} · (?:100|\d{1,2}(?:\.\d)?)% cache  ctrl\+p commands$/u;
const OPENCODE_HINT = /^Ask anything… "[^"]+"$/u;

// Full OpenCode centers its welcome card, then docks the input alongside the
// conversation. The bottom rule measures the card, including the shortcut row.
function fullOpenCodeInput(screen, bottom, styled, cursorRow, cursorColumn) {
  const rows = screen.map(row => row.replace(/\r/g, '').replace(/ +$/, ''));
  const [rule, indent] = rows[bottom].match(OPENCODE_BORDER);
  const home = indent.length > 2;
  const bar = indent + '┃';
  const prefix = bar + '  ';
  const end = bottom - 2;
  if (end < 2 || bottom + 1 >= rows.length) return UNREADABLE;

  // Keep the fixed sidebar in the comparison even where the input grows over
  // its rows. Never split a draft at an uncertain column or across the gutter.
  const sidebar = [];
  if (!home) {
    for (let i = 1; i < rows.length; i += 1) {
      if (cellsOf(rows[i]) <= rule.length) continue;
      const main = rows[i].slice(0, rule.length);
      const side = rows[i].slice(rule.length);
      if (cellsOf(main) !== rule.length || !side.startsWith('    ')) return UNREADABLE;
      sidebar.push(i + side);
      rows[i] = main.replace(/ +$/, '');
    }
  }
  const footer = rows[bottom + 1];
  const idle = footer.endsWith('shift+tab agents  ctrl+p commands') || (!home && OPENCODE_USAGE.test(footer));
  if (rows[bottom] !== rule || cellsOf(footer) !== rule.length
      || !idle || /\besc interrupt\b/u.test(footer)
      || !rows[end + 1].startsWith(prefix) || !/^(?:Build|Plan) · \S/u.test(rows[end + 1].slice(prefix.length))
      || rows[end] !== bar) return UNREADABLE;

  let top = end;
  while (top > 0 && rows[top - 1].startsWith(bar)) top -= 1;
  const start = top + 1;
  if (rows[top] !== bar || start >= end) return UNREADABLE;
  const input = rows.slice(start, end);
  if (input.some(row => (row !== bar && !row.startsWith(prefix)) || cellsOf(row) > rule.length)) return UNREADABLE;
  const text = input.map(row => row.slice(prefix.length)).join('\n');
  const around = {
    above: rows.slice(0, start),
    below: [...rows.slice(end).filter(Boolean), ...sidebar],
    free: rows.length - 1 - rows.findLastIndex(row => row !== ''),
  };
  const atStart = cursorRow === start && cursorColumn === prefix.length;
  if (atStart && input.length === 1) {
    // A typed copy with the cursor moved Home looks identical in plain text.
    // OpenCode changes foreground colour just for the example, then restores it.
    const drawn = styled.split('\n')[start];
    const example = home && OPENCODE_HINT.test(text) && drawn?.replace(ESCAPES, '').trimEnd() === input[0]
      && drawn.match(/\x1b\[38;[\d;]+m(Ask anything… "[^"]+")\x1b\[38;[\d;]+m/u)?.[1] === text;
    if (example || (!home && text === '')) return { input: { kind: 'empty' }, around };
  }
  if (!text.trim() || COLLAPSED_PASTE.test(text)) return UNREADABLE;
  const cursor = draftCursor(cursorRow, cursorColumn, end, cellsOf(input.at(-1)));
  return { input: { kind: 'draft', text, ...cursor }, around };
}

/**
 * The rows of a screen without what its CLI itself wrote into an empty input: a placeholder, or a
 * suggestion for the next prompt. Nobody typed that, and in plain text it reads like a draft.
 */
export function withoutSuggestion(agentCli, screen) {
  if (agentCli === 'grok' || readInput(agentCli, screen).input.kind !== 'empty') return screen.rows;
  if (agentCli === 'opencode' && screen.cursorColumn > 2) {
    const { rows, cursorRow, cursorColumn } = screen;
    if (!OPENCODE_HINT.test(rows[cursorRow].slice(cursorColumn).trimEnd())) return rows;
    return rows.map((row, i) => i === cursorRow ? row.slice(0, cursorColumn).trimEnd() : row);
  }
  const reader = READERS[agentCli];
  const { start, end } = reader.box(screen.rows.map(row => row.replace(/\r/g, '').trimEnd()));
  return screen.rows.map((row, index) => (index === start ? row.slice(0, reader.first).trimEnd() : index > start && index < end ? '' : row));
}

// tmux omits trailing spaces. Keep the signed displacement in terminal
// cells only on the last row. A different row cannot prove hidden spaces.
function draftCursor(row, column, end, endColumn) {
  if (row !== end - 1) return { cursorAtEnd: false };
  if (column === endColumn) return { cursorAtEnd: true };
  return { cursorAtEnd: false, cursorDelta: column - endColumn };
}

/**
 * `{ input, around }` of a visible screen. `input` is `{ kind: 'empty' }`, `{ kind: 'draft', text, cursorAtEnd }`
 * with one line per row. A Codex draft also has `cursorWrapped: true` when only the cursor is on the last row.
 * A scrolling input has `{ kind: 'scrolled', text, cursorAtEnd }` with the last rows of a longer draft, or
 * `{ kind: 'unreadable' }`. `around` has every row above it and the rows
 * below it that are not blank, and `free` counts the blank rows that end the screen. Captured rows have lost the spaces at their end, so `cursorAtEnd` says
 * whether the cursor stands right behind the last character that can be seen: past it, more was typed.
 * An input is empty only with the cursor at its start: words like the placeholder can also be typed.
 */
export function readInput(agentCli, { rows: screen, styled, cursorRow, cursorColumn }) {
  if (!hasInputReader(agentCli)) return UNREADABLE;
  const reader = READERS[agentCli];
  const rows = screen.map(row => row.replace(/\r/g, '').trimEnd());
  if (agentCli === 'opencode') {
    const bottom = lastRow(rows, OPENCODE_BORDER);
    if (bottom !== -1) return fullOpenCodeInput(screen, bottom, styled, cursorRow, cursorColumn);
  }
  const box = reader.box(rows);
  if (box === null) return UNREADABLE;
  const { start, end, needsPlaceholder = false, scrolled = false } = box;
  const text = [];
  const hiddenMarker = scrolled && agentCli !== 'grok';
  for (let row = start; row < end; row += 1) {
    if ((row > start || hiddenMarker) && rows[row] !== '' && rows[row] !== reader.next.trimEnd() && !rows[row].startsWith(reader.next)) return UNREADABLE;
    // Only plain spaces are lost at the end of a captured row. The last row's end is for the cursor to prove.
    const drawn = row === end - 1 ? rows[row] : screen[row].replace(/\r/g, '').replace(/ +$/, '');
    const content = drawn.slice(row === start && !scrolled ? reader.first : reader.next.length);
    text.push(agentCli === 'grok' ? content.slice(0, scrolled ? -3 : -1).replace(/ +$/, '') : content);
  }
  const shown = rows => rows.filter(row => row.trim() !== '');
  // The count in the rule of a scrolled box is not part of what stands around it.
  const above = hiddenMarker ? [...rows.slice(0, start - 1), '─'.repeat(rows[start - 1].length)] : rows.slice(0, start);
  const below = agentCli === 'grok' ? [rows[end], box.shortcuts] : shown(rows.slice(end));
  const around = { above, below, free: rows.length - 1 - rows.findLastIndex(row => row !== '') };
  const atStart = !scrolled && cursorRow === start && cursorColumn === reader.first;
  if (text.every(row => (agentCli === 'grok' ? row : row.trim()) === '')) {
    return atStart && text.length === 1 && !needsPlaceholder && !box.hasSendHints ? { input: { kind: 'empty' }, around } : UNREADABLE;
  }
  if (agentCli !== 'grok' && atStart && ((text.length === 1 && reader.placeholder?.test(text[0])) || isGhostText(rows, styled, box, reader))) return { input: { kind: 'empty' }, around };
  const draft = text.join('\n');
  if (COLLAPSED_PASTE.test(draft)) return UNREADABLE;
  const endColumn = (text.length === 1 ? reader.first : reader.next.length) + cellsOf(text.at(-1));
  const cursor = draftCursor(cursorRow, cursorColumn, end, endColumn);
  const input = { kind: scrolled ? 'scrolled' : 'draft', text: draft, ...cursor };
  // Codex reserves one right margin cell. Filling the remaining cells pushes
  // just the cursor to the next row. A typed newline adds another blank row.
  if (agentCli === 'codex' && !needsPlaceholder && cursor.cursorAtEnd && text.length > 1 && text.at(-1) === ''
      && rows[start - 1] === rows[end] && cellsOf(text.at(-2)) + reader.next.length + 1 === rows[end].length) {
    input.cursorWrapped = true;
  }
  return { input, around };
}

const leadingSpaces = text => text.length - text.replace(/^ +/, '').length;

/**
 * Whether the rows of a draft are exactly this line, wrapped: a break may stand for plain spaces of
 * the line and nothing else, and what is drawn must be the line's own characters, any other kind of
 * space included. Spaces typed after the line do not show here: see `cursorAtEnd`.
 */
function matchRows(draft, line) {
  let matched = 0;
  for (const [index, row] of draft.split('\n').entries()) {
    if (row.trim() === '') return { matched, conflict: true };
    if (index > 0) {
      const hidden = leadingSpaces(line.slice(matched)) - leadingSpaces(row);
      if (hidden < 0) return { matched, conflict: true };
      matched += hidden;
    }
    for (let i = 0; i < row.length; i += 1) {
      if (row[i] !== line[matched]) return { matched, conflict: true };
      matched += 1;
    }
  }
  return { matched, conflict: false };
}

export function draftShows(draft, line) {
  const { matched, conflict } = matchRows(draft, line);
  return !conflict && matched === line.length;
}

/** Where in the line the rows of a draft start, when they show it from there to its end; otherwise -1. */
function startOf(draft, line) {
  for (let from = line.length - 1; from >= 0; from -= 1) if (draftShows(draft, line.slice(from))) return from;
  return -1;
}

// Keep the physical row in input.text for the scroll check. Only comparisons
// of the typed characters omit the row occupied by the cursor alone.
const draftText = input => input.cursorWrapped ? input.text.slice(0, -1) : input.text;

/**
 * Whether the input shows exactly this line, with the cursor at its end. `shown` is how much of the
 * line was seen this way before: what has scrolled out of sight since must be part of that.
 */
export function showsLine(input, line, shown) {
  if (input.kind === 'draft') return input.cursorAtEnd && draftShows(draftText(input), line);
  if (input.kind !== 'scrolled' || !input.cursorAtEnd) return false;
  const from = startOf(input.text, line);
  return from > 0 && from <= shown;
}

// A hidden space is evidence for one more read only. A complete line
// always needs the independently visible end cursor checked by showsLine.
export function draftProgress(input, line, shown = 0) {
  const scrolled = input?.kind === 'scrolled';
  if (!scrolled && input?.kind !== 'draft') return { matched: null, prefix: false };
  const gap = input.cursorAtEnd ? 0 : input.cursorDelta;
  // Claude hides whole rows as a piece arrives. Only try offsets inside
  // text that was already proved. This can never prove a completed line.
  const first = scrolled ? 1 : 0;
  for (let from = scrolled ? shown : 0; from >= first; from -= 1) {
    const result = matchRows(draftText(input), line.slice(from));
    const matched = from + result.matched;
    if (scrolled && (result.conflict || matched < shown)) continue;
    const cursorFits = input.cursorAtEnd || (gap > 0 && gap <= leadingSpaces(line.slice(matched)));
    return { matched, prefix: !result.conflict && cursorFits && matched >= shown && matched + gap < line.length };
  }
  return { matched: null, prefix: false };
}

export const showsPrefix = (input, line, shown = 0) => draftProgress(input, line, shown).prefix;

/**
 * Whether Codex is still catching up after a line was typed: a prefix of that line, or its placeholder
 * left on screen after the cursor has already moved. Neither is the finished draft.
 */
export function stillDrawing(agentCli, input, line) {
  if (showsPrefix(input, line)) return true;
  const placeholder = READERS[agentCli]?.placeholder;
  return input?.kind === 'draft' && placeholder?.test(input.text) === true && !showsLine(input, line, 0);
}

// Claude Code's box shows about half of the screen's height, and three rows on the smallest one.
const LEAST_ROWS = 3;
// What its prefix and its margin take from a row, or a little more.
const BESIDE_TEXT = 6;
/**
 * How many cells may be typed next into an input that scrolls, so that their first one stays in sight.
 * They take the rest of one row and then, as words are not parted, at worst two rows for the cells of one.
 */
export function cellsKeptInSight({ input, around, agentCli, screenColumns }) {
  // Nine Grok rows with two rails and a scrollbar. Reserve one partial row
  // and allow two rows per row of text for word wrapping.
  if (agentCli === 'grok') return Math.max(1, (screenColumns - 12) * 4);
  const rows = input.kind === 'empty' ? 1 : input.text.split('\n').length;
  return Math.max(1, Math.floor((Math.max(rows, LEAST_ROWS) - 2) * (around.above.at(-1).length - BESIDE_TEXT) / 2));
}
