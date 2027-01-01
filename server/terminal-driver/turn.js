// What one turn does, decided without touching a terminal, a store or a clock.
import { DRIVER_PAUSES } from '../../shared/driver-attention.mjs';
import { DRIVER_LIMITS, DRIVER_TIMING } from '../../shared/terminal-driver.mjs';
import { cellsOf, draftProgress, draftReadsWorking, draftShows, hasNoticeRow, showsLine, showsPrefix, stillDrawing } from './input-readers.js';
import { isReadyForInput, sameScreen, stableRows, whoHasPane } from './stop-detector.js';

// How a driver closes for good: `{ reason, message }`, as the store's `stop` takes it.
export const sessionEnded = () => ({ reason: 'session_ended', message: "The terminal ended, changed or left the driver's control." });
export const inputUnconfirmed = () => ({ reason: 'driver_failed', message: DRIVER_PAUSES.unconfirmed });
export const stateUnverified = () => ({ reason: 'driver_failed', message: DRIVER_PAUSES.unreadable });

// What keeps a driver from going on until its owner has looked: `{ effect: 'ask', message, reason, input, provenByWork }`,
// the first four as the store's `ask` takes them. The driver stays on. `input` is what becomes of a prompt still
// pending. `provenByWork` marks a doubt that ends when the agent is seen at work; all else only the owner can answer.
const asking = (message, reason, input = null) => ({ effect: 'ask', message, reason, input, provenByWork: false });
const doubting = (...question) => ({ ...asking(...question), provenByWork: true });
export const askAboutInput = () => doubting(inputUnconfirmed().message, 'The prompt may still stand in the terminal', 'unconfirmed');

// Only these checks precede Enter. A failed write, restart or lost confirmation
// leaves delivery uncertain and must keep the general question above.
const DRAFT_REASONS = new Map([
  ['stop', 'The terminal changed before the driver could type this prompt. The driver left the input untouched.'],
  ['reading', 'The driver could not read the terminal, so it paused before pressing Enter.'],
  ['pane', 'The driver could no longer verify the active agent, so it paused before pressing Enter.'],
  ['state', 'The terminal was no longer ready for input, so the driver paused before pressing Enter.'],
  ['input', 'The driver could not verify the draft against the prompt, so it paused before pressing Enter.'],
  ['owner', 'The owner used the terminal while the driver was typing, so it paused before pressing Enter.'],
  ['above', 'The text above the input changed, so the driver paused before pressing Enter.'],
  ['below', 'The text below the input changed, so the driver paused before pressing Enter.'],
]);

export function askAboutDraft(by) {
  if (!DRAFT_REASONS.has(by)) throw new Error('terminal driver draft check: expected a known check');
  return { ...askAboutInput(), reason: DRAFT_REASONS.get(by) };
}

export const askAboutReading = () => doubting(stateUnverified().message, 'The terminal could not be read');
export const askAboutDecision = message => asking(message, 'There is no decision to go on with');
export const askAboutChanges = () => asking(DRIVER_PAUSES.changing, 'No decision fitted the terminal any more');

/** The question that takes the place of a decision, or null when the agent may be asked. */
export function beforeDecision({ promptsSent, promptCap }) {
  return promptsSent < promptCap ? null
    : asking(DRIVER_PAUSES.limit(promptCap), 'The prompt limit is reached');
}

const comparable = prompt => prompt.trim().replace(/\s+/gu, ' ').toLowerCase();

/**
 * What a valid decision does, given how the stop it was made for compares with the terminal now
 * (`same`, `changed` or `gone`): `{ effect: 'discard' | 'reserve' | 'ask' | 'stop', ... }` with the
 * arguments of the store's method of that name. `ownerActed` says whether the owner sent something
 * after the last question.
 */
