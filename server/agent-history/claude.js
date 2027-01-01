import path from 'node:path';
import { sourceLabel, prompt, validateRecord, UUID, isWorkflowStepPrompt } from './index.js';
// A CLI started in a shell that inherited a Claude desktop session's environment writes
// `claude-desktop`; both are interactive sessions a person typed into.
const INTERACTIVE = new Set(['cli', 'claude-desktop']);
const encoded = cwd => cwd.replace(/[^a-zA-Z0-9]/g, '-');
function rawUserText(record) {
  if (record.type !== 'user' || record.isSidechain === true || record.agentName || record.isMeta === true || (record.promptSource !== undefined && record.promptSource !== 'typed')) return null;
  const content = record.message?.content;
  if (typeof content === 'string') return /^<(?:local-command|command-|system-reminder|hook)/.test(content.trim()) ? null : content;
  if (!Array.isArray(content)) return null;
  const text = content.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n').trim();
  return /^<(?:local-command|command-|system-reminder|hook)/.test(text) ? null : text;
}

const CONVERSATION_ROWS = new Set(['user', 'assistant', 'system', 'attachment']);
const FINAL_STOPS = new Set(['end_turn', 'stop_sequence']);
const STOP_REASONS = new Set([...FINAL_STOPS, null, 'tool_use', 'max_tokens', 'pause_turn', 'refusal', 'model_context_window_exceeded']);
const FLAGS = ['isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'interruptedByCancel', 'isApiErrorMessage'];
const COMMAND = /^<command-(?:name|message)>/;
const COMMAND_NAME = /<command-name>([^<]*)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const LEADING_REMINDERS = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>\n?)+/;
const INTERRUPTED = /^\[Request interrupted by user(?: for tool use)?\]$/;
const INJECTED = /^<(?:local-command|bash-|command-|system-reminder|hook|task-notification|scheduled-task|teammate-message|agent-message|cross-session-message|user-prompt-submit-hook)/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.isWellFormed();
const isClear = marker => COMMAND.test(marker) && marker.match(COMMAND_NAME)?.[1] === '/clear';
const isNonblank = value => isText(value) && value.trim() !== '';
const isCwd = value => isText(value) && path.isAbsolute(value) && !value.includes('\0');
const isUuid = value => typeof value === 'string' && UUID.test(value);

/** The text blocks of a message; what stands in one that is a system reminder alone is nobody's text. */
function messageText(content, check, field, allowString) {
  if (allowString && typeof content === 'string') {
    check(field, isText(content));
    return content;
  }
  check(field, Array.isArray(content));
  const blocks = [];
  for (const [index, block] of content.entries()) {
    const at = `${field}[${index}]`;
    check(at, isObject(block));
    check(at + '.type', isNonblank(block.type));
    if (block.type !== 'text') continue;
    check(at + '.text', isText(block.text));
    if (!allowString || block.text.replace(LEADING_REMINDERS, '') !== '') blocks.push(block.text);
  }
  return blocks.join('\n');
}

function originKind(origin, check, field) {
  check(field, isObject(origin));
  check(field + '.kind', isNonblank(origin.kind));
  return origin.kind;
}

/**
 * What a user row is: `prompt` when a person sent it, `woken` when something else set the agent to work,
 * `unplaced` when that cannot be told, or null for text that asks for nothing. Claude Code names who sent
 * it in `origin`; a row without one is a tool result, a local command, its own text, or an older request.
 */
