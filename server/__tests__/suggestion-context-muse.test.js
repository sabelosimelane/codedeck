import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMuseReader } from '../prompt-suggestions/readers/muse.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const cwd = '/projects/worktree';
const conversationId = '12345678-1234-4123-8123-123456789abc';
const other = '12345678-1234-4123-8123-123456789def';
const request = { conversationId, cwd };
const user = '  Exact submitted request 🧪\n' + 'request '.repeat(33);
const answer = '  Exact completed reply 🧪\n' + 'response '.repeat(33);
const event = (payload_type, payload, id = '') => ({ payload_type, payload, id });
const run = (run_id, kind, fields = {}, id = '') => event('runtime.session', {
  kind: 'run', run_id, event: { kind, ...fields },
}, id);
const accepted = (n, text, source_session_id = conversationId) => event('runtime.user_intent.accepted', {
  intent_id: `intent-${n}`, source_session_id, surface: 'main', semantic_kind: { kind: 'chat' },
  model_messages: [{ content: [{ kind: 'text', text }] }],
});
const start = n => run(`run-${n}`, 'started', { prompt: 'Transformed prompt preview' }, `start-${n}`);
const materialized = (n, patch = {}) => event('runtime.user_intent.materialized', {
  intent_id: `intent-${n}`, source_session_id: conversationId, outcome: {
    kind: 'top_level_turn_started', run_id: `run-${n}`, run_started_session_record_id: `start-${n}`, ...patch,
  },
});
const reply = (n, text, phase) => run(`run-${n}`, 'assistant_message_committed', {
  message_id: `reply-${n}-${phase ?? 'final'}`, text, ...(phase === undefined ? {} : { phase }),
});
const terminal = (n, result) => run(`run-${n}`, 'terminal', { terminal: result });
const header = [
  event('session.started', { previous_session_stream: null }),
  event('runtime.session.route_facts', { record: { cwd } }),
];

let home;
let reader;

function transcript(entries, { id = conversationId, suffix = '', first = 1 } = {}) {
  const folder = path.join(home, '.local/share/muse/sessions/2026/12/26', id);
  fs.mkdirSync(folder, { recursive: true });
  let seq = first;
  function record(entry) {
    const sequence = seq++;
    if (entry.retained_marker) {
      return { ...entry, position: { id: `record-${sequence}`, sequence }, stream: { kind: 'session', id } };
    }
    if (entry.skip_before) seq += entry.skip_before;
    return { ...entry, id: entry.id || `record-${sequence}`, sequence: seq - 1, stream: { kind: 'session', id } };
  }
  const lines = entries.map(entry => JSON.stringify(Array.isArray(entry)
    ? { children: entry.map(child => ({ record_json: JSON.stringify(record(child)) })) }
    : record(entry)));
  fs.writeFileSync(path.join(folder, 'session.jsonl'), lines.join('\n') + '\n' + suffix);
}