export function resolveDecision({ driver, turns, decision, stop, ownerActed }) {
  const { lastSeq } = driver;
  if (typeof ownerActed !== 'boolean') throw new Error('terminal driver turn field ownerActed: must be true or false');
  if (stop === 'gone') return { effect: 'stop', ...sessionEnded() };
  if (stop === 'changed') return { effect: 'discard', lastSeq };
  if (stop !== 'same') throw new Error('terminal driver turn field stop: must be same, changed or gone');
  const { action, reason } = decision;
  if (action === 'ask_owner') return asking(decision.message, reason);
  if (action === 'done') return { effect: 'stop', reason: 'end_state_reached', message: decision.message, closing: { lastSeq, reason } };
  if (action !== 'prompt') throw new Error('terminal driver turn field action: must be a known action');
  // Once the owner spoke after a question, the same prompt can make sense again.
  const last = ownerActed && turns.at(-1)?.action === 'ask_owner' ? undefined : turns.findLast(turn => turn.action === 'prompt');
  if (last !== undefined && comparable(last.prompt) === comparable(decision.prompt)) return asking(DRIVER_PAUSES.repeated, reason);
  return { effect: 'reserve', lastSeq, prompt: decision.prompt, reason };
}

const sameRows = (some, others) => some.length === others.length && some.every((row, index) => row === others[index]);

// Some CLIs leave up to two rows free at the end of a screen that is full.
const FREE_WHEN_FULL = 2;

// Claude Code can open a panel beside the conversation, for example with a plan. A divider sets it apart in
// every row down to the line that starts the input, which is the last row above it.
const DIVIDER = '│';
function panelColumn(above) {
  const rows = above.slice(0, -1);
  if (rows.length === 0) return -1;
  for (let column = rows[0].indexOf(DIVIDER); column !== -1; column = rows[0].indexOf(DIVIDER, column + 1)) {
    if (rows.every(row => row[column] === DIVIDER)) return column;
  }
  return -1;
}
const withoutPanel = (above, column) => above.map((row, index) => (index === above.length - 1 ? row : row.slice(0, column).trimEnd()));
const panelRows = (above, column) => above.slice(0, -1).map(row => row.slice(column + 1).trim());

const HIDDEN = /^(?:↑ \d+ more)?(?: · )?(?:↓ \d+ more)?$/;
const button = row => /^\[ [^\]]+ \]/.exec(row ?? '')?.[0];
/**
 * Whether a panel shows the rows from before, or fewer of them. It stays at the top while the conversation
 * moves up. Only the row that counts what is hidden, and the footer below a blank row, change with the input;
 * a button in that footer stays the same.
 */
function showsLess(before, after) {
  const parts = rows => {
    const last = rows.findLastIndex(row => row !== '');
    const footer = last > 0 && rows[last - 1] === '' ? last : rows.length;
    return { name: button(rows[footer]), shown: rows.slice(0, footer).filter(row => !HIDDEN.test(row)) };
  };
  const [had, has] = [parts(before), parts(after)];
  return had.name === has.name && has.shown.length <= had.shown.length && has.shown.every((row, index) => row === had.shown[index]);
}

/**
 * Whether the rows above the input are the ones from before. An input that grew by `grown` rows takes
 * as many from above: free rows, or on a full screen the first ones. Claude Code may also blank the row
 * that is then the first. Blank rows say nothing, so only the others are compared, in their order, and
 * neither does `noticeRow`, the row a CLI keeps for its notices right above the line that starts the input.
 */
function onlyMoved(before, after, grown, noticeRow) {
  const column = panelColumn(before.above);
  if (column !== panelColumn(after.above)) return false;
  if (column !== -1) {
    return showsLess(panelRows(before.above, column), panelRows(after.above, column))
      && onlyMoved({ ...before, above: withoutPanel(before.above, column) }, { ...after, above: withoutPanel(after.above, column) }, grown, noticeRow);
  }
  if (before.above.length - after.above.length > grown) return false;
  const text = above => above.flatMap((row, index) => (row === '' || (noticeRow && index === above.length - 2) ? [] : [{ row, index }]));
  const [had, has] = [text(before.above), text(after.above)];
  const lost = had.length - has.length;
  if (lost < 0 || !sameRows(had.slice(lost).map(({ row }) => row), has.map(({ row }) => row))) return false;
  return lost === 0 || (grown > 0 && before.free <= FREE_WHEN_FULL && had[lost - 1].index <= grown);
}

// The hints that CLIs draw below an empty input and take away while something stands in it.
const HINT = /(?:^| · )(?:← (?:for|\d+) agents?|\? for shortcuts)(?= · | {2,}|$)/gu;
const withoutHints = row => row.trim().replace(HINT, '').replace(/^ · /u, '').trim();

