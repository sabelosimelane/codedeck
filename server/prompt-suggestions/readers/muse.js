import path from 'node:path';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isText = value => typeof value === 'string' && value.isWellFormed();
const isId = value => isText(value) && value.trim() !== '' && !value.includes('\0');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isDirectory = value => isText(value) && path.isAbsolute(value) && !value.includes('\0');

function requireField(at, field, valid) {
  if (!valid) throw new Error(`${at}: invalid ${field}`);
}

function parse(at, text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw new Error(`${at}: invalid JSON`);
  }
  requireField(at, 'record', isObject(record));
  return record;
}

function findFile(fs, root, conversationId) {
  if (!fs.existsSync(root)) return null;
  let folders = [root];
  for (let depth = 0; depth < 3; depth += 1) {
    folders = folders.flatMap(folder => fs.readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map(entry => path.join(folder, entry.name)));
  }
  const files = folders.flatMap(folder => {
    const entry = fs.readdirSync(folder, { withFileTypes: true })
      .find(entry => entry.name === conversationId && entry.isDirectory());
    if (!entry) return [];
    const session = path.join(folder, entry.name);
    const transcript = fs.readdirSync(session, { withFileTypes: true })
      .find(entry => entry.name === 'session.jsonl' && entry.isFile());
    return transcript ? [path.join(session, transcript.name)] : [];
  });
  requireField(root, 'duplicate session directories', files.length <= 1);
  return files[0] ?? null;
}

function readRecords(fs, file, conversationId) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  // An append in progress may leave a partial last line.
  return lines.slice(0, -1).flatMap((text, index) => {
    const at = `${file}:${index + 1}`;
    const envelope = parse(at, text);
    let records = [envelope];
    if (Object.hasOwn(envelope, 'children')) {
      requireField(at, 'children', Array.isArray(envelope.children));
      records = envelope.children.map(child => {
        requireField(at, 'record_json', isObject(child) && isText(child.record_json));
        return parse(at, child.record_json);
      });
    }
    return records.map(record => normalizeRecord(at, record, conversationId));
  }).filter(record => record.ownStream);
}

function normalizeRecord(at, record, conversationId) {
  const { stream } = record;
  requireField(at, 'stream', isObject(stream));
  requireField(at, 'stream.kind', isId(stream.kind));
  requireField(at, 'stream.id', isId(stream.id));
  const ownStream = stream.kind === 'session' && stream.id === conversationId;
  if (Object.hasOwn(record, 'retained_marker')) {
    requireField(at, 'retained_marker', record.retained_marker === 'omitted_live_only');
    requireField(at, 'position', isObject(record.position));
    requireField(at, 'position.id', isId(record.position.id));
    requireField(at, 'position.sequence', Number.isSafeInteger(record.position.sequence) && record.position.sequence > 0);
    const omitted = record.omitted_record;
    requireField(at, 'omitted_record', isObject(omitted));
    requireField(at, 'omitted_record.durability', omitted.durability === 'ephemeral');
    requireField(at, 'omitted_record.omission_class', omitted.omission_class === 'task_tool_delta_v1');
    requireField(at, 'omitted_record.payload_kind', omitted.payload_kind === 'task');
    requireField(at, 'omitted_record.payload_type', omitted.payload_type === 'runtime.session');
    requireField(at, 'omitted_record.record_type', omitted.record_type === 'status');
    return { at, ownStream, sequence: record.position.sequence, type: 'omitted_live_only' };
  }

  const { id, sequence, payload_type: type, payload } = record;
  requireField(at, 'id', isId(id));
  requireField(at, 'sequence', Number.isSafeInteger(sequence) && sequence > 0);
  requireField(at, 'payload_type', isId(type));
  requireField(at, 'payload', isObject(payload));
  return { at, id, sequence, ownStream, type, payload };
}

function streamId(at, field, stream) {
  requireField(at, field, isObject(stream));
  requireField(at, `${field}.kind`, stream.kind === 'session');
  requireField(at, `${field}.id`, isId(stream.id) && UUID.test(stream.id));
  return stream.id;
}

