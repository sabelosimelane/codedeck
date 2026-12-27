import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { label, sourceLabel, prompt, validateRecord, UUID, isWorkflowStepPrompt } from './index.js';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unicode = value => typeof value === 'string' && value.isWellFormed();

function agyRow(line, location) {
  const check = (passes, field) => {
    if (!passes) throw new Error(`${location}: invalid ${field}`);
  };
  let row;
  try { row = JSON.parse(line); } catch { throw new Error(`${location}: invalid JSON`); }
  check(object(row), 'row');
  check(Number.isSafeInteger(row.step_index) && row.step_index >= 0, 'step_index');
  for (const field of ['type', 'status', 'source', 'created_at']) {
    check(unicode(row[field]) && row[field].trim(), field);
  }
  for (const field of ['content', 'thinking']) {
    if (Object.hasOwn(row, field)) check(unicode(row[field]), field);
  }
  if (Object.hasOwn(row, 'tool_calls')) {
    check(Array.isArray(row.tool_calls) && row.tool_calls.every(object), 'tool_calls');
  }
  if (Object.hasOwn(row, 'truncated_fields')) {
    check(Array.isArray(row.truncated_fields)
      && row.truncated_fields.every(field => unicode(field) && field.trim()), 'truncated_fields');
  }
  return row;
}

function readAgySteps(fs, transcript) {
  const lines = fs.readFileSync(transcript, 'utf8').split('\n');
  lines.pop();
  const steps = new Map();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const location = `${transcript}:${index + 1}`;
    const row = agyRow(line, location);
    const prior = steps.get(row.step_index);
    if (prior && prior.type !== row.type) throw new Error(`${location}: invalid type`);
    if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT'
        && !row.truncated_fields?.includes('content') && !unicode(row.content)) {
      throw new Error(`${location}: invalid content`);
    }
    steps.set(row.step_index, row);
  }
  return [...steps.values()].sort((a, b) => a.step_index - b.step_index);
}

function readAgyConversation(fs, transcript, conversationId, cwd) {
  const rows = readAgySteps(fs, transcript);
  const events = [];
  const emit = (kind, seq, turnId, fields = {}) => events.push({ kind, seq, turnId, ...fields });
  let turnId;
  let outcome;
  let previous = -1;

  // A background wake can continue an answered request. Emit its one final outcome
  // when the next request begins or the transcript snapshot ends.
  function finishTurn(nextPromptSeq) {
    if (!turnId) return;
    if (outcome?.kind === 'completed') {
      emit('reply', outcome.seq + 1, turnId, { text: outcome.text });
      emit('completed', outcome.seq + 2, turnId);
    } else if (outcome?.kind === 'aborted' || nextPromptSeq !== undefined) {
      emit('aborted', (outcome?.seq ?? nextPromptSeq) + 2, turnId);
    }
  }

  for (const [index, row] of rows.entries()) {
    const step = row.step_index;
    const seq = index * 3;
    const rowId = `${conversationId}:${step}`;
    if (step !== previous + 1) emit('gap', seq, rowId);
    previous = step;

    const isPrompt = row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT';
    const truncatedContent = row.truncated_fields?.includes('content');
    if (isPrompt) {
      finishTurn(seq);
      outcome = undefined;
      turnId = undefined;
      if (truncatedContent) {
        emit('gap', seq + 1, rowId);
        continue;
      }
      const request = row.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
      turnId = rowId;
      emit('prompt', seq + 1, turnId, { text: request ? request[1] : row.content, source: 'typed' });
      continue;
    }
    if (row.type !== 'PLANNER_RESPONSE') continue;

    if (row.status === 'ERROR') {
      if (turnId) outcome = { kind: 'aborted', seq };
      continue;
    }
    const isReply = row.status === 'DONE' && !row.tool_calls?.length;
    if (isReply && (truncatedContent || row.content?.trim())) {
      if (truncatedContent || !turnId) {
        emit('gap', seq + 1, rowId);
        outcome = undefined;
      } else {
        outcome = { kind: 'completed', seq, text: row.content };
      }
    } else {
      outcome = undefined;
      emit('progress', seq + 1, turnId ?? rowId);
    }
  }
  finishTurn();
  events.sort((a, b) => a.seq - b.seq);
  return { conversationId, cwd, fromStart: rows[0]?.step_index === 0, events };
}