/** Whether the rows below the input are the ones from before, except for known hints that went. */
function onlyHintsWent(before, after, agentCli) {
  let next = 0;
  for (const row of before) {
    const rest = withoutHints(row);
    const mode = agentCli === 'claude' && rest.startsWith('⏵⏵ ') ? rest.replace(/ · ↓ to manage$/u, '') : rest;
    if (next < after.length && (after[next] === row || (rest !== '' && [rest, mode].includes(after[next].trim())))) next += 1;
    else if (rest !== '') return false;
  }
  return next === after.length;
}

// A wrapped draft can push the tail of Claude's idle teammate list off a short screen.
// Only the clock, context gauge and shortcut text are cosmetic. Preserve the mode,
// project, task counts, visible teammates and any other output below the box.
function claudeFooter(rows) {
  return rows.map(row => row.startsWith('  ⏵⏵ ')
    ? row.replace(/ \(shift\+tab to cycle\)(?= · |$)/u, '')
    : row.replace(/ \| ctx: (?:100|[1-9]?\d)% used$/u, ' | ctx: <usage>'));
}

// In a narrow Antigravity pane the shortcut hint competes for the
// model's space. Accept only the right-aligned expansion of the same mode,
// never replacement of an already visible model, warning or extra row.
function revealedAgyModel(before, after, was, now) {
  const width = before.screenColumns;
  if (before.agentCli !== 'agy' || after.screenColumns !== width || after.screenRows !== before.screenRows
      || was.length !== 2 || now.length !== 2 || was[0] !== now[0] || was[0] !== '─'.repeat(width)
      || was[1].length !== width || now[1].length !== width) return false;
  const mode = was[1].match(/^\? for shortcuts {2,}((?:auto|yolo|plan|ask) · Orchestrator)$/u)?.[1];
  const expanded = now[1].trimStart();
  return Boolean(mode) && expanded.startsWith(mode + ' · ')
    && /^ · Gemini (?:Neon|3\.8 Flash) · (?:low|medium|high)$/u.test(expanded.slice(mode.length))
    && '? for shortcuts  '.length + expanded.length > width;
}

function sameFooter(before, after, line, echo, context, grown, shown) {
  const was = stableRows(before, before.around.below);
  const now = stableRows(after, after.around.below);
  if (onlyHintsWent(was, now, before.agentCli) || revealedAgyModel(before, after, was, now)) return true;
  // On the welcome screen Grok can move the build label from its card
  // into padding beside the workspace. Keep the version, workspace and mode pinned.
  if (before.agentCli === 'grok' && was.length === 2 && now.length === 2 && was[0] === now[0]) {
    const build = now[1].match(/Grok Build  (\d+\.\d+\.\d+) (?=\[unified\]$)/u);
    if (build && now[1].replace(build[0], ' '.repeat(build[0].length)) === was[1]
        && grokWelcomeGone(before, after.around.above, build[1])) return true;
  }
  // Only the live typing loop can prove the hidden prefix. Never infer it from
  // a matching suffix alone, or use this exception for a changed conversation.
  if (!echo || !settledClaudeDraft(echo, after, line, context, shown)) return false;
  return claudeFooterFits(before, after, was, now, grown);
}

function claudeFooterFits(before, after, was, now, grown) {
  const original = claudeFooter(was);
  const current = claudeFooter(now);
  // Measure from the original list. Even its heading can be off screen when
  // the draft reaches the last row available above the permission mode.
  const main = original.lastIndexOf('  ⏺ main');
  if (main > 0 && grown > 0 && original[main - 1].startsWith('  ⏵⏵ ')
      && original.slice(main + 1).every(row => row.startsWith('  ◯ '))) {
    const visibleMain = current.lastIndexOf('  ⏺ main');
    // The input reader omits blank rows. When main just slid off screen,
    // the separator already above it can occupy the very last row.
    const separator = visibleMain === -1 && after.around.free === 1
      && before.text.includes(`${was[main - 1]}\n\n  ⏺ main\n`);
    const visible = visibleMain === -1 ? 0 : current.length - visibleMain;
    const clipped = original.length - main - visible;
    if ((after.around.free === 0 || separator) && clipped > 0 && clipped <= grown) original.length -= clipped;
  }
  return onlyHintsWent(original, current, 'claude');
}

// A piece neither starts nor ends with a space, does not begin like a command, which the runtime
// refuses to type, and never parts the two units of one character.
const partsWell = (line, at) => at === line.length || !/\s/.test(line[at - 1]) && !/[\s/!\uDC00-\uDFFF]/.test(line[at]);
/**
 * The part of the line that is typed next, of at most this many cells. A line is typed in pieces so
 * that a CLI does not take it for pasted text, and so that each one can be read back where it scrolls.
 */
