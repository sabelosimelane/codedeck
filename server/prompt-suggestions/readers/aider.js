// Reads one Aider conversation from its Markdown history, `.aider.chat.history.md`. The format is what
// Aider's own `append_chat_history` writes (aider/io.py):
//
//   input    a blank line, then every line as `#### <line>` and two spaces
//   reply    a blank line, the text without outer whitespace, a blank line
//   output   lines as `> <line>` and two spaces, right below what came before; a message of several
//            lines may have the `>` on its first and the two spaces on its last one only
//
// A reply is written as it came, so it can hold lines that look like input or output. The two spaces and
// the number of blank lines before tell most of them apart; the rest is a gap, never a guess. Nothing
// marks the end of a turn. The token report does for a reply: Aider writes it only when the model
// finished. A draft, a redraw or an unsent line is never in the file.
import { isUtf8 } from 'node:buffer';
import path from 'node:path';

const ID = /^(\/.*)#(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)$/s;
const DEFAULT_NAME = '.aider.chat.history.md';
const START = /^# aider chat started at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s*$/;
const INPUT = /^####(?: (.*))? {2}$/s;
const OUTPUT = /^>(?: (.*))? {2}$/s;
const REPORT = /^Tokens: [\d.]+k? sent(?:, [\d.]+k? cache (?:write|hit))*, [\d.]+k? received\.(?: Cost: \$[\d.]+ message, \$[\d.]+ session\.)?$/;
// With both cache figures the cost is on a second line, which has no `>`.
const REPORT_HEAD = /^> (Tokens: .* received\.)$/;
const REPORT_COST = /^(Cost: \$[\d.]+ message, \$[\d.]+ session\.) {2}$/;
const INTERRUPTED = /^\^C (?:again to exit|KeyboardInterrupt)$/;
const RETRYING = /^Retrying in [\d.]+ seconds\.\.\.$/;
const TOKEN_LIMIT = /^Model .* has hit a token limit!$/;
const CLEARED = new Set(['All chat history cleared.', 'All files dropped and chat history cleared.']);
const RESTORED = 'Restored previous conversation history.';
const WATCHED_FILE = 'Processing your request...';
// Answering "all" or "skip all" once makes Aider write the next questions as if they were input.
const QUESTION = /\(Y\)es\/\(N\)o.* \[[^\]]+\]: ?\w*$/s;
const REASONING = /<(thinking-content-[0-9a-f]{32})>.*?(?:<\/\1>|$)/gs;
const LEADING_THINK = /^<(think|thinking)>.*?(?:<\/\1>|$)/s;

const absolute = value => typeof value === 'string' && value.isWellFormed() && path.isAbsolute(value) && !value.includes('\0');
const withoutReasoning = text => text.trim().replace(REASONING, '').trim().replace(LEADING_THINK, '').trim();

/** The lines after the start line of this conversation up to the next one, as `{ text, line }`. */
function section(fs, file, time) {
  const bytes = fs.readFileSync(file);
  const lines = bytes.toString('utf8').split('\n');
  lines.pop(); // Aider may still be writing this line.
  const starts = lines.flatMap((text, index) => (START.test(text) ? [{ index, time: text.match(START)[1] }] : []));
  const at = starts.findLastIndex(entry => entry.time === time);
  if (at < 0) return null;
  const from = starts[at].index + 1;
  const own = lines.slice(from, starts[at + 1]?.index).map((text, index) => ({ text, line: from + index + 1 }));
  const damaged = isUtf8(bytes) ? undefined : own.find(({ text }) => text.includes('\ufffd'));
  if (damaged) throw new Error(`${file}:${damaged.line}: invalid text`);
  return { startLine: from, lines: own, repeated: starts.filter(entry => entry.time === time).length > 1 };
}

/** `input`, `output` and `reply` blocks. `loose` is text Aider would not have written where it stands. */
function toBlocks(lines) {
  const blocks = [];
  let block = null;
  let blanks = 0;
  const open = (type, line, texts) => { block = { type, lines: texts.map(text => ({ text, line })) }; blocks.push(block); };
  for (let index = 0; index < lines.length; index += 1) {
    const { text, line } = lines[index];
    const before = blanks;
    if (text === '') {
      blanks += 1;
      if (block?.type === 'reply') block.lines.push({ text, line });
      continue;
    }
    blanks = 0;
    const inReply = block?.type === 'reply';
    const outputHere = block === null || before === (inReply ? 1 : 0);
    const cost = REPORT_HEAD.test(text) && lines[index + 1]?.text.match(REPORT_COST);
    if (INPUT.test(text) && (before >= (inReply ? 2 : 1) || (block?.type === 'input' && before === 0))) {
      const typed = text.match(INPUT)[1] ?? '';
      if (block?.type === 'input' && before === 0) block.lines.push({ text: typed, line });
      else open('input', line, [typed]);
    } else if (outputHere && (OUTPUT.test(text) || cost)) {
      const shown = cost ? `${text.match(REPORT_HEAD)[1]} ${cost[1]}` : text.match(OUTPUT)[1] ?? '';
      if (cost) index += 1;
      if (block?.type === 'output') block.lines.push({ text: shown, line });
      else open('output', line, [shown]);
    } else if (inReply) block.lines.push({ text, line });
    else if (before > 0) open('reply', line, [text]);
    else if (text.startsWith('> ') && block?.type !== 'loose') {
      if (block?.type === 'output') block.lines.push({ text: text.slice(2), line });
      else open('output', line, [text.slice(2)]);
      while (index + 1 < lines.length && !lines[index].text.endsWith('  ')) index += 1;
    // Output that went on below its last line; under anything else such a line has no explanation.
    } else if (block?.type !== 'output') open('loose', line, [text]);
  }
  return blocks;
}