function readUserRow(row, check) {
  check('promptSource', !Object.hasOwn(row, 'promptSource') || isNonblank(row.promptSource));
  check('rowSource', !Object.hasOwn(row, 'rowSource') || isNonblank(row.rowSource));
  const kind = Object.hasOwn(row, 'origin') ? originKind(row.origin, check, 'origin') : null;
  if (kind === null && (row.isMeta || row.isVisibleInTranscriptOnly)) return null;
  check('message', isObject(row.message));
  check('message.role', row.message.role === 'user');
  const { content } = row.message;
  const written = messageText(content, check, 'message.content', true);
  const text = written.replace(LEADING_REMINDERS, '');
  const marker = text.trim();
  if (isClear(marker)) return { kind: 'reset' };
  if (row.interruptedByCancel || (kind === null && INTERRUPTED.test(marker))) return { kind: 'aborted' };
  const source = row.promptSource === 'suggestion_accepted' ? 'accepted_hint' : 'typed';
  if (kind === 'human') {
    if (!COMMAND.test(marker)) return { kind: 'prompt', text, source };
    // A command without more is the skill's text at work; what was added to it is the user's own.
    const args = marker.match(COMMAND_ARGS)?.[1].trim();
    return args ? { kind: 'prompt', text: `${marker.match(COMMAND_NAME)?.[1] ?? ''} ${args}`.trim(), source } : { kind: 'woken', text };
  }
  if (kind !== null) return { kind: 'woken', text };
  if (Array.isArray(content) && content.some(block => block.type === 'tool_result')) return marker ? { kind: 'unplaced' } : null;
  if (INJECTED.test(marker) || (written !== '' && marker === '')) return null;
  if (row.rowSource !== undefined || ['system', 'hook'].includes(row.promptSource)) return { kind: 'woken', text };
  return [undefined, 'typed', 'suggestion_accepted'].includes(row.promptSource) ? { kind: 'prompt', text, source } : { kind: 'unplaced' };
}

/** A message sent while the agent worked is only here: it gets no user row. */
function readAttachment(attachment, check) {
  check('attachment', isObject(attachment));
  check('attachment.type', isNonblank(attachment.type));
  if (attachment.type !== 'queued_command') return null;
  check('attachment.commandMode', isNonblank(attachment.commandMode));
  const kind = Object.hasOwn(attachment, 'origin') ? originKind(attachment.origin, check, 'attachment.origin') : null;
  // Older rows name no origin, only that it was a prompt.
  if (kind === null ? attachment.commandMode !== 'prompt' : kind !== 'human') return null;
  const text = messageText(attachment.prompt, check, 'attachment.prompt', true);
  return kind === null && INJECTED.test(text.trim()) ? null : { kind: 'queued', text, source: 'typed' };
}

function readAssistantRow(row, check) {
  if (row.isMeta || row.isVisibleInTranscriptOnly) return null;
  const { message } = row;
  check('message', isObject(message));
  check('message.role', message.role === 'assistant');
  const text = messageText(message.content, check, 'message.content', false);
  check('message.id', isNonblank(message.id));
  check('message.model', !Object.hasOwn(message, 'model') || isNonblank(message.model));
  check('message.stop_reason', STOP_REASONS.has(message.stop_reason));
  if (row.isApiErrorMessage) return { kind: 'aborted' };
  // Claude Code's own placeholder where the model said nothing.
  if (message.model === '<synthetic>') return null;
  return { kind: 'assistant', text, messageId: message.id, stop: message.stop_reason };
}

function readSystemRow(row, check) {
  check('subtype', isNonblank(row.subtype));
  if (row.subtype === 'compact_boundary') return { kind: 'compact' };
  if (row.subtype !== 'local_command') return null;
  check('content', isText(row.content));
  return isClear(row.content.trim()) ? { kind: 'reset' } : null;
}

const READ_ROW = {
  user: (row, check) => (row.isCompactSummary ? { kind: 'compact' } : readUserRow(row, check)),
  assistant: (row, check) => (row.isCompactSummary ? { kind: 'compact' } : readAssistantRow(row, check)),
  system: readSystemRow,
  attachment: (row, check) => readAttachment(row.attachment, check),
};

