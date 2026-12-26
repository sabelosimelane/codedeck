import path from 'node:path';
import { sourceLabel, prompt, validateRecord, UUID, isWorkflowStepPrompt } from './index.js';
function firstQuery(fs, file) {
  if (!fs.existsSync(file)) return null;
  const first = fs.readFileSync(file, 'utf8').split('\n')[0];
  let row;
  try { row = JSON.parse(first); } catch { throw new Error(`${file}:1: invalid JSON`); }
  if (row.role !== 'user') return null;
  const text = row.message?.content?.filter(x => x?.type === 'text').map(x => x.text).join('\n');
  if (typeof text !== 'string') throw new Error(`${file}:1: invalid message.content`);
  const match = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  return match ? match[1] : text;
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unicode = value => typeof value === 'string' && value.isWellFormed();
const encodedProject = cwd => cwd.replace(/^\//, '').replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-');

function cursorRow(line, location) {
  const check = (passes, field) => {
    if (!passes) throw new Error(`${location}: invalid ${field}`);
  };
  let row;
  try { row = JSON.parse(line); } catch { throw new Error(`${location}: invalid JSON`); }
  check(object(row), 'row');
  if (row.type === 'turn_ended') {
    check(unicode(row.status) && row.status.trim(), 'status');
    if (Object.hasOwn(row, 'error')) check(unicode(row.error) || object(row.error), 'error');
    return row;
  }
  check(row.role === 'user' || row.role === 'assistant', 'role');
  check(object(row.message), 'message');
  const { content } = row.message;
  check(Array.isArray(content) && content.length > 0, 'message.content');
  for (const [index, part] of content.entries()) {
    check(object(part), `message.content.${index}`);
    check(unicode(part.type) && part.type.trim(), `message.content.${index}.type`);
    if (part.type === 'text') check(unicode(part.text), `message.content.${index}.text`);
  }
  return row;
}

function readCursorConversation(fs, file, conversationId, cwd) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.pop(); // The provider may still be writing this line.
  const events = [];
  const emit = (kind, turnId, fields = {}) => events.push({ kind, seq: events.length, turnId, ...fields });
  let turnId;
  let reply;
  let fromStart = false;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const row = cursorRow(line, `${file}:${index + 1}`);
    const rowId = `${conversationId}:${index + 1}`;
    if (events.length === 0) fromStart = row.role === 'user';
    if (row.type === 'turn_ended') {
      if (!turnId) {
        emit('gap', rowId);
        continue;
      }
      if (row.status === 'success' && reply !== undefined) emit('reply', turnId, { text: reply });
      emit(row.status === 'success' ? 'completed' : 'aborted', turnId);
      turnId = undefined;
      reply = undefined;
      continue;
    }
    const parts = row.message.content;
    const text = parts.filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (row.role === 'user') {
      const query = text.match(/<user_query>([\s\S]*?)<\/user_query>/);
      if (query && parts.every(part => part.type === 'text')) {
        if (turnId) emit('aborted', turnId);
        turnId = rowId;
        emit('prompt', turnId, { text: query[1], source: 'typed' });
      } else {
        emit('prompt', turnId ?? rowId, { text, source: 'injected' });
      }
      reply = undefined;
    } else if (!turnId) {
      emit('gap', rowId);
    } else {
      reply = parts.every(part => part.type === 'text') && text.trim() ? text : undefined;
      emit('progress', turnId);
    }
  }
  return { conversationId, cwd, fromStart, events };
}

export function createCursorReader({ home, fs }) {
  const root = path.join(home, '.cursor/chats');
  return {
    conversation({ conversationId, cwd }) {
      if (typeof conversationId !== 'string' || !UUID.test(conversationId)) {
        throw new Error('Cursor conversation: invalid conversationId');
      }
      if (!unicode(cwd) || !path.isAbsolute(cwd) || cwd.includes('\0')) {
        throw new Error('Cursor conversation: invalid cwd');
      }
      if (!fs.existsSync(root)) return null;
      for (const group of fs.readdirSync(root, { withFileTypes: true })) {
        if (!group.isDirectory()) continue;
        const file = path.join(root, group.name, conversationId, 'meta.json');
        if (!fs.existsSync(file)) continue;
        let meta;
        try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`${file}:1: invalid JSON`); }
        if (!object(meta)) throw new Error(`${file}:1: invalid metadata`);
        for (const field of ['isSubagent', 'hasConversation']) {
          if (Object.hasOwn(meta, field) && typeof meta[field] !== 'boolean') {
            throw new Error(`${file}:1: invalid ${field}`);
          }
        }
        if (meta.isSubagent === true || meta.hasConversation === false) continue;
        if (!unicode(meta.cwd) || !path.isAbsolute(meta.cwd) || meta.cwd.includes('\0')) {
          throw new Error(`${file}:1: invalid cwd`);
        }
        if (meta.cwd !== cwd) continue;
        const transcript = path.join(home, '.cursor/projects', encodedProject(cwd), 'agent-transcripts',
          conversationId, `${conversationId}.jsonl`);
        if (fs.existsSync(transcript)) return readCursorConversation(fs, transcript, conversationId, cwd);
      }
      return null;
    },
    list() {
    if (!fs.existsSync(root)) return { available: false, records: [] };
    const records = [];
    for (const group of fs.readdirSync(root, { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      for (const entry of fs.readdirSync(path.join(root, group.name), { withFileTypes: true })) {
        if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
        const file = path.join(root, group.name, entry.name, 'meta.json');
        if (!fs.existsSync(file)) continue;
        let meta;
        try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`${file}: invalid JSON`); }
        if (meta.isSubagent === true || meta.hasConversation === false || !meta.cwd) continue;
        // Cursor names a project's folder with every other character as a dash and runs of dashes collapsed.
        const encoded = encodedProject(meta.cwd);
        const transcript = path.join(home, '.cursor/projects', encoded, 'agent-transcripts', entry.name, `${entry.name}.jsonl`);
        const query = firstQuery(fs, transcript);
        if (isWorkflowStepPrompt(query)) continue;
        const title = sourceLabel(meta.title, file, 'title'); const first = query === null ? null : prompt(query);
        if (!title && !first) continue;
        records.push(validateRecord({ cli: 'cursor', conversationId: entry.name, title, firstPrompt: first, cwd: meta.cwd, updatedAt: meta.updatedAtMs }, file));
      }
    }
    return { available: true, records };
  } };
}
