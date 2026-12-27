import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHistory } from '../agent-history/index.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const id = '12345678-1234-4234-8234-123456789abc';
const otherId = '22345678-1234-4234-8234-123456789abc';
const cwd = '/repo/demo';
const first = '  Compare the output.\n' + '🐈'.repeat(215) + '\nKeep spacing.  ';
const final = '  Exact reply\n' + 'λ'.repeat(225) + '\n';

const event = (type, turnId, extra = {}) => ({ type: 'event_msg', payload: { type, turn_id: turnId, ...extra } });
const item = (turnId, value, thread = id) => event('item_completed', turnId, { thread_id: thread, item: { id: 'item', ...value } });
const user = (turnId, ...texts) => item(turnId, { type: 'UserMessage', content: texts.map(text => ({ type: 'text', text, text_elements: [] })) });
const agent = (turnId, text, phase = 'final_answer') => item(turnId, { type: 'AgentMessage', phase, content: [{ type: 'Text', text }] });
const message = (role, text) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } });
const started = turnId => event('task_started', turnId);
const completed = turnId => event('task_complete', turnId, { last_agent_message: 'not used' });
const aborted = turnId => event('turn_aborted', turnId, { reason: 'interrupted' });
const meta = (extra = {}) => ({ type: 'session_meta', payload: { id, cwd, source: 'cli', history_mode: 'paginated', ...extra } });