function sessionIdentity(records, conversationId) {
  let cwd = null;
  let started = false;
  let previousId = null;
  let clearFrom = null;
  let previousSequence = 0;
  let hasGap = false;
  for (const { at, sequence, type, payload } of records) {
    requireField(at, 'sequence order', sequence > previousSequence);
    if (previousSequence > 0 && sequence > previousSequence + 1) hasGap = true;
    previousSequence = sequence;
    if (type === 'runtime.session.route_facts') {
      requireField(at, 'cwd', isObject(payload.record) && isDirectory(payload.record.cwd));
      cwd = payload.record.cwd;
    } else if (type === 'session.started') {
      const previous = payload.previous_session_stream;
      previousId = previous === null ? null : streamId(at, 'previous_session_stream', previous);
      started = true;
    } else if (type === 'runtime.session_start.intake_v3') {
      const intake = payload.payload;
      requireField(at, 'intake activation_source', isObject(intake) && isId(intake.activation_source));
      if (intake.activation_source !== 'clear') continue;
      requireField(at, 'intake session_stream', streamId(at, 'session_stream', intake.session_stream) === conversationId);
      clearFrom = streamId(at, 'previous_session_stream', intake.previous_session_stream);
    }
  }
  return { cwd, fromStart: records[0]?.sequence === 1 && started && (previousId === null || clearFrom === previousId), hasGap };
}

function readIntent({ at, payload }, conversationId) {
  requireField(at, 'intent_id', isId(payload.intent_id));
  requireField(at, 'source_session_id', isId(payload.source_session_id) && UUID.test(payload.source_session_id));
  requireField(at, 'surface', isId(payload.surface));
  requireField(at, 'semantic_kind', isObject(payload.semantic_kind) && isId(payload.semantic_kind.kind));
  if (payload.source_session_id !== conversationId || payload.surface !== 'main' || payload.semantic_kind.kind !== 'chat') return null;
  requireField(at, 'model_messages', Array.isArray(payload.model_messages));
  const pieces = payload.model_messages.flatMap(message => {
    requireField(at, 'content', isObject(message) && Array.isArray(message.content));
    return message.content.flatMap(block => {
      requireField(at, 'content.kind', isObject(block) && isId(block.kind));
      if (block.kind !== 'text') return [];
      requireField(at, 'text', isText(block.text));
      return [block.text];
    });
  });
  return { id: payload.intent_id, text: pieces.join('\n\n') };
}

function readLink({ at, payload }, conversationId) {
  requireField(at, 'intent_id', isId(payload.intent_id));
  requireField(at, 'source_session_id', isId(payload.source_session_id) && UUID.test(payload.source_session_id));
  const outcome = payload.outcome;
  requireField(at, 'outcome.kind', isObject(outcome) && isId(outcome.kind));
  if (payload.source_session_id !== conversationId) return null;
  if (outcome.kind === 'active_run_delivery') {
    requireField(at, 'run_id', isId(outcome.run_id));
    return { startId: null, runId: outcome.run_id, intentId: payload.intent_id };
  }
  if (outcome.kind !== 'top_level_turn_started') return null;
  requireField(at, 'run_id', isId(outcome.run_id));
  requireField(at, 'run_started_session_record_id', isId(outcome.run_started_session_record_id));
  return { startId: outcome.run_started_session_record_id, runId: outcome.run_id, intentId: payload.intent_id };
}