/** The rows of the conversation itself, or null when it did not begin in this folder. A row without meaning for it has kind `none`. */
function transcriptRows(source, file, conversationId, cwd) {
  const lines = source.split('\n');
  const seen = new Map();
  const rows = [];
  // Claude appends newline-delimited records. An unterminated final segment has not been committed.
  for (let index = 0; index < lines.length - 1; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    const check = (field, valid) => {
      if (!valid) throw new Error(`${file}:${index + 1}: invalid ${field}`);
    };
    let row;
    try { row = JSON.parse(line); } catch { check('JSON', false); }
    check('row', isObject(row));
    check('type', isNonblank(row.type));
    if (!CONVERSATION_ROWS.has(row.type)) continue;
    check('sessionId', isUuid(row.sessionId));
    check('cwd', isCwd(row.cwd));
    if (row.sessionId !== conversationId) continue;
    check('entrypoint', isNonblank(row.entrypoint));
    check('isSidechain', typeof row.isSidechain === 'boolean');
    check('agentName', !Object.hasOwn(row, 'agentName') || isNonblank(row.agentName));
    if (!INTERACTIVE.has(row.entrypoint) || row.isSidechain || row.agentName) continue;
    // Two folders can share one encoded name. Later rows may name another one: the agent changed folder.
    if (rows.length === 0 && row.cwd !== cwd) return null;
    check('uuid', isNonblank(row.uuid));
    check('parentUuid', row.parentUuid === null || isNonblank(row.parentUuid));
    if (seen.has(row.uuid)) {
      check('uuid', seen.get(row.uuid) === line);
      continue;
    }
    seen.set(row.uuid, line);
    for (const flag of FLAGS) check(flag, !Object.hasOwn(row, flag) || typeof row[flag] === 'boolean');
    rows.push({ line: index + 1, uuid: row.uuid, parentUuid: row.parentUuid, kind: 'none', ...READ_ROW[row.type](row, check) });
  }
  return rows;
}

/** Whether nothing was said before a prompt: its parents lead to the first row through none that is conversation. */
function beginsConversation(prompt, byUuid) {
  const passed = new Set();
  for (let row = prompt; row.parentUuid !== null;) {
    row = byUuid.get(row.parentUuid);
    if (row === undefined || row.kind !== 'none' || passed.has(row)) return false;
    passed.add(row);
  }
  return true;
}

/**
 * A turn lasts from one request to the next. Whatever else sets the agent to work in between (a finished
 * background task, another agent, a skill) works for that request: the turn runs again until the new
 * final message, which is then its reply. So how a turn ended is only told when the next request, the
 * end of the file or an interruption is reached, at the place of its last final message.
 *
 * Its first final message completes it under the id of the request. A later one is another completion, with a
 * reply nobody has seen yet, so the turn then goes by the id of the first row of that message.
 */
function replayConversation(rows, conversationId, cwd) {
  const events = [];
  const byUuid = new Map(rows.map(row => [row.uuid, row]));
  const ownerByRow = new Map();
  let fromStart = false;
  let asked = false;
  let turn = null;
  // Four places a row, so that what is appended later never moves an earlier event.
  const emit = (kind, line, place, turnId, fields = {}) => {
    const event = { kind, seq: line * 4 + place, turnId, ...fields };
    events.push(event);
    return event;
  };
  const begin = row => {
    turn = { id: row.uuid, completionId: row.uuid, prompts: [], message: null, final: null, working: true };
    ownerByRow.set(row.uuid, turn.id);
  };

  function endTurn(next) {
    if (turn === null) return;
    const { id, completionId, prompts, final, working } = turn;
    turn = null;
    if (final !== null && (next || !working)) {
      for (const event of prompts) event.turnId = completionId;
      const text = final.parts.join('\n');
      if (text.trim()) emit('reply', final.line, 1, completionId, { text });
      emit('completed', final.line, 2, completionId);
    } else if (next) emit('aborted', next.line, 0, id);
  }

  function onAssistant(row) {
    const owner = ownerByRow.get(row.parentUuid);
    if (turn === null || (owner !== undefined && owner !== turn.id)) {
      emit('gap', row.line, 3, row.uuid);
      ownerByRow.set(row.uuid, owner ?? null);
      return;
    }
    ownerByRow.set(row.uuid, turn.id);
    // One Claude message can be persisted as several rows sharing its id.
    if (turn.message?.id !== row.messageId) turn.message = { id: row.messageId, uuid: row.uuid, parts: [], line: row.line };
    const { message } = turn;
    if (row.text) message.parts.push(row.text);
    message.line = row.line;
    if (FINAL_STOPS.has(row.stop)) {
      if (turn.final !== null && turn.final !== message) turn.completionId = message.uuid;
      turn.final = message;
    }
    turn.working = turn.final !== message;
  }

  for (const row of rows) {
    if (row.kind === 'assistant') onAssistant(row);
    else if (row.kind === 'prompt' || row.kind === 'queued') {
      if (!asked) fromStart = beginsConversation(row, byUuid);
      asked = true;
      if (row.kind === 'prompt' || !turn?.working) {
        endTurn(row);
        begin(row);
      }
      turn.prompts.push(emit('prompt', row.line, 1, turn.id, { source: row.source, text: row.text }));
    } else if (row.kind === 'woken') {
      if (turn === null) begin(row);
      turn.working = true;
      turn.prompts.push(emit('prompt', row.line, 1, turn.id, { source: 'injected', text: row.text }));
    } else if (row.kind === 'reset') {
      endTurn(row);
      emit('reset', row.line, 1, row.uuid);
    } else if (row.kind === 'aborted') {
      if (turn !== null) emit('aborted', row.line, 0, turn.id);
      turn = null;
    } else if (row.kind === 'unplaced') emit('gap', row.line, 3, row.uuid);
  }
  endTurn(null);
  return events.length > 0 ? { conversationId, cwd, fromStart, events: events.sort((a, b) => a.seq - b.seq) } : null;
}