export function nextPiece(line, from, cells) {
  const most = Math.min(cells, DRIVER_LIMITS.typedPiece);
  for (let to = Math.min(from + most, line.length); to > from; to -= 1) {
    if (partsWell(line, to) && cellsOf(line.slice(from, to)) <= most) return line.slice(from, to);
  }
  // There is no safe way to start the next piece within this limit.
  return null;
}

const WORK = ['agent_working', 'agent_delegated'];
/** Whether the driven agent is seen at work, not only a draft that its CLI draws as work. */
export const isAtWork = (observation, context) => whoHasPane(observation, context) === 'agent' && WORK.includes(observation.executionReason)
  && !(draftReadsWorking(observation.agentCli) && observation.input.kind === 'draft');

// What a terminal sends for pasted text. The line breaks in it submit nothing.
const PASTED = /\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)/g;
/** Whether these keys submit what stands in the input. Escape before Enter only breaks the line. */
export const submits = data => /(?:^|[^\x1b])\r/.test(data.replace(PASTED, ''));

/**
 * Whether the driver may go on from its question at this reading: `owner`, `work` or null. An agent can
 * start by itself, for example when a background task of it ends, so its work alone answers nothing but
 * the doubt whether a prompt arrived or the terminal can be read, and not while text is left in the input.
 */
export function answeredBy(observation, { ownerActed, provenByWork, context }) {
  if (!isAtWork(observation, context)) return null;
  if (ownerActed) return 'owner';
  return provenByWork && !['draft', 'scrolled'].includes(observation.input.kind) ? 'work' : null;
}

/** Whether this reading's working status is only the driver's own line standing in the input. */
const isOwnDraft = (observation, line) => draftReadsWorking(observation.agentCli) && observation.input.kind === 'draft' && draftShows(observation.input.text, line);

// A conversation redraw requires the full visible draft. For the footer alone,
// the caller can supply how much of a scrolling draft was already read back.
export function settledClaudeDraft(echo, after, line, context, shown = 0) {
  const scrolled = shown === line.length && after.input.kind === 'scrolled';
  const kind = scrolled ? 'scrolled' : 'draft';
  return [echo, after].every(view => view.agentCli === 'claude' && whoHasPane(view, context) === 'agent'
    && isReadyForInput(view) && view.input.kind === kind && showsLine(view.input, line, scrolled ? shown : 0))
    && sameScreen(echo, after);
}

// Claude can rewrap the conversation or scroll more than the draft grew. Verify the
// visible text against the original conversation, keeping the most recent output.
function redrawnConversation(before, after) {
  if (panelColumn(before) !== -1 || panelColumn(after) !== -1 || before.at(-1) !== after.at(-1)) return false;
  // Exclude Claude's notice slot and the rule above the input, just as in onlyMoved.
  const conversation = rows => rows.slice(0, -2).map(row => row.trim()).filter(Boolean);
  const was = conversation(before);
  const now = conversation(after).join(' ');
  // Scrolling can remove whole rows from the top, never part of a sentence on one row.
  let start = was.length;
  let length = 0;
  while (start > 0 && length < now.length) {
    start -= 1;
    length += was[start].length + (length === 0 ? 0 : 1);
  }
  return now !== '' && was.slice(start).join(' ') === now;
}

// A changed mode, output or actor in a scrolling editor
// must veto the next piece even if the change would later disappear.
// A shrinking idle list is provisional. Only sameFooter can prove how
// much clipping the completed, settled draft actually accounts for.
export function doubtAboutPiece({ before, latest, after, context, line, shown }) {
  if (whoHasPane(after, context) !== 'agent' || after.agentCli !== before.agentCli
      || after.foregroundCommand !== before.foregroundCommand) return 'pane';
  if (!isReadyForInput(after)) return 'state';
  if (sameScreen(latest, after)) return 'prefix';
  if (before.agentCli === 'grok') return doubtAboutTyped({ before, after, context, line, shown });
  const proved = showsLine(after.input, line, shown);
  if (!proved && !showsPrefix(after.input, line, shown)) return 'input';
  const grown = after.input.text.split('\n').length - 1;
  if (!onlyMoved(before.around, after.around, grown, true)
      && !redrawnConversation(before.around.above, after.around.above)) return 'above';
  const was = stableRows(before, before.around.below);
  const now = stableRows(after, after.around.below);
  if (!claudeFooterFits(before, after, was, now, Infinity)) return 'below';
  return proved ? null : 'prefix';
}

