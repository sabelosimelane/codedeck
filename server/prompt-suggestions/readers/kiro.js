// Reads one Kiro CLI conversation: `~/.kiro/sessions/cli/<id>.jsonl`, the append-only log of messages,
// and `<id>.json`, rewritten after every turn, whose `user_turn_metadatas` say which messages made up a
// turn and how it ended. Only that says a turn is over; nothing is read from what the text looks like.
//
// Kiro publishes no schema. This follows what several open-source readers recorded from kiro-cli 2.x.
import path from 'node:path';
import { UUID } from '../../agent-history/index.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unicode = value => typeof value === 'string' && value.isWellFormed();
const nonblank = value => unicode(value) && value.trim() !== '';
const absolute = value => unicode(value) && path.isAbsolute(value) && !value.includes('\0');
const MESSAGES = new Set(['Prompt', 'AssistantMessage', 'ToolResults']);

function parse(text, location) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`${location}: invalid JSON`); }
  return value;
}

function checker(location) {
  return (valid, field) => { if (!valid) throw new Error(`${location}: invalid ${field}`); };
}

/** `{ cwd, forked, ends }`; `ends` maps a message id to the end of the turn it belongs to. */
function readSidecar(fs, file, conversationId) {
  const location = `${file}:1`;
  const check = checker(location);
  const row = parse(fs.readFileSync(file, 'utf8'), location);
  check(object(row), 'row');
  check(row.session_id === conversationId, 'session_id');
  check(absolute(row.cwd), 'cwd');
  const parent = row.parent_session_id ?? null;
  check(parent === null || nonblank(parent), 'parent_session_id');
  // A session in its first turn may not have these yet.
  const state = row.session_state ?? {};
  check(object(state), 'session_state');
  const metadata = state.conversation_metadata ?? {};
  check(object(metadata), 'conversation_metadata');
  const turns = metadata.user_turn_metadatas ?? [];
  check(Array.isArray(turns), 'user_turn_metadatas');
  const ends = new Map();
  turns.forEach((turn, index) => {
    const field = `user_turn_metadatas.${index}`;
    check(object(turn), field);
    // An interrupted turn has null for the answer that never came.
    check(Array.isArray(turn.message_ids) && turn.message_ids.every(id => id === null || nonblank(id)), `${field}.message_ids`);
    check(nonblank(turn.end_reason), `${field}.end_reason`);
    const result = turn.result ?? {};
    check(object(result), `${field}.result`);
    const end = { ids: turn.message_ids, completed: turn.end_reason === 'UserTurnEnd' && !Object.hasOwn(result, 'Err') };
    // A compaction names the messages of an earlier turn again; how that one ended stands.
    for (const id of turn.message_ids) if (id !== null && !ends.has(id)) ends.set(id, end);
  });
  return { cwd: row.cwd, forked: parent !== null, ends };
}

function readRecord(line, location) {
  const check = checker(location);
  const row = parse(line, location);
  check(object(row), 'row');
  check(row.version === 'v1', 'version');
  check(nonblank(row.kind), 'kind');
  if (!MESSAGES.has(row.kind)) return { kind: row.kind };
  check(object(row.data), 'data');
  const { message_id: id, content } = row.data;
  check(nonblank(id), 'message_id');
  check(Array.isArray(content), 'content');
  content.forEach((part, index) => {
    check(object(part), `content.${index}`);
    check(nonblank(part.kind), `content.${index}.kind`);
    if (part.kind === 'text') check(unicode(part.data), `content.${index}.data`);
  });
  return {
    kind: row.kind,
    id,
    text: content.filter(part => part.kind === 'text').map(part => part.data).join('\n'),
    usesTool: content.some(part => part.kind === 'toolUse'),
  };
}

function readLog(fs, file, conversationId, { ends, forked }) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const stillWriting = lines.pop() !== '';
  const events = [];
  const seen = new Set();
  let fromStart = null;
  let turn = null;
  // A place follows from the line, so what is appended later never moves an earlier event.
  const emit = (kind, line, offset, turnId, fields = {}) => events.push({ kind, seq: line * 4 + offset, turnId, ...fields });

  function finish({ cancelled = false, last = false } = {}) {
    if (turn === null) return;
    const { id, line, messages, end } = turn;
    turn = null;
    if (end ? !end.completed : cancelled) return emit('aborted', line, 2, id);
    if (!end) return last ? undefined : emit('gap', line, 3, id);
    const missing = end.ids.some(messageId => messageId !== null && !messages.has(messageId));
    if (missing && last && stillWriting) return undefined;
    const unnamed = [...messages.values()].some(message => message.kind === 'AssistantMessage' && !end.ids.includes(message.id));
    if (missing || unnamed) return emit('gap', line, 3, id);
    const answer = messages.get(end.ids.at(-1));
    if (answer?.kind === 'AssistantMessage' && !answer.usesTool && answer.text.trim() !== '') emit('reply', line, 1, id, { text: answer.text });
    return emit('completed', line, 2, id);
  }

  lines.forEach((text, index) => {
    if (!text.trim()) return;
    const line = index + 1;
    const record = readRecord(text, `${file}:${line}`);
    const lineId = `${conversationId}:line-${line}`;
    fromStart ??= record.kind === 'Prompt' && !forked;
    if (record.kind === 'Clear') {
      turn = null;
      emit('reset', line, 0, lineId);
    } else if (record.kind === 'CancelledPrompt' && turn) finish({ cancelled: true });
    else if (record.kind === 'Compaction') emit('progress', line, 0, turn?.id ?? lineId);
    // A rewind takes back messages it does not name; a kind not known here could do the same.
    else if (!MESSAGES.has(record.kind) || seen.has(record.id)) emit('gap', line, 0, lineId);
    else {
      seen.add(record.id);
      const end = ends.get(record.id);
      if (record.kind === 'Prompt') {
        // One sent while the agent worked belongs to the turn that was running.
        if (!turn || !end || turn.end !== end) {
          finish();
          turn = { id: `${conversationId}:${record.id}`, line, messages: new Map(), end };
        }
        emit('prompt', line, 0, turn.id, { text: record.text, source: 'typed' });
      } else if (!turn) {
        emit('gap', line, 0, lineId);
        return;
      } else emit('progress', line, 0, turn.id);
      turn.messages.set(record.id, record);
      turn.line = line;
    }
  });
  finish({ last: true });
  return { fromStart: fromStart ?? false, events };
}

export function createKiroReader({ home, fs }) {
  const root = path.join(home, '.kiro/sessions/cli');
  return {
    conversation({ conversationId, cwd }) {
      if (typeof conversationId !== 'string' || !UUID.test(conversationId)) throw new Error('Kiro conversation: invalid conversationId');
      if (!absolute(cwd)) throw new Error('Kiro conversation: invalid cwd');
      const log = path.join(root, `${conversationId}.jsonl`);
      const file = path.join(root, `${conversationId}.json`);
      if (!fs.existsSync(log) || !fs.existsSync(file)) return null;
      // Before the log, so that every message it names has been written by the time the log is read.
      const sidecar = readSidecar(fs, file, conversationId);
      if (sidecar.cwd !== cwd) return null;
      return { conversationId, cwd, ...readLog(fs, log, conversationId, sidecar) };
    },
  };
}