function readRun({ at, id, payload }) {
  requireField(at, 'kind', isId(payload.kind));
  if (payload.kind !== 'run') return null;

  const event = payload.event;
  requireField(at, 'event.kind', isObject(event) && isId(event.kind));
  const kind = event.kind;
  if (kind !== 'started' && kind !== 'assistant_message_committed' && kind !== 'terminal') return null;
  const turnId = payload.run_id;
  requireField(at, 'run_id', isId(turnId));
  if (kind === 'started') return { kind, turnId, recordId: id };
  if (kind === 'terminal') {
    requireField(at, 'terminal', ['completed', 'cancelled', 'failed'].includes(event.terminal));
    return { kind: event.terminal === 'completed' ? 'completed' : 'aborted', turnId };
  }

  requireField(at, 'message_id', isId(event.message_id));
  requireField(at, 'text', isText(event.text));
  requireField(at, 'phase', !Object.hasOwn(event, 'phase') || event.phase === 'commentary' || event.phase === 'final');
  return event.phase === 'commentary' ? null : { kind: 'reply', turnId, text: event.text, messageId: event.message_id };
}

function collectEvents(records, conversationId) {
  const intents = new Map();
  const starts = new Map();
  const ended = new Set();
  const links = new Map();
  const interrupted = new Set();
  const gaps = new Set();
  const timeline = [];
  for (const record of records) {
    if (record.type === 'runtime.user_intent.accepted') {
      const intent = readIntent(record, conversationId);
      if (intent) intents.set(intent.id, intent.text);
    } else if (record.type === 'runtime.user_intent.materialized') {
      const link = readLink(record, conversationId);
      if (!link) continue;
      const { runId, intentId, startId } = link;
      if (startId === null) {
        if (intents.has(intentId)) interrupted.add(runId);
      } else if (starts.get(runId) !== startId || ended.has(runId) || !intents.has(intentId) || links.has(runId)) {
        gaps.add(runId);
      } else {
        links.set(runId, intents.get(intentId));
      }
    } else if (record.type === 'runtime.session') {
      const event = readRun(record);
      if (!event) continue;
      if (event.kind === 'started') {
        if (starts.has(event.turnId)) gaps.add(event.turnId);
        starts.set(event.turnId, event.recordId);
      } else if (event.kind === 'completed' || event.kind === 'aborted') {
        ended.add(event.turnId);
      }
      timeline.push(event);
    }
  }

  const events = [];
  const replyIds = new Set();
  const add = (kind, turnId, extra) => events.push({ kind, seq: events.length, turnId, ...extra });
  const closed = new Set();
  for (const event of timeline) {
    const { kind, turnId } = event;
    if (!links.has(turnId) || gaps.has(turnId)) continue;
    if (kind === 'started') {
      // Also without text, an image for one: readIntent passes only what the user sent.
      add('prompt', turnId, { text: links.get(turnId), source: 'typed' });
    } else if (closed.has(turnId)) {
      gaps.add(turnId);
    } else if (kind === 'reply') {
      const key = JSON.stringify([turnId, event.messageId]);
      if (!interrupted.has(turnId) && !replyIds.has(key)) add('reply', turnId, { text: event.text });
      replyIds.add(key);
    } else {
      closed.add(turnId);
      add(interrupted.has(turnId) ? 'aborted' : kind, turnId);
    }
  }
  for (const turnId of gaps) add('gap', turnId);

  // A committed message on an open run is provisional until the run terminates successfully.
  return events.filter(event => event.kind !== 'reply' || closed.has(event.turnId));
}

export function createMuseReader({ home, fs }) {
  const root = path.join(home, '.local/share/muse/sessions');
  return {
    conversation({ conversationId, cwd }) {
      requireField(root, 'conversationId', isId(conversationId) && UUID.test(conversationId));
      requireField(root, 'cwd', isDirectory(cwd));
      const file = findFile(fs, root, conversationId);
      if (!file) return null;
      const records = readRecords(fs, file, conversationId);
      const identity = sessionIdentity(records, conversationId);
      if (identity.cwd !== cwd) return null;
      const events = collectEvents(records, conversationId);
      if (identity.hasGap) events.push({ kind: 'gap', seq: (events.at(-1)?.seq ?? -1) + 1, turnId: conversationId });
      return events.length ? { conversationId, cwd, fromStart: identity.fromStart, events } : null;
    },
  };
}