const turns = () => correlateTurns(reader.conversation(request));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'suggestions-muse-'));
  reader = createMuseReader({ home, fs });
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('Muse conversation JSONL reader', () => {
  it('links exact submitted and committed text by recorded ids across frames', () => {
    transcript([
      ...header, [accepted(1, user), start(1), materialized(1)],
      {
        retained_marker: 'omitted_live_only',
        omitted_record: {
          durability: 'ephemeral', omission_class: 'task_tool_delta_v1', payload_kind: 'task',
          payload_type: 'runtime.session', record_type: 'status',
        },
      },
      run('run-1', 'user_prompt_display', { prompt: '> fake prompt echo' }),
      reply(1, 'Progress commentary', 'commentary'),
      run('run-1', 'reasoning_summary_delta', { text: 'Reasoning progress' }),
      reply(1, answer), terminal(1, 'completed'),
      accepted(2, 'Follow-up'), start(2), materialized(2),
      run('run-2', 'user_prompt_display', { prompt: 'Redraw\n> fake prompt' }),
      reply(2, 'Follow-up answer'), terminal(2, 'completed'),
    ], { suffix: '{"partial":' });
    transcript(header, { id: other });

    expect(turns()).toMatchObject({
      conversationId, cwd, fromStart: true, continuous: true,
      turns: [
        { turnId: 'run-1', user, assistant: answer, status: 'completed' },
        { turnId: 'run-2', user: 'Follow-up', assistant: 'Follow-up answer', status: 'completed' },
      ],
    });
    expect(reader.conversation({ conversationId: other, cwd })).toBeNull();
  });

  it('withholds cancelled text and leaves an unterminated turn running', () => {
    transcript([
      ...header, accepted(1, 'Interrupted'), start(1), materialized(1),
      reply(1, 'Unusable'), terminal(1, 'cancelled'),
      accepted(2, 'Pending'), start(2), materialized(2), reply(2, 'Not finished'),
    ]);
    expect(turns().turns).toMatchObject([
      { user: 'Interrupted', assistant: null, status: 'aborted' },
      { user: 'Pending', assistant: null, status: 'running' },
    ]);
  });

  it('does not use titles, forged start links or unrelated prompts to complete a turn', () => {
    transcript([...header, event('session.name.changed', { name: 'Same title' })]);
    expect(reader.conversation(request)).toBeNull();
    transcript([...header, accepted(1, user), start(1), materialized(1, { run_started_session_record_id: 'wrong' }), reply(1, answer), terminal(1, 'completed')]);
    expect(turns()).toMatchObject({ continuous: false, turns: [] });
    expect(reader.conversation({ ...request, cwd: '/wrong/worktree' })).toBeNull();
    expect(reader.conversation({ ...request, conversationId: other })).toBeNull();
    expect(() => reader.conversation({ ...request, cwd: 'relative' })).toThrow(/invalid cwd/);
    expect(() => reader.conversation({ ...request, conversationId: '..' })).toThrow(/invalid conversationId/);
  });

  it('rejects a materialization that appears after the run terminal event', () => {
    transcript([
      ...header, accepted(1, user), start(1),
      reply(1, answer), terminal(1, 'completed'), materialized(1),
    ]);
    expect(turns()).toMatchObject({ continuous: false, turns: [] });
  });

  it('does not infer the original objective when a prefix or previous session is missing', () => {
    const records = [header[1], accepted(1, user), start(1), materialized(1), reply(1, answer), terminal(1, 'completed')];
    transcript([header[0], ...records], { first: 10 });
    expect(turns().fromStart).toBe(false);
    transcript([event('session.started', { previous_session_stream: { kind: 'session', id: other } }), ...records]);
    expect(turns().fromStart).toBe(false);
  });

  it('starts fresh after an explicitly linked clear and withholds if retained evidence has a gap', () => {
    const stream = id => ({ id, kind: 'session' });
    const clear = event('runtime.session_start.intake_v3', { payload: {
      activation_source: 'clear', session_stream: stream(conversationId), previous_session_stream: stream(other),
    } });
    const entries = [
      clear, event('session.started', { previous_session_stream: stream(other) }), header[1],
      accepted(1, user), start(1), materialized(1), reply(1, answer), terminal(1, 'completed'),
    ];
    transcript(entries);
    expect(turns()).toMatchObject({ fromStart: true, continuous: true });
    transcript(entries.map(entry => entry.payload_type === 'runtime.user_intent.materialized' ? { ...entry, skip_before: 1 } : entry));
    expect(turns()).toMatchObject({ fromStart: true, continuous: false });
  });

  it('withholds if a typed intent is delivered into an ongoing run without a separate top-level reply', () => {
    transcript([
      ...header, accepted(1, user), start(1), materialized(1),
      accepted(2, 'Correction during run'),
      materialized(2, { kind: 'active_run_delivery', run_id: 'run-1', delivery_record_id: 'delivery-2' }),
      reply(1, answer), terminal(1, 'completed'),
    ]);
    expect(turns().turns).toMatchObject([{ user, assistant: null, status: 'aborted' }]);
  });

  it.each([
    ['invalid JSON', '{broken}\n', /session.jsonl:3: invalid JSON/],
    ['invalid frame', '{"children":[{"record_json":7}]}\n', /session.jsonl:3: invalid record_json/],
  ])('rejects a complete line containing %s', (_name, suffix, error) => {
    transcript(header, { suffix });
    expect(() => reader.conversation(request)).toThrow(error);
  });

  it.each([
    [accepted(1, { private: 'do not quote' }), /session.jsonl:3: invalid text/],
    [materialized(1, { run_id: 4 }), /session.jsonl:3: invalid run_id/],
    [terminal(1, 'visually idle'), /session.jsonl:3: invalid terminal/],
    [reply(1, 'result', 42), /session.jsonl:3: invalid phase/],
  ])('validates fields in recognized records', (record, error) => {
    transcript([...header, record]);
    expect(() => reader.conversation(request)).toThrow(error);
  });
});
