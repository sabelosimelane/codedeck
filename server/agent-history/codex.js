import path from 'node:path';
import { sourceLabel, prompt, validateRecord, UUID, isWorkflowStepPrompt } from './index.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unicode = value => typeof value === 'string' && value.isWellFormed();
const nonblank = value => unicode(value) && value.trim() !== '';
const whole = value => Number.isSafeInteger(value) && value >= 0;
const DATE_FOLDERS = [/^\d{4}$/, /^\d\d$/, /^\d\d$/];

function check(location, field, passes) {
  if (!passes) throw new Error(`${location}: invalid ${field}`);
}

function parseRow(line, location) {
  let row;
  try { row = JSON.parse(line); } catch { throw new Error(`${location}: invalid JSON`); }
  check(location, 'row', object(row));
  check(location, 'type', nonblank(row.type));
  check(location, 'payload', object(row.payload));
  return row;
}

/** The one rollout of a thread, or null: without one there is only a title, and two leave it open which is meant. */
function findRollout(fs, root, conversationId) {
  if (!fs.existsSync(root)) return null;
  let folders = [root];
  for (const pattern of DATE_FOLDERS) {
    folders = folders.flatMap(folder => fs.readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && pattern.test(entry.name)).map(entry => path.join(folder, entry.name)));
  }
  const files = folders.flatMap(folder => fs.readdirSync(folder)
    .filter(name => name.startsWith('rollout-') && name.endsWith(`-${conversationId}.jsonl`)).map(name => path.join(folder, name)));
  if (files.length !== 1) return null;
  return fs.realpathSync(files[0]).startsWith(`${fs.realpathSync(root)}${path.sep}`) ? files[0] : null;
}

/** False when this is not a thread somebody types into in this folder, or is one from before numbered records. */
function isInteractiveThread(meta, location, conversationId, cwd) {
  check(location, 'id', meta.id === conversationId);
  check(location, 'cwd', unicode(meta.cwd) && path.isAbsolute(meta.cwd) && !meta.cwd.includes('\0'));
  // A sub-agent thread has an object here.
  check(location, 'source', nonblank(meta.source) || object(meta.source));
  check(location, 'history_mode', meta.history_mode === undefined || nonblank(meta.history_mode));
  check(location, 'forked_from_id', meta.forked_from_id === undefined || meta.forked_from_id === null || nonblank(meta.forked_from_id));
  return meta.cwd === cwd && typeof meta.source === 'string' && meta.source !== 'exec' && meta.history_mode === 'paginated';
}

function messageText(content, location) {
  check(location, 'item.content', Array.isArray(content));
  content.forEach((part, index) => {
    check(location, `item.content.${index}`, object(part));
    check(location, `item.content.${index}.type`, nonblank(part.type));
    if (part.type.toLowerCase() === 'text') check(location, `item.content.${index}.text`, unicode(part.text));
  });
  return content.filter(part => part.type.toLowerCase() === 'text').map(part => part.text).join('\n');
}

/**
 * Codex records what the user sent and what the agent answered as completed items, each with its turn.
 * The model's own input (`response_item`, `compacted`) repeats them among injected text and summaries,
 * so it is never read as anybody's words.
 */