// Grok hides its centered welcome card during editing. Account for
// exactly that card, keeping the header, hooks, tip and input rule intact.
function grokWelcomeGone(before, now, version = null) {
  if (!/ ▾  (?:Local|Worktree) ▾ /u.test(before.around.below.at(-1))) return false;
  const rows = before.around.above.filter(Boolean);
  const start = rows.findIndex(row => /^ *╭(?:─{112}|─{118})╮$/u.test(row));
  if (start < 0) return false;
  const card = rows.slice(start, start + 14).map(row => row.trimStart());
  const width = card[0].length;
  if (card[13] !== '╰' + '─'.repeat(width - 2) + '╯') return false;
  const body = card.slice(1, -1);
  if (!body.every(row => row.length === width && row.startsWith('│') && row.endsWith('│'))) return false;
  const labels = body.map(row => row.slice(1, -1).trim().replace(/^[⠀-⣿]+ */u, '').replace(/ +/g, ' '));
  return /^Grok Build \d+\.\d+\.\d+$/u.test(labels[1])
    && (version === null || labels[1] === `Grok Build ${version}`)
    && sameRows(labels, ['', labels[1], '', 'Welcome to the new Grok Build!',
      'Check out all the new features in /changelog or https://docs.grok.com/build/whats-new', '',
      'Resume session ctrl+r', 'New project ctrl+t', 'New worktree ctrl+w', 'Changelog', 'Quit ctrl+q', ''])
    && sameRows(rows.toSpliced(start, 14), now.filter(Boolean));
}

// Grok keeps its project and context gauge fixed while the conversation scrolls
// underneath. Only the rows displaced by wrapping may leave the visible transcript.
function grokAbove(before, after, grown) {
  if (before.screenRows !== after.screenRows || before.screenColumns !== after.screenColumns) return false;
  const was = before.around.above;
  const now = after.around.above;
  const header = was[0] === '' ? 1 : 0;
  if (!was[header]?.startsWith('  [Sidebar] ')) {
    return onlyMoved(before.around, after.around, grown, false)
      || (was[header]?.startsWith('  ⎇ ') && grokWelcomeGone(before, now));
  }
  const start = header + 2;
  if (!sameRows(was.slice(0, start), now.slice(0, start)) || was.length - now.length > grown) return false;
  if (sameRows(was.filter(Boolean), now.filter(Boolean)) || grokWelcomeGone(before, now)) return true;
  if (grown <= 0 || before.around.free > FREE_WHEN_FULL || was[start - 1] !== '') return false;

  // Older history scrolls first. Once the latest timestamped request reaches
  // the top it stays pinned and only the remaining displacement comes from
  // the answer. Never search for an earlier request that happens to match.
  const latest = was.findLastIndex(row => /^     ❯ \S.* {2,}\d{1,2}:\d{2} [AP]M$/u.test(row));
  const pin = latest > start && was[latest - 1] === '' ? latest - 1 : -1;
  const history = pin - start;
  let reply = start;
  if (pin >= start && history < grown) {
    const request = was.slice(pin);
    let length = 2;
    while (/^       \S/u.test(request[length])) length += 1;
    if (request[length] !== '') return false;
    reply += length + 1;
    // Some layouts omit the indicator slot. Only a normal answer at the
    // five-space margin may start immediately after the single blank.
    if (!sameRows(request.slice(0, length + 1), now.slice(start, reply))) return false;
    const indicator = request[length + 1];
    const arrow = ' '.repeat(Math.floor(before.screenColumns / 2)) + '▲';
    if (indicator === '' || indicator === arrow) {
      // The visible answer can first overflow when the editor grows. Only the
      // previously blank slot may reveal ▲, with the exact displacement below.
      if (now[reply] !== indicator && !(indicator === '' && now[reply] === arrow)) return false;
      reply += 1;
    } else if (!/^     [^\s▲❯]/u.test(indicator)) return false;
  }
  return now.slice(reply, -1).some(Boolean) && sameRows(was.slice(reply + grown), now.slice(reply));
}