export function createClaudeReader({ home, fs }) {
  const root = path.join(home, '.claude/projects');
  const cache = new Map();
  function conversation({ conversationId, cwd }) {
    if (!isUuid(conversationId)) throw new Error('Claude conversation: invalid conversationId');
    if (!isCwd(cwd)) throw new Error('Claude conversation: invalid cwd');
    const file = path.join(root, encoded(cwd), `${conversationId}.jsonl`);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    const source = fs.readFileSync(file, 'utf8');
    const rows = transcriptRows(source, file, conversationId, cwd);
    return rows === null ? null : replayConversation(rows, conversationId, cwd);
  }
  return { conversation, list(cwds) {
    if (!fs.existsSync(root)) return { available: false, records: [] };
    const records = [];
    for (const cwd of cwds) {
      const dir = path.join(root, encoded(cwd));
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !UUID.test(path.basename(entry.name, '.jsonl')) || !entry.name.endsWith('.jsonl')) continue;
        const file = path.join(dir, entry.name);
        const stat = fs.statSync(file);
        const key = `${stat.mtimeMs}:${stat.size}`;
        let cached = cache.get(file);
        if (!cached || cached.key !== key) {
          const lines = fs.readFileSync(file, 'utf8').split('\n');
          let title = null; let custom = null; let firstPrompt = null; let updatedAt = 0; let interactive = false; let actualCwd = null; let step = false;
          for (let i = 0; i < lines.length; i++) {
            if (!lines[i].trim()) continue;
            let row;
            try { row = JSON.parse(lines[i]); } catch {
              // The last split segment has no terminating newline: Claude is still appending that record.
              // It is read on the next request, once the file's mtime/size change.
              if (i === lines.length - 1) break;
              throw new Error(`${file}:${i + 1}: invalid JSON`);
            }
            if (INTERACTIVE.has(row.entrypoint) && row.isSidechain !== true && !row.agentName && row.cwd === cwd) { interactive = true; actualCwd = row.cwd; }
            if (row.type === 'ai-title' && row.sessionId === path.basename(entry.name, '.jsonl')) title = sourceLabel(row.aiTitle, `${file}:${i + 1}`, 'aiTitle');
            if (row.type === 'custom-title' && row.sessionId === path.basename(entry.name, '.jsonl')) custom = sourceLabel(row.customTitle, `${file}:${i + 1}`, 'customTitle');
            if (INTERACTIVE.has(row.entrypoint) && !row.agentName && row.cwd === cwd && firstPrompt === null) {
              const raw = rawUserText(row);
              if (raw !== null) { firstPrompt = prompt(raw); step = isWorkflowStepPrompt(raw); }
            }
            if (INTERACTIVE.has(row.entrypoint) && row.cwd === cwd && row.timestamp !== undefined) {
              const ms = Date.parse(row.timestamp);
              if (!Number.isFinite(ms)) throw new Error(`${file}:${i + 1}: invalid timestamp`);
              updatedAt = Math.max(updatedAt, ms);
            }
          }
          const finalTitle = custom ?? title;
          cached = { key, record: !step && interactive && actualCwd && updatedAt && (finalTitle || firstPrompt) ? validateRecord({ cli: 'claude', conversationId: path.basename(entry.name, '.jsonl'), title: finalTitle, firstPrompt, cwd: actualCwd, updatedAt }, file) : null };
          cache.set(file, cached);
        }
        if (cached.record) records.push(cached.record);
      }
    }
    return { available: true, records };
  } };
}