function readRollout(fs, file, conversationId, cwd, observer) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.pop(); // Codex may still be writing this line.
  if (lines.length === 0) return null;
  const events = [];
  const emit = (kind, turnId, fields = {}) => events.push({ kind, seq: events.length, turnId, ...fields });
  const asked = new Set();
  const answers = new Map();
  let fromStart = false;
  let previous;

  function readItem(payload, location, timestamp) {
    check(location, 'turn_id', nonblank(payload.turn_id));
    check(location, 'thread_id', nonblank(payload.thread_id));
    const { item, turn_id: turnId } = payload;
    check(location, 'item', object(item));
    check(location, 'item.type', nonblank(item.type));
    if (payload.thread_id !== conversationId) {
      emit('gap', turnId);
    } else if (item.type === 'UserMessage') {
      emit('prompt', turnId, { text: messageText(item.content, location), source: 'typed' });
      asked.add(turnId);
      // An answer from before this message does not answer it.
      answers.delete(turnId);
    } else if (item.type === 'AgentMessage') {
      check(location, 'item.phase', nonblank(item.phase));
      const text = messageText(item.content, location);
      if (item.phase === 'final_answer') {
        answers.set(turnId, text);
        observer?.final(turnId, timestamp);
      }
      emit('progress', turnId);
    }
  }

  function readEvent(payload, location, timestamp) {
    check(location, 'payload.type', nonblank(payload.type));
    if (payload.type === 'item_completed') {
      readItem(payload, location, timestamp);
    } else if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
      const turnId = payload.turn_id;
      check(location, 'turn_id', nonblank(turnId));
      if (payload.type === 'turn_aborted') {
        emit('aborted', turnId);
      } else {
        if (answers.has(turnId)) emit('reply', turnId, { text: answers.get(turnId) });
        // `/compact` is a turn too, in which nothing was asked or answered.
        if (asked.has(turnId) || answers.has(turnId)) emit('completed', turnId);
      }
    } else if (payload.type === 'thread_rolled_back') {
      // Not seen in a numbered rollout yet (0.173 to 0.180); `num_turns` is the older format's field.
      check(location, 'num_turns', whole(payload.num_turns));
      const dropped = payload.num_turns === 0 ? [] : [...asked].slice(-payload.num_turns);
      for (const turnId of dropped) {
        emit('aborted', turnId);
        asked.delete(turnId);
      }
    }
  }

  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const location = `${file}:${index + 1}`;
    const row = parseRow(line, location);
    if (previous === undefined) {
      check(location, 'type', row.type === 'session_meta');
      if (!isInteractiveThread(row.payload, location, conversationId, cwd)) return null;
    }
    check(location, 'ordinal', whole(row.ordinal) && (previous === undefined || row.ordinal > previous));
    // A fork begins in another thread, whose first request may not be here.
    if (previous === undefined) fromStart = row.ordinal === 0 && !row.payload.forked_from_id;
    else if (row.ordinal !== previous + 1) emit('gap', `${conversationId}:${row.ordinal}`);
    previous = row.ordinal;
    if (row.type === 'event_msg') readEvent(row.payload, location, row.timestamp);
    observer?.row(row, location);
  }
  return previous === undefined ? null : { conversationId, cwd, fromStart, events };
}

// A shared terminal can only be matched against a completed answer recorded at render time.
export function completedCodexReply({ fs, home, conversationId, cwd, at, windowMs }) {
  const file = findRollout(fs, path.join(home, '.codex/sessions'), conversationId);
  if (!file) return null;
  let matched = null;
  let completed = null;
  let settingsAt = null;
  const record = readRollout(fs, file, conversationId, cwd, {
    final(turnId, timestamp) {
      matched = typeof timestamp === 'string' && Math.abs(Date.parse(timestamp) - at) <= windowMs ? turnId : null;
    },
    // Only a sequence of settings changes immediately after this completion can
    // account for a later update to the index. A new task breaks that sequence.
    row({ type, payload, timestamp }, location) {
      if (type === 'event_msg' && payload.type === 'thread_settings_applied') {
        check(location, 'timestamp', nonblank(timestamp) && whole(Date.parse(timestamp)));
        settingsAt = Date.parse(timestamp);
      } else {
        completed = type === 'event_msg' && payload.type === 'task_complete' ? payload.turn_id : null;
        settingsAt = null;
      }
    },
  });
  const last = record?.events.at(-1);
  const answer = record?.events.at(-2);
  return last?.kind === 'completed' && last.turnId === matched && answer?.kind === 'reply'
    && answer.turnId === matched ? { turnId: matched, text: answer.text, settingsAt: completed === matched ? settingsAt : null } : null;
}

export function createCodexReader({ home, fs, Database }) {
  const file = path.join(home, '.codex/state_5.sqlite');
  return {
    /** Null too when there is only a compressed rollout (`.jsonl.zst`), which is not read. */
    conversation({ conversationId, cwd }) {
      if (typeof conversationId !== 'string' || !UUID.test(conversationId)) {
        throw new Error('Codex conversation: invalid conversationId');
      }
      if (!unicode(cwd) || !path.isAbsolute(cwd) || cwd.includes('\0')) {
        throw new Error('Codex conversation: invalid cwd');
      }
      const rollout = findRollout(fs, path.join(home, '.codex/sessions'), conversationId);
      return rollout === null ? null : readRollout(fs, rollout, conversationId, cwd);
    },
    list() {
    if (!fs.existsSync(file)) return { available: false, records: [] };
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare(`SELECT id, cwd, name, first_user_message, recency_at_ms FROM threads WHERE source IN ('cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}') AND archived = 0`).all();
      return { available: true, records: rows.flatMap((row, i) => {
        const source = `${file}:threads:${i}:${row.id}`;
        const title = sourceLabel(row.name, source, 'name'); const firstPrompt = prompt(sourceLabel(row.first_user_message, source, 'first_user_message'));
        if (isWorkflowStepPrompt(row.first_user_message)) return [];
        if (!title && !firstPrompt) return [];
        return [validateRecord({ cli: 'codex', conversationId: row.id, title, firstPrompt, cwd: row.cwd, updatedAt: row.recency_at_ms }, `${file}:threads:${i}:${row.id}`)];
      }) };
    } finally { db.close(); }
  } };
}