// A wrapped first prompt can take the space reserved for the centered Codex
// logo. Match the entire drawing, including its internal spacing, so a missing
// line of output or even another drawing still vetoes Enter.
const CODEX_LOGO = [
  '           ⣀⣤⣤⣤⣀⣀',
  '        ⣠⣶⣿⣿⣿⣿⣿⣿⣿⣿⣦⣤⣤⣤⣤⣤⣤⡀',
  '      ⢀⣾⣿⣿⠿⠋⠉⠉⢉⣭⣿⣿⣿⣿⣿⠿⣿⣿⣿⣿⣷⣄',
  '     ⣀⣾⣿⣿⠃ ⣀⣴⣾⣿⣿⡿⠟⠋ ⣀⡀ ⠈⠙⢿⣿⣿⣧',
  '  ⣀⣶⣿⣿⣿⣿⡇ ⢸⣿⣿⡿⠛⠉⢀⣠⣴⣿⣿⣿⣷⣦⣀⠈⢻⣿⣿⡇',
  ' ⣰⣿⣿⡿⢿⣿⣿⡇ ⢸⣿⣿⢀⣤⣶⣿⣿⣿⠟⠛⠻⣿⣿⣿⣿⣮⣿⣿⡷',
  '⢰⣿⣿⡟⠁⢸⣿⣿⡇ ⢸⣿⣿⣿⣿⠿⠿⣿⣿⣿⣦⣄⡀⠈⠛⠿⣿⣿⣿⣧⡀',
  '⣾⣿⣿⠃ ⢸⣿⣿⡇ ⢸⣿⣿⠋⠁  ⠈⠙⢻⣿⣿⣿⣶⣤⡀ ⠹⢿⣿⣷⡄',
  '⢸⣿⣿⣇ ⠸⣿⣿⣷⣦⣼⣿⣿      ⢸⣿⣿⠻⢿⣿⣿⡇ ⠘⣿⣿⣿',
  '⠈⢿⣿⣿⣦⡀⠈⠛⠿⣿⣿⣿⣿⣄⡀  ⢀⣠⣼⣿⣿  ⣿⣿⡇  ⣿⣿⣿⠇',
  '  ⢻⣿⣿⣿⣷⣦⣀⠈⠙⠻⣿⣿⣿⣶⣶⣿⣿⣿⣿⣿  ⣿⣿⡇ ⣠⣿⣿⣿',
  '  ⢸⣿⣿⡿⢿⣿⣿⣿⣦⣠⣴⣿⣿⣿⡿⠟⠋⢸⣿⣿  ⣿⣿⣷⣴⣿⣿⣿⠃',
  '  ⠘⣿⣿⣷ ⠈⠛⢿⣿⣿⣿⠿⠋⠉ ⣠⣴⣿⣿⣿  ⣿⣿⣿⣿⣿⠟⠁',
  '   ⠻⣿⣿⣿⣤⣀ ⠈⠉ ⢀⣤⣶⣿⣿⣿⠿⠟⠁ ⣰⣿⣿⡟⠋⠁',
  '    ⠈⠿⣿⣿⣿⣿⣶⣾⣿⣿⣿⣿⠟⠋⠁  ⣠⣼⣿⣿⡟',
  '       ⠙⠛⠛⠛⠻⠛⢿⣿⣿⣿⣿⣷⣾⣿⣿⣿⡿⠏',
  '              ⠈⠙⠛⠿⠿⠿⠿⠛⠉',
];

function codexLogoGone(was, now) {
  const start = was.findIndex(row => row.trimStart() === CODEX_LOGO[0].trimStart());
  if (start < 0) return false;
  const header = was.slice(0, start).filter(Boolean);
  if (!/^  >_ OpenAI Codex \(v\d+\.\d+\.\d+\)$/u.test(header[0]) || !/^     \S/u.test(header[1])
      || !(header.length === 2 || (header.length === 3 && header[2].startsWith('  permissions: ')))) return false;
  const offset = was[start].length - CODEX_LOGO[0].length;
  if (offset < 0 || !CODEX_LOGO.every((row, i) => was[start + i] === ' '.repeat(offset) + row)) return false;
  return sameRows(was.toSpliced(start, CODEX_LOGO.length).filter(Boolean), now.filter(Boolean));
}