export function createAgyReader({ home, fs, Database }) {
  const root = path.join(home, '.gemini/antigravity-cli');
  const file = path.join(root, 'conversation_summaries.db');
  const history = path.join(home, '.gemini/antigravity-cli/history.jsonl');
  return {
    conversation({ conversationId, cwd }) {
      if (typeof conversationId !== 'string' || !UUID.test(conversationId)) {
        throw new Error('Antigravity conversation: invalid conversationId');
      }
      if (!unicode(cwd) || !path.isAbsolute(cwd) || cwd.includes('\0')) {
        throw new Error('Antigravity conversation: invalid cwd');
      }
      if (!fs.existsSync(file)) return null;
      const db = new Database(file, { readonly: true, fileMustExist: true });
      let summary;
      try {
        summary = db.prepare('SELECT workspace_uris FROM conversation_summaries WHERE nesting_depth = 0 AND conversation_id = ?')
          .get(conversationId);
      } finally {
        db.close();
      }
      if (!summary || summary.workspace_uris === '') return null;
      const invalidWorkspace = () => new Error(`${file}:conversation_summaries:${conversationId}: invalid workspace_uris`);
      let uris;
      try { uris = JSON.parse(summary.workspace_uris); } catch { throw invalidWorkspace(); }
      if (!Array.isArray(uris) || !uris.every(uri => unicode(uri) && uri.startsWith('file://'))) {
        throw invalidWorkspace();
      }
      const workspaces = uris.map(uri => {
        try { return fileURLToPath(uri); } catch { throw invalidWorkspace(); }
      });
      if (!workspaces.includes(cwd)) return null;
      const logs = path.join(root, 'brain', conversationId, '.system_generated/logs');
      const full = path.join(logs, 'transcript_full.jsonl');
      const transcript = fs.existsSync(full) ? full : path.join(logs, 'transcript.jsonl');
      return fs.existsSync(transcript) ? readAgyConversation(fs, transcript, conversationId, cwd) : null;
    },
    list(cwds) {
    if (!fs.existsSync(file)) return { available: false, records: [] };
    const prompts = new Map();
    if (fs.existsSync(history)) {
      const lines = fs.readFileSync(history, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        let row;
        try { row = JSON.parse(lines[i]); } catch { throw new Error(`${history}:${i + 1}: invalid JSON`); }
        if (!row.conversationId || row.type === 'slash_command' || !label(row.display)) continue;
        if (!Number.isSafeInteger(row.timestamp)) throw new Error(`${history}:${i + 1}: invalid timestamp`);
        const prior = prompts.get(row.conversationId);
        if (!prior || row.timestamp < prior.timestamp) prompts.set(row.conversationId, { timestamp: row.timestamp, text: prompt(row.display), step: isWorkflowStepPrompt(row.display) });
      }
    }
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare('SELECT conversation_id, title, workspace_uris, last_modified_time FROM conversation_summaries WHERE nesting_depth = 0').all();
      return { available: true, records: rows.flatMap((row, i) => {
        if (prompts.get(row.conversation_id)?.step === true) return [];
        const title = sourceLabel(row.title, `${file}:conversation_summaries:${i}`, 'title'); const firstPrompt = prompts.get(row.conversation_id)?.text ?? null;
        if (!title && !firstPrompt) return [];
        if (row.workspace_uris === '') return [];
        let uris;
        try { uris = JSON.parse(row.workspace_uris); } catch { throw new Error(`${file}:conversation_summaries:${i}: invalid workspace_uris`); }
        if (!Array.isArray(uris) || uris.some(uri => typeof uri !== 'string' || !uri.startsWith('file://'))) throw new Error(`${file}:conversation_summaries:${i}: invalid workspace_uris`);
        const updatedAt = Date.parse(row.last_modified_time);
        return uris.flatMap(uri => {
          let cwd;
          try { cwd = fileURLToPath(uri); } catch { throw new Error(`${file}:conversation_summaries:${i}: invalid workspace_uris`); }
          if (cwds && !cwds.includes(cwd)) return [];
          return [validateRecord({ cli: 'agy', conversationId: row.conversation_id, title, firstPrompt, cwd, updatedAt }, `${file}:conversation_summaries:${i}:${row.conversation_id}`)];
        });
      }) };
    } finally { db.close(); }
  } };
}