let home, folder, rollout, reader;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-context-'));
  folder = path.join(home, '.codex/sessions/2026/01/02');
  rollout = path.join(folder, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  fs.mkdirSync(folder, { recursive: true });
  const db = new Database(path.join(home, '.codex/state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, name TEXT, first_user_message TEXT, recency_at_ms INTEGER, source TEXT, archived INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, cwd, 'Title only', first, 1, 'cli', 0);
  db.close();
  reader = createAgentHistory({ home, fs, Database }).readers.codex;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const lines = rows => rows.map((row, ordinal) => JSON.stringify({ timestamp: '2026-01-02T03:04:05Z', ordinal, ...row }) + '\n').join('');
const write = (rows, tail = '', file = rollout) => fs.writeFileSync(file, lines(rows) + tail);
const read = (conversationId = id, folderPath = cwd) => reader.conversation({ conversationId, cwd: folderPath });
const correlated = () => correlateTurns(read());
const pairs = () => correlated().turns.map(({ user: asked, assistant, status }) => [asked, assistant, status]);
const one = (...rows) => [meta(), started('a'), user('a', 'First'), ...rows];

describe('Codex conversation replay', () => {
  it('pairs the exact full prompt with the final answer of its own turn', () => {
    write([
      meta(), message('developer', 'rules'), message('user', '# AGENTS.md instructions'), started('a'),
      message('user', first), user('a', first), agent('a', 'I will look first.', 'commentary'),
      message('assistant', final), agent('a', final), completed('a'),
      started('b'), user('b', 'Interrupted'), agent('b', 'Half', 'commentary'), aborted('b'),
      started('c'), user('c', 'Follow up'), agent('c', 'Full follow up'), completed('c'),
      started('d'), user('d', 'In progress'), agent('d', 'Working', 'commentary'),
    ], '{"unfinished');
    expect(read()).toMatchObject({ conversationId: id, cwd, fromStart: true });
    expect(correlated().continuous).toBe(true);
    expect(pairs()).toEqual([
      [first, final, 'completed'], ['Interrupted', null, 'aborted'],
      ['Follow up', 'Full follow up', 'completed'], ['In progress', null, 'running'],
    ]);
    expect(correlated().turns.map(turn => turn.turnId)).toEqual(['a', 'b', 'c', 'd']);
    expect(reader.list([cwd]).records[0].firstPrompt).not.toBe(first);
  });

  it('never takes commentary for the answer', () => {
    write(one(agent('a', 'Only commentary', 'commentary'), completed('a')));
    expect(pairs()).toEqual([['First', null, 'completed']]);
  });

  it('takes no answer from before a message the user added to the running turn', () => {
    write(one(agent('a', 'Early answer'), user('a', 'Local only'), completed('a')));
    expect(pairs()).toEqual([['First\n\nLocal only', null, 'completed']]);
    write(one(agent('a', 'Early answer'), user('a', 'Local only'), agent('a', 'Late answer'), completed('a')));
    expect(pairs()).toEqual([['First\n\nLocal only', 'Late answer', 'completed']]);
  });

  it('keeps the text of a message that also has an image', () => {
    const withImage = user('a', 'Compare');
    withImage.payload.item.content.push({ type: 'local_image', path: '/srv/shot.png' });
    write([meta(), withImage, agent('a', 'Same'), completed('a')]);
    expect(pairs()).toEqual([['Compare', 'Same', 'completed']]);
  });

  it('goes on after a compaction, whose summary is nobody\'s text', () => {
    write(one(agent('a', 'Done'), completed('a'),
      started('compact'), { type: 'compacted', payload: { message: 'Summary', replacement_history: [] } }, item('compact', { type: 'ContextCompaction' }), completed('compact'),
      user('b', 'Next'), agent('b', 'Next done'), completed('b')));
    expect(correlated().continuous).toBe(true);
    expect(pairs()).toEqual([['First', 'Done', 'completed'], ['Next', 'Next done', 'completed']]);
  });

  it('sets rolled back turns aside', () => {
    write(one(agent('a', 'Done'), completed('a'), user('b', 'Wrong way'), agent('b', 'Went'), completed('b'),
      event('thread_rolled_back', undefined, { num_turns: 1 }), user('c', 'Right way'), agent('c', 'Good'), completed('c')));
    expect(pairs()).toEqual([['First', 'Done', 'completed'], ['Wrong way', null, 'aborted'], ['Right way', 'Good', 'completed']]);
  });

  it('reports an answer without a recorded request, a missing row and a missing start as gaps', () => {
    write(one(agent('a', 'Done'), completed('a'), agent('b', 'Nobody asked'), completed('b')));
    expect(correlated().continuous).toBe(false);

    const rows = lines(one(agent('a', 'Done'), completed('a'))).split('\n');
    fs.writeFileSync(rollout, rows.filter((_, index) => index !== 3).join('\n'));
    expect(correlated()).toMatchObject({ fromStart: true, continuous: false });

    write([meta({ forked_from_id: otherId }), user('a', 'First'), agent('a', 'Done'), completed('a')]);
    expect(correlated().fromStart).toBe(false);
    fs.writeFileSync(rollout, JSON.stringify({ ordinal: 7, ...meta() }) + '\n');
    expect(correlated().fromStart).toBe(false);
  });

  it('counts records of another thread as a gap, never as this one\'s text', () => {
    write([meta(), item('x', user('x', 'Elsewhere').payload.item, otherId), user('a', 'Here'), agent('a', 'Yes'), completed('a')]);
    expect(correlated().continuous).toBe(false);
    expect(pairs()).toEqual([['Here', 'Yes', 'completed']]);
  });

  it('keeps two threads in one folder apart', () => {
    write(one(agent('a', 'Mine'), completed('a')));
    const second = path.join(folder, `rollout-2026-01-02T03-04-06-${otherId}.jsonl`);
    write([meta({ id: otherId }), item('a', user('a', 'Other').payload.item, otherId), item('a', agent('a', 'Theirs').payload.item, otherId), completed('a')], '', second);
    expect(pairs()).toEqual([['First', 'Mine', 'completed']]);
    expect(correlateTurns(read(otherId)).turns).toMatchObject([{ user: 'Other', assistant: 'Theirs' }]);
  });

  it('withholds title-only, unknown, wrong folder, sub-agent, headless and older threads', () => {
    expect(reader.list([cwd]).records).toHaveLength(1);
    expect(read()).toBeNull();
    write(one(agent('a', 'Done'), completed('a')));
    expect(read()).not.toBeNull();
    expect(read(otherId)).toBeNull();
    expect(read(id, '/wrong')).toBeNull();
    for (const extra of [{ source: { subagent: 'review' } }, { source: 'exec' }, { history_mode: 'legacy' }]) {
      write([meta(extra), user('a', 'First')]);
      expect(read()).toBeNull();
    }
    fs.writeFileSync(rollout, JSON.stringify({ ordinal: 0, ...meta() }));
    expect(read()).toBeNull();
    fs.rmSync(path.join(home, '.codex/sessions'), { recursive: true });
    expect(read()).toBeNull();
  });

  it('withholds a thread with two files, and one that a link takes outside the sessions folder', () => {
    write(one());
    const copy = path.join(folder, `rollout-2026-01-02T09-04-05-${id}.jsonl`);
    fs.copyFileSync(rollout, copy);
    expect(read()).toBeNull();
    fs.renameSync(copy, path.join(home, 'outside.jsonl'));
    fs.rmSync(rollout);
    fs.symlinkSync(path.join(home, 'outside.jsonl'), rollout);
    expect(read()).toBeNull();
  });

  const bad = (type, extra) => item('a', { type, phase: 'final_answer', content: [{ type: 'text', text: 'private words' }], ...extra });
  it.each([
    [{ type: null, payload: {} }, 'type'], [{ type: 'event_msg', payload: null }, 'payload'],
    [{ ...started('a'), ordinal: 'x' }, 'ordinal'], [{ ...started('a'), ordinal: 0 }, 'ordinal'],
    [event(7, 'a'), 'payload.type'], [completed(''), 'turn_id'], [aborted(null), 'turn_id'],
    [item(null, { type: 'UserMessage', content: [] }), 'turn_id'], [item('a', { type: 'UserMessage' }, 4), 'thread_id'],
    [event('item_completed', 'a', { thread_id: id, item: null }), 'item'], [bad(5), 'item.type'],
    [bad('UserMessage', { content: 'private words' }), 'item.content'], [bad('UserMessage', { content: [null] }), 'item.content.0'],
    [bad('UserMessage', { content: [{}] }), 'item.content.0.type'], [bad('AgentMessage', { content: [{ type: 'Text' }] }), 'item.content.0.text'],
    [bad('UserMessage', { content: [{ type: 'text', text: '\ud800' }] }), 'item.content.0.text'], [bad('AgentMessage', { phase: null }), 'item.phase'],
    [event('thread_rolled_back', undefined, { num_turns: -1 }), 'num_turns'],
  ])('names the line and field of a malformed record (case %#)', (row, field) => {
    write([meta(), row]);
    let error;
    try { read(); } catch (caught) { error = caught; }
    expect(error?.message).toBe(`${rollout}:2: invalid ${field}`);
  });

  it.each([['id', { id: otherId }], ['cwd', { cwd: 'relative' }], ['source', { source: null }], ['history_mode', { history_mode: 3 }], ['forked_from_id', { forked_from_id: 3 }]])('refuses a first record with a malformed %s', (field, extra) => {
    write([meta(extra)]);
    expect(read).toThrow(`${rollout}:1: invalid ${field}`);
  });

  it('refuses a complete line that is not JSON, a file that starts with another record, and bad arguments', () => {
    write([meta()], 'private words\n');
    expect(read).toThrow(`${rollout}:2: invalid JSON`);
    write([started('a')]);
    expect(read).toThrow(`${rollout}:1: invalid type`);
    expect(() => read('latest')).toThrow('invalid conversationId');
    expect(() => read(id, 'relative')).toThrow('invalid cwd');
  });
});