// Codex can pin the request to row one while the answer scrolls under it.
// Typing can also hide the one-line tip just above the blank and input rule.
// That frees one row, so the draft displaces one fewer row of the answer.
function codexRedraw(before, after, grown) {
  if (before.agentCli !== 'codex' || before.screenRows !== after.screenRows
      || before.screenColumns !== after.screenColumns) return false;
  const was = before.around.above;
  const now = after.around.above;
  if (before.input.kind === 'empty' && grown > 0 && was.length - now.length <= grown && codexLogoGone(was, now)) return true;
  const tipGone = before.input.kind === 'empty' && /^  └ Tip: \S/u.test(was.at(-3))
    && was.at(-2) === '' && now.at(-2) === '' && /^─{10,}$/u.test(was.at(-1))
    && !/^  └ Tip: /u.test(now.at(-3));
  const prior = tipGone ? [...was.slice(0, -3), ...was.slice(-2)] : was;
  if (tipGone && prior.length <= now.length) return sameRows(prior.filter(Boolean), now.filter(Boolean));

  const scroll = grown - (tipGone ? 1 : 0);
  if (scroll <= 0 || before.around.free > FREE_WHEN_FULL) return false;
  const pinned = /^[›»] /u.test(prior[0]);
  if (!pinned && !tipGone) return false;
  if (pinned && prior[0] !== now[0]) return false;
  const start = pinned ? 1 : 0;
  return now.slice(start, -1).some(row => row !== '')
    && sameRows(prior.slice(start + scroll), now.slice(start));
}

/**
 * What keeps the pane from showing exactly the typed line and everything else as it was, or null when
 * Enter may be pressed. A 'prefix' permits another reading only while the CLI is drawing
 * the expected line and the rest of the screen still checks out.
 * `before` is the last reading before the line was typed, and `shown` how much of the line was read
 * back while it was typed: only that may be out of sight now.
 */
export function doubtAboutTyped({ before, after, previous = null, line, shown = 0, echo = null, context }) {
  if (whoHasPane(after, context) !== 'agent' || after.agentCli !== before.agentCli || after.foregroundCommand !== before.foregroundCommand) return 'pane';
  const prefix = after.agentCli === 'codex' ? stillDrawing('codex', after.input, line) : showsPrefix(after.input, line, shown);
  if (!isReadyForInput(after, isOwnDraft(after, line) || (draftReadsWorking(after.agentCli) && prefix))) return 'state';
  if (!prefix && !showsLine(after.input, line, shown)) return 'input';
  if (before.around === null) return 'above';
  const grown = after.input.text.split('\n').length - 1;
  const moved = before.agentCli === 'grok' ? grokAbove(before, after, grown)
    : onlyMoved(before.around, after.around, grown, hasNoticeRow(after.agentCli)) || codexRedraw(before, after, grown);
  if (!moved && !(echo !== null && settledClaudeDraft(echo, after, line, context)
    && redrawnConversation(before.around.above, after.around.above))) return 'above';
  if (!sameFooter(before, after, line, echo, context, grown, shown)) return 'below';
  // After the shortcut has disappeared the model and effort are visible
  // evidence. They must not change on a later frame of this same delivery.
  if (previous && before.agentCli === 'agy' && !onlyHintsWent(previous.around.below, after.around.below, 'agy')
      && !revealedAgyModel(previous, after, previous.around.below, after.around.below)) return 'below';
  return prefix ? 'prefix' : null;
}

/**
 * What differed between the reading before a line was typed and the one after it, for the log: whole numbers
 * only, never a row. The size of the pane, how many rows stand above the input, by how many rows the input
 * grew, and `differsAt`: counted up from the input, the first row of text that is not the one from before
 * (1 is the row right above the input), or null when every row that both readings show is the same. Blank
 * rows and a CLI's notice row say nothing and are passed over, as in `onlyMoved`; a panel is not set apart.
 * What a reading cannot say, because its input could not be read or holds no text, is null.
 */
export function whatDiffered({ before, after }) {
  const above = ({ around }) => (around === null ? null : around.above.length);
  const text = ({ around, agentCli }) => (around === null ? null
    : around.above.filter((row, index) => row !== '' && !(hasNoticeRow(agentCli) && index === around.above.length - 2)).reverse());
  const [was, now] = [text(before), text(after)];
  const differs = was === null || now === null ? -1 : was.slice(0, now.length).findIndex((row, index) => row !== now[index]);
  return {
    columnsBefore: before.screenColumns, columnsAfter: after.screenColumns, rowsBefore: before.screenRows, rowsAfter: after.screenRows,
    aboveBefore: above(before), aboveAfter: above(after),
    grown: ['draft', 'scrolled'].includes(after.input.kind) ? after.input.text.split('\n').length - 1 : null,
    differsAt: differs === -1 ? null : differs + 1,
  };
}

