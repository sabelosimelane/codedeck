import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

export const PROVIDER_COMMANDS = {
  claude: '2.1.321', codex: 'codex', cursor: 'cursor-agent', agy: 'agy',
  opencode: 'opencode', muse: 'muse', kiro: 'kiro-cli', aider: 'aider',
};

/** Fixtures accept [request, reply, 'aborted'] and named interrupted turns. */
export function turnTuple(turn) {
  return Array.isArray(turn) ? turn : [turn.request, turn.reply ?? null, turn.interrupted ? 'aborted' : undefined];
}

// What each CLI writes for a conversation. `write` answers the process and the open files of its tab,
// with the file that holds the conversation; `missing` and `malformed` then damage that file.
const jsonl = rows => rows.map(row => `${JSON.stringify(row)}\n`).join('');
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.new`, text);
  fs.renameSync(`${file}.new`, file);
  return file;
}
const append = text => ({ run }) => fs.appendFileSync(run.file, text);
const notJson = append('timer, not JSON\n');
function inDatabase(file, sql) {
  const db = new Database(file);
  try { db.exec(sql); } finally { db.close(); }
}
const removed = { change: ({ run }) => fs.rmSync(run.file), expected: { state: 'withheld', reason: 'missing_objective' } };
const withheld = (reason, change) => ({ change, expected: { state: 'withheld', reason } });

export const PROVIDER_FIXTURES = {
  claude: {
    write({ home, cwd, pid, id, turns, resume }) {
      put(path.join(home, `.claude/sessions/${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd, entrypoint: 'cli' }));
      let count = 0;
      const row = (type, message, extra) => {
        count += 1;
        return { type, ...extra, sessionId: id, cwd, entrypoint: 'cli', isSidechain: false, timestamp: '2026-01-02T03:04:05Z', uuid: `row-${count}`, parentUuid: count === 1 ? null : `row-${count - 1}`, message };
      };
      const rows = [row('attachment', undefined, { attachment: { type: 'hook_success' } }), ...turns.map(turnTuple).flatMap(([user, reply, outcome], index) => [
        row('user', { role: 'user', content: user }, { origin: { kind: 'human' }, promptSource: 'typed' }),
        row('assistant', { role: 'assistant', id: `tool-${index}`, stop_reason: 'tool_use', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use' }] }),
        ...(outcome === 'aborted' ? [row('user', { role: 'user', content: '[Request interrupted by user]' }, {})]
          : reply === null ? [] : [row('assistant', { role: 'assistant', id: `final-${index}`, stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] })]),
      ])];
      const file = put(path.join(home, '.claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`), jsonl(rows));
      return { file, argv: ['claude', ...(resume ? ['--resume', id] : [])] };
    },
    missing: removed,
    malformed: notJson,
  },
  codex: {
    write({ home, cwd, id, turns, resume }) {
      const event = (type, turnId, extra) => ({ type: 'event_msg', payload: { type, turn_id: turnId, ...extra } });
      const item = (turnId, value) => event('item_completed', turnId, { thread_id: id, item: value });
      const rows = [
        { type: 'session_meta', payload: { id, cwd, source: 'cli', history_mode: 'paginated' } },
        ...turns.map(turnTuple).flatMap(([user, reply, outcome], index) => [
          event('task_started', `turn-${index}`),
          item(`turn-${index}`, { type: 'UserMessage', content: [{ type: 'text', text: user }] }),
          item(`turn-${index}`, { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'Text', text: 'Looking.' }] }),
          ...(outcome === 'aborted' ? [event('turn_aborted', `turn-${index}`, { reason: 'interrupted' })]
            : reply === null ? [] : [
              item(`turn-${index}`, { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: reply }] }),
              event('task_complete', `turn-${index}`),
            ]),
        ]),
      ];
      const file = put(path.join(home, `.codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${id}.jsonl`), jsonl(rows.map((row, ordinal) => ({ ordinal, ...row }))));
      return { file, files: [file], argv: ['codex', ...(resume ? ['resume', id] : [])] };
    },
    missing: withheld('incomplete_history', ({ run }) => {
      const lines = fs.readFileSync(run.file, 'utf8').split('\n');
      fs.writeFileSync(run.file, lines.filter((_, index) => index !== 3).join('\n'));
    }),
    malformed: notJson,
  },
  cursor: {
    write({ home, cwd, id, turns }) {
      put(path.join(home, `.cursor/chats/group/${id}/meta.json`), JSON.stringify({ cwd, title: 'Title only', updatedAtMs: 1, hasConversation: true }));
      const message = (role, ...texts) => ({ role, message: { content: texts.map(text => ({ type: 'text', text })) } });
      const rows = turns.map(turnTuple).flatMap(([user, reply, outcome]) => [
        message('user', `<user_query>${user}</user_query>`),
        message('assistant', 'Looking.'),
        ...(outcome === 'aborted' ? [{ type: 'turn_ended', status: 'cancelled' }]
          : reply === null ? [] : [message('assistant', reply), { type: 'turn_ended', status: 'success' }]),
      ]);
      const project = cwd.slice(1).replace(/[^a-zA-Z0-9]+/g, '-');
      return { file: put(path.join(home, `.cursor/projects/${project}/agent-transcripts/${id}/${id}.jsonl`), jsonl(rows)), argv: ['cursor-agent', '--resume', id] };
    },
    missing: withheld('missing_reply', append(jsonl([{ role: 'user', message: { content: [{ type: 'text', text: '<user_query>And now?</user_query>' }] } }, { type: 'turn_ended', status: 'success' }]))),
    malformed: notJson,
  },
  agy: {
    write({ home, cwd, id, turns }) {
      const root = path.join(home, '.gemini/antigravity-cli');
      fs.mkdirSync(root, { recursive: true });
      const db = new Database(path.join(root, 'conversation_summaries.db'));
      db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT, nesting_depth INTEGER)');
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, 0)').run(id, 'Title only', JSON.stringify([pathToFileURL(cwd).href]), '2026-01-02T03:04:05Z');
      db.close();
      const rows = turns.map(turnTuple).flatMap(([user, reply, outcome]) => [
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>${user}</USER_REQUEST>` },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Looking.', tool_calls: [{ name: 'read' }] },
        ...(outcome === 'aborted' ? [{ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR' }]
          : reply === null ? [] : [{ type: 'PLANNER_RESPONSE', source: 'MODEL', content: reply }]),
      ]).map((row, step_index) => ({ step_index, status: 'DONE', created_at: '2026-01-02T03:04:05Z', ...row }));
      return { file: put(path.join(root, `brain/${id}/.system_generated/logs/transcript_full.jsonl`), jsonl(rows)), argv: ['agy', '--conversation', id] };
    },
    missing: removed,
    malformed: notJson,
  },
  opencode: {
    write({ home, cwd, id, turns }) {
      const session = `ses_${id.slice(0, 8)}`;
      const file = path.join(home, '.local/share/opencode/opencode.db');
      const said = turns.map(turnTuple).flatMap(([user, reply, outcome], index) => {
        const asked = `msg_${id.slice(0, 8)}n${index}`;
        const answer = (finish, text) => [{ role: 'assistant', parentID: asked, finish, time: { completed: 20 } }, text];
        const final = outcome === 'aborted' ? [[`${asked}b`, { role: 'assistant', parentID: asked, time: {}, error: {} }, '']]
          : reply === null ? [] : [[`${asked}b`, ...answer('stop', reply)]];
        return [[asked, { role: 'user' }, user], [`${asked}a`, ...answer('tool-calls', 'Looking.')], ...final];
      });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const db = new Database(file);
      db.exec(`
        CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT);
        CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
      `);
      db.prepare('INSERT OR REPLACE INTO session VALUES (?, NULL, ?, ?)').run(session, cwd, 'Title only');
      db.prepare('DELETE FROM part WHERE session_id = ?').run(session);
      db.prepare('DELETE FROM message WHERE session_id = ?').run(session);
      said.forEach(([message, data, text], index) => {
        db.prepare('INSERT OR REPLACE INTO message VALUES (?, ?, ?, ?)').run(message, session, index, JSON.stringify(data));
        db.prepare('INSERT OR REPLACE INTO part VALUES (?, ?, ?, ?)').run(`prt_${message}`, message, session, JSON.stringify({ type: 'text', text }));
      });
      db.close();
      return { file, argv: ['opencode', '--session', session] };
    },
    // The last answer goes on naming a request that is no longer there.
    missing: withheld('incomplete_history', ({ run, id }) => {
      const db = new Database(run.file);
      try {
        const session = `ses_${id.slice(0, 8)}`;
        db.prepare("DELETE FROM message WHERE id = (SELECT id FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'user' ORDER BY time_created DESC LIMIT 1)").run(session);
      } finally { db.close(); }
    }),
    malformed: ({ run }) => inDatabase(run.file, "UPDATE message SET data = 'timer, not JSON' WHERE id LIKE '%n2'"),
  },
  muse: {
    write({ home, cwd, socket, paneId, pid, id, turns, resume, after }) {
      const stream = value => ({ kind: 'session', id: value });
      const previous = after ? stream(after) : null;
      const event = (payload_type, payload, record) => ({ payload_type, payload, record });
      const run = (index, kind, fields, record) => event('runtime.session', { kind: 'run', run_id: `run-${index}`, event: { kind, ...fields } }, record);
      const rows = [
        ...(after ? [event('runtime.session_start.intake_v3', { payload: { activation_source: 'clear', session_stream: stream(id), previous_session_stream: previous } })] : []),
        event('session.started', { previous_session_stream: previous }),
        event('runtime.session.route_facts', { record: { cwd, pid, tmux_pane: paneId, tmux_socket_path: socket } }),
        ...turns.map(turnTuple).flatMap(([user, reply, outcome], index) => [
          event('runtime.user_intent.accepted', { intent_id: `intent-${index}`, source_session_id: id, surface: 'main', semantic_kind: { kind: 'chat' }, model_messages: [{ content: [{ kind: 'text', text: user }] }] }),
          run(index, 'started', { prompt: 'Preview' }, `start-${index}`),
          event('runtime.user_intent.materialized', { intent_id: `intent-${index}`, source_session_id: id, outcome: { kind: 'top_level_turn_started', run_id: `run-${index}`, run_started_session_record_id: `start-${index}` } }),
          run(index, 'assistant_message_committed', { message_id: `note-${index}`, text: 'Looking.', phase: 'commentary' }),
          ...(outcome === 'aborted' ? [run(index, 'terminal', { terminal: 'cancelled' })]
            : reply === null ? [] : [
              run(index, 'assistant_message_committed', { message_id: `reply-${index}`, text: reply }),
              run(index, 'terminal', { terminal: 'completed' }),
            ]),
        ]),
      ].map(({ record, ...row }, index) => ({ ...row, id: record ?? `record-${index + 1}`, sequence: index + 1, stream: stream(id) }));
      return { file: put(path.join(home, `.local/share/muse/sessions/2026/01/02/${id}/session.jsonl`), jsonl(rows)), argv: ['muse', ...(resume ? ['resume', id] : [])] };
    },
    missing: withheld('incomplete_history', ({ run }) => {
      const lines = fs.readFileSync(run.file, 'utf8').split('\n');
      fs.writeFileSync(run.file, lines.filter((_, index) => index !== 5).join('\n'));
    }),
    malformed: notJson,
  },
  kiro: {
    write({ home, cwd, id, turns }) {
      const text = data => ({ kind: 'text', data });
      const record = (kind, message_id, ...content) => ({ version: 'v1', kind, data: { message_id, content } });
      const tool = index => ({ toolUseId: `tool-${index}` });
      const rows = turns.map(turnTuple).flatMap(([user, reply, outcome], index) => [
        record('Prompt', `p${index}`, text(user)),
        record('AssistantMessage', `a${index}`, text('Looking.'), { kind: 'toolUse', data: { ...tool(index), name: 'shell', input: {} } }),
        record('ToolResults', `r${index}`, { kind: 'toolResult', data: { ...tool(index), content: [text('output')], status: 'success' } }),
        ...(reply === null || outcome === 'aborted' ? [] : [record('AssistantMessage', `b${index}`, text(reply))]),
      ]);
      const ends = turns.map(turnTuple).flatMap(([, reply, outcome], index) => {
        if (reply === null && outcome !== 'aborted') return [];
        const aborted = outcome === 'aborted';
        return [{ message_ids: [`p${index}`, `a${index}`, `r${index}`, aborted ? null : `b${index}`],
          end_reason: aborted ? 'Cancelled' : 'UserTurnEnd', end_timestamp: '2026-01-02T03:04:05Z' }];
      });
      const folder = path.join(home, '.kiro/sessions/cli');
      put(path.join(folder, `${id}.json`), JSON.stringify({ session_id: id, cwd, title: 'Title only', parent_session_id: null, session_state: { version: 'v1', conversation_metadata: { user_turn_metadatas: ends } } }));
      return { file: put(path.join(folder, `${id}.jsonl`), jsonl(rows)), argv: ['kiro-cli', 'chat', '--resume-id', id] };
    },
    missing: removed,
    malformed: notJson,
  },
  aider: {
    write({ cwd, id, turns, after }) {
      const file = path.join(cwd, `.aider.${after ?? id}.md`);
      const said = turns.map(turnTuple).map(([user, reply, outcome]) => {
        const prompt = `\n${user.split('\n').map(line => `#### ${line}  \n`).join('')}\n`;
        if (outcome === 'aborted') return `${prompt.slice(0, -1)}> ^C again to exit  \n`;
        if (reply === null) return prompt;
        return `${prompt}${reply}\n\n> Tokens: 1.2k sent, 30 received.  \n`;
      }).join('');
      // /clear goes on in the same section of the same file.
      if (after) fs.appendFileSync(file, `\n#### /clear  \n> All chat history cleared.  \n${said}`);
      else put(file, `\n# aider chat started at 2026-01-02 03:04:0${id[0]}\n\n> Aider v0.90.0  \n${said}`);
      return { file, argv: ['python3.12', '/opt/bin/aider', '--chat-history-file', file] };
    },
    missing: withheld('missing_reply', append('\n#### And now?  \n> Tokens: 1.2k sent, 0 received.  \n')),
    // Any text is Markdown; bytes that are no text are not.
    malformed: append(Buffer.from('\ntimer \xff\n', 'latin1')),
  },
};