function readEvents(conversationId, startLine, blocks) {
  const events = [];
  let turn = null;
  let begun = false;
  let restored = false;
  const placeId = line => `${conversationId}:${line - startLine}`;
  // A place follows from the line, so what is appended later never moves an earlier event.
  const emit = (kind, line, offset, turnId, fields = {}) => events.push({ kind, seq: line * 4 + offset, turnId, ...fields });
  const gap = line => emit('gap', line, 3, placeId(line));

  function finish(nextLine) {
    if (turn === null) return;
    const { id, line, reply, done, aborted, explained, command } = turn;
    turn = null;
    if (aborted) emit('aborted', line, 2, id);
    else if (done) {
      if (reply) emit('reply', line, 1, id, { text: reply });
      emit('completed', line, 2, id);
    } else if (nextLine === null) return;
    // Aider says why it gave up on a request. With nothing said, the next "prompt" may be a line of the reply.
    else if (explained) emit('aborted', line, 2, id);
    else if (!command || reply !== null) gap(nextLine);
  }

  function begin(line, text, command) {
    finish(line);
    // `reply` is the last one, `done` whether its token report came, `explained` whether output came since.
    turn = { id: placeId(line), line, reply: null, done: false, aborted: false, stopped: false, retry: false, explained: false, command };
    emit('prompt', line, 0, turn.id, { text, source: command ? 'injected' : 'typed' });
  }

  function clear(line) {
    turn = null;
    emit('reset', line, 1, placeId(line));
  }

  function onInput({ lines }) {
    const [{ line }] = lines;
    const text = lines.map(entry => entry.text).join('\n');
    begun = true;
    if (text === '<blank>') return;
    if (QUESTION.test(text)) { if (turn) turn.explained = true; return; }
    if (/^\/(?:clear|reset)(?:\s|$)/.test(text)) { finish(line); clear(line); return; }
    // The architect's reply, handed to the editor model.
    if (turn?.done && turn.reply && text.trimEnd() === turn.reply) {
      emit('prompt', line, 0, turn.id, { text, source: 'injected' });
      Object.assign(turn, { reply: null, done: false, explained: true, line });
      return;
    }
    begin(line, text, /^[/!]/.test(text));
  }

  function onOutput({ lines }, afterReply) {
    lines.forEach(({ text, line }, index) => {
      if (text === RESTORED && !begun) restored = true;
      if (text === WATCHED_FILE) { begin(line, text, true); return; }
      if (turn === null) { if (REPORT.test(text)) gap(line); return; }
      if (CLEARED.has(text) && turn.command) { clear(line); return; }
      if (REPORT.test(text)) {
        // It is the first thing below its reply; an empty response has none.
        const unanswered = turn.done && turn.explained;
        if (!unanswered && (turn.done || (turn.reply !== null && !(afterReply && index === 0)))) gap(line);
        Object.assign(turn, { reply: unanswered ? null : turn.reply, done: true, explained: false, line });
        return;
      }
      if (INTERRUPTED.test(text)) turn[turn.done ? 'stopped' : 'aborted'] = true;
      if (TOKEN_LIMIT.test(text)) turn.aborted = true;
      turn.retry = RETRYING.test(text);
      turn.explained = true;
      if (!turn.done) turn.line = line;
    });
  }

  function onReply({ lines }) {
    const [{ line }] = lines;
    if (turn === null) { gap(line); return; }
    // Aider asks again by itself after a failed request or something it reported about the last reply.
    const again = turn.done ? turn.explained : turn.reply === null || turn.retry;
    if (!again) gap(line);
    if (turn.stopped) turn.aborted = true;
    emit('progress', line, 0, turn.id);
    Object.assign(turn, { reply: withoutReasoning(lines.map(entry => entry.text).join('\n')), done: false, retry: false, explained: false, line });
  }

  blocks.forEach((block, index) => {
    if (block.type === 'input') onInput(block);
    else if (block.type === 'output') onOutput(block, blocks[index - 1]?.type === 'reply');
    else if (block.type === 'reply') onReply(block);
    else gap(block.lines[0].line);
  });
  finish(null);
  return { fromStart: !restored, events };
}

export function createAiderReader({ fs }) {
  return {
    /** `conversationId` is `<absolute history file>#<start time>`, as `findConversation` gives it. */
    conversation({ conversationId, cwd }) {
      const [, file, time] = (typeof conversationId === 'string' && conversationId.match(ID)) || [];
      if (!absolute(file) || path.normalize(file) !== file) throw new Error('Aider conversation: invalid conversationId');
      if (!absolute(cwd)) throw new Error('Aider conversation: invalid cwd');
      // The history does not name its folder: only a file that Aider, started there, would write counts.
      const inside = path.basename(file) === DEFAULT_NAME ? path.dirname(file) === path.normalize(cwd) : !path.relative(cwd, file).startsWith('..');
      if (!inside || !fs.existsSync(file)) return null;
      const found = section(fs, file, time);
      if (found === null) return null;
      const { fromStart, events } = readEvents(conversationId, found.startLine, toBlocks(found.lines));
      // A reply can quote the start line, and then nothing says which of the two is the real one.
      if (found.repeated) events.push({ kind: 'gap', seq: found.startLine * 4 + 3, turnId: `${conversationId}:0` });
      return { conversationId, cwd, fromStart: fromStart && !found.repeated, events };
    },
  };
}