/**
 * What a reading showed of a line that could not be read back, for the log: whole numbers only, never a
 * row. The pane, how much of the line was typed, and the rows and characters of the draft in sight;
 * null for what the reading cannot say.
 */
export function whatWasRead({ observation, line }) {
  const draft = ['draft', 'scrolled'].includes(observation.input.kind) ? observation.input.text : null;
  return {
    columns: observation.screenColumns, rows: observation.screenRows, typed: line.length,
    inputRows: draft === null ? null : draft.split('\n').length,
    inputChars: draft === null ? null : draft.replaceAll('\n', '').length,
    aboveRows: observation.around === null ? null : observation.around.above.length,
  };
}

// Only input kind, lengths, offsets and flags go to the log. matched counts the
// expected characters up to the first mismatch, including spaces at wraps.
export function echoCounts(before, after, line, shown) {
  const { matched, prefix } = draftProgress(after.input, line, shown);
  const was = before.around?.below;
  const now = after.around?.below;
  let footerDiffersAt = null;
  if (was && now) {
    for (let index = 0; index < Math.max(was.length, now.length); index += 1) {
      if (was[index] !== now[index]) { footerDiffersAt = index + 1; break; }
    }
  }
  const oldRow = footerDiffersAt === null ? null : was[footerDiffersAt - 1];
  const newRow = footerDiffersAt === null ? null : now[footerDiffersAt - 1];
  return {
    ...whatWasRead({ observation: after, line }), inputKind: after.input.kind,
    lastRowChars: after.input.text?.split('\n').at(-1).length ?? null, cursorColumn: after.cursorColumn,
    matched, prefix: Number(prefix),
    exact: Number(showsLine(after.input, line, shown)),
    cursorDelta: after.input.cursorAtEnd ? 0 : after.input.cursorDelta ?? null,
    footerBefore: was?.length ?? null, footerAfter: now?.length ?? null, footerDiffersAt,
    footerBeforeChars: oldRow?.length ?? null, footerAfterChars: newRow?.length ?? null,
    hintRemoved: Number(Boolean(oldRow?.includes('? for shortcuts') && !newRow?.includes('? for shortcuts'))),
  };
}

// Compare the actual verified rows. An extra empty row at the insertion point
// can explain a timeout, but cannot prove what key Grok received or justify a retry.
export function grokKeptDraft(verified, after, context) {
  return verified.agentCli === 'grok' && whoHasPane(after, context) === 'agent'
    && after.agentCli === 'grok' && after.foregroundCommand === verified.foregroundCommand
    && after.screenColumns === verified.screenColumns && after.screenRows === verified.screenRows
    && isReadyForInput(after) && after.input.kind === 'draft' && after.input.cursorAtEnd
    && after.input.text === verified.input.text + '\n';
}

/**
 * One reading after Enter: `{ verdict, otherProgram }`, where the verdict is `sent`, `wait`, `late`
 * or `gone`. `otherProgram` says the reading showed another program; pass it to the next call.
 */
export function confirmSent({ observation, elapsedMs, line, otherProgram, context }) {
  const who = whoHasPane(observation, context);
  const other = who === 'other';
  if (who === 'gone' || (other && otherProgram)) return { verdict: 'gone', otherProgram: other };
  if (who === 'agent') {
    const works = WORK.includes(observation.executionReason) && !isOwnDraft(observation, line);
    if (observation.needsInput || works) return { verdict: 'sent', otherProgram: false };
  }
  // While the terminal is being closed the outcome of that comes first, not the deadline.
  return { verdict: who !== 'held' && elapsedMs >= DRIVER_TIMING.acceptMs ? 'late' : 'wait', otherProgram: other };
}
confirmSent.grokDraft = Object.freeze(doubting(DRIVER_PAUSES.grokDraft, 'The verified draft remained in the Grok editor after Enter', 'not_accepted'));
confirmSent.late = Object.freeze(doubting(DRIVER_PAUSES.notAccepted, 'The agent did not take up the prompt', 'not_accepted'));
