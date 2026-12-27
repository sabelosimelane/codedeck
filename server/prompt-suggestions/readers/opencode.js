import path from 'node:path';

const SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const MESSAGE_ID = /^msg_[A-Za-z0-9]+$/;
const PART_ID = /^prt_[A-Za-z0-9_]+$/;
const isText = value => typeof value === 'string' && value.isWellFormed();
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const isDirectory = value => isText(value) && path.isAbsolute(value) && !value.includes('\0');

function requireField(at, field, valid) {
  if (!valid) throw new Error(`${at}: invalid ${field}`);
}

function parseData(at, raw) {
  requireField(at, 'data', isText(raw));
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${at}: invalid JSON`);
  }
  requireField(at, 'data', isObject(data));
  return data;
}

/** What the user sent, and not what OpenCode adds or sends by itself. */
const isSent = part => (part.type === 'text' ? !part.synthetic : part.type !== 'compaction');

/** `textByMessage`, and `injected`: the messages in which nothing is the user's. A message without parts is not one. */
function readParts(db, file, conversationId) {
  const rows = db.prepare('SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY id').all(conversationId);
  const textByMessage = new Map();
  const injected = new Set();
  const sent = new Set();
  for (const row of rows) {
    requireField(file, 'part id', isText(row.id) && PART_ID.test(row.id));
    const at = `${file}:${row.id}`;
    requireField(at, 'message_id', isText(row.message_id) && MESSAGE_ID.test(row.message_id));
    const part = parseData(at, row.data);
    requireField(at, 'type', isText(part.type) && part.type.trim() !== '');
    if (part.type === 'text') {
      requireField(at, 'text', isText(part.text));
      requireField(at, 'synthetic', !Object.hasOwn(part, 'synthetic') || typeof part.synthetic === 'boolean');
    }
    if (isSent(part)) {
      sent.add(row.message_id);
      injected.delete(row.message_id);
    } else if (!sent.has(row.message_id)) injected.add(row.message_id);
    if (part.type !== 'text' || part.synthetic) continue;
    if (!textByMessage.has(row.message_id)) textByMessage.set(row.message_id, []);
    textByMessage.get(row.message_id).push(part.text);
  }
  return { textByMessage, injected };
}

function readMessages(db, file, conversationId) {
  const rows = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id').all(conversationId);
  return rows.map(row => {
    requireField(file, 'message id', isText(row.id) && MESSAGE_ID.test(row.id));
    const at = `${file}:${row.id}`;
    requireField(at, 'time_created', isTime(row.time_created));
    const data = parseData(at, row.data);
    requireField(at, 'role', data.role === 'user' || data.role === 'assistant');
    if (data.role === 'user') return { id: row.id, role: data.role };

    requireField(at, 'parentID', isText(data.parentID) && MESSAGE_ID.test(data.parentID));
    requireField(at, 'time', isObject(data.time));
    requireField(at, 'time.completed', !Object.hasOwn(data.time, 'completed') || isTime(data.time.completed));
    requireField(at, 'finish', !Object.hasOwn(data, 'finish') || (isText(data.finish) && data.finish.trim() !== ''));
    requireField(at, 'error', !Object.hasOwn(data, 'error') || isObject(data.error));
    let status = 'running';
    if (Object.hasOwn(data, 'error')) status = 'aborted';
    else if (Object.hasOwn(data.time, 'completed') && data.finish === 'stop') status = 'completed';
    return { id: row.id, role: data.role, parentID: data.parentID, status };
  });
}

function collectEvents(messages, { textByMessage, injected }) {
  const latest = new Map();
  for (const message of messages) {
    if (message.role === 'assistant') latest.set(message.parentID, message.id);
  }
  const events = [];
  const seenUsers = new Set();
  const add = (kind, turnId, extra) => events.push({ kind, seq: events.length, turnId, ...extra });
  for (const { id, role, parentID, status } of messages) {
    const text = textByMessage.get(id)?.join('\n\n') ?? '';
    if (role === 'user') {
      seenUsers.add(id);
      // A request without text, an image for one, is still the user's: its turn must not be passed over.
      add('prompt', id, { text, source: injected.has(id) ? 'injected' : 'typed' });
    } else if (!seenUsers.has(parentID)) {
      add('gap', parentID);
    } else if (latest.get(parentID) === id && status !== 'running') {
      if (status === 'completed' && text.trim()) add('reply', parentID, { text });
      add(status, parentID);
    }
  }
  return events;
}

export function createOpencodeReader({ home, fs, Database }) {
  const file = path.join(home, '.local/share/opencode/opencode.db');
  return {
    conversation({ conversationId, cwd }) {
      requireField(file, 'conversationId', isText(conversationId) && SESSION_ID.test(conversationId));
      requireField(file, 'cwd', isDirectory(cwd));
      if (!fs.existsSync(file)) return null;

      const db = new Database(file, { readonly: true, fileMustExist: true });
      try {
        // Read the identity, messages and parts from a single snapshot of the live database.
        return db.transaction(() => {
          const session = db.prepare('SELECT directory, parent_id FROM session WHERE id = ?').get(conversationId);
          if (!session) return null;
          const at = `${file}:${conversationId}`;
          requireField(at, 'directory', isDirectory(session.directory));
          requireField(at, 'parent_id', session.parent_id === null || (isText(session.parent_id) && SESSION_ID.test(session.parent_id)));
          if (session.directory !== cwd || session.parent_id !== null) return null;

          const messages = readMessages(db, file, conversationId);
          if (messages.length === 0) return null;
          const events = collectEvents(messages, readParts(db, file, conversationId));
          return { conversationId, cwd, fromStart: messages[0].role === 'user', events };
        })();
      } finally {
        db.close();
      }
    },
  };
}
