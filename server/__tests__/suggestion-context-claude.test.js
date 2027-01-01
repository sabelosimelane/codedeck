import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHistory } from '../agent-history/index.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const conversationId = '12345678-1234-4234-8234-123456789abc';
const cwd = '/repo/claude-test';
const request = '  Compare\n' + 'λ'.repeat(220) + ' 🐈\n  Keep the spacing.  ';
const reply = '  Exact reply\n' + '🐈'.repeat(225) + '\n  Done.  ';
const text = value => ({ type: 'text', text: value });
let home, file, reader, position;

function row(type, fields) {
  position++;
  return {
    type, sessionId: conversationId, cwd, entrypoint: 'cli', isSidechain: false,
    timestamp: '2026-12-01T12:00:00Z',
    uuid: 'row-' + position, parentUuid: position === 1 ? null : 'row-' + (position - 1),
    ...fields,
  };
}

// What a user row is without any label: a tool result, a command, or text Claude Code wrote itself.
const user = (content, extra) => row('user', { message: { role: 'user', content }, ...extra });
const typed = (content, extra) => user(content, { origin: { kind: 'human' }, promptSource: 'typed', ...extra });
const woken = (kind, content, extra) => user(content, { origin: { kind }, promptSource: 'system', ...extra });
const command = (name, args = '', extra) => user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`, extra);
const attachment = (value = { type: 'hook_success' }, extra) => row('attachment', { attachment: value, ...extra });
const queued = (kind, prompt, commandMode = 'prompt') => attachment({ type: 'queued_command', commandMode, prompt, origin: { kind } });
/** Every transcript begins with what the start hooks said. */
const opening = () => [attachment(), attachment(), user('Hook context', { isMeta: true })];
const assistant = (id, stop_reason, ...content) => row('assistant', {
  message: { role: 'assistant', id, stop_reason, content },
});
const write = (rows, tail = '') => fs.writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join('') + tail);
const read = (params = { conversationId, cwd }) => reader.conversation(params);
const turns = conversation => correlateTurns(conversation).turns.map(({ user, assistant, status }) => ({ user, assistant, status }));

beforeEach(() => {
  position = 0;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-context-'));
  file = path.join(home, '.claude/projects/-repo-claude-test', conversationId + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  reader = createAgentHistory({ home, fs, Database }).readers.claude;
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('Claude conversation replay', () => {
  it('pairs full submitted requests and final messages past the history preview', () => {
    const rows = [
      ...opening(),
      typed([text(request), text('<system-reminder>Internal directive</system-reminder>'), { type: 'image' }]),
      attachment(),
      assistant('tools', 'tool_use', text('Transient commentary'), { type: 'tool_use' }),
      user([{ type: 'tool_result' }]),
      user('Hook text', { isMeta: true }),
      typed('Background task', { isSidechain: true }),
      typed('Named sub-agent', { agentName: 'sub-agent' }),
      assistant('final', 'end_turn', { type: 'thinking', thinking: 'Private reasoning' }),
      assistant('final', 'end_turn', text(reply)),
      assistant('final', 'end_turn', text('Second text block')),
      row('system', { subtype: 'stop_hook_summary' }), row('system', { subtype: 'turn_duration' }),
      typed('Try the other comparison with my edit', { promptSource: 'suggestion_accepted' }),
      assistant('follow-up', 'stop_sequence', text('Follow-up answer')),
      typed('Interrupt this'),
      assistant('thinking', 'tool_use', text('Partial interrupted answer'), { type: 'tool_use' }),
      user('[Request interrupted by user for tool use]'),
      typed('Still working'),
      assistant('running', null, text('Progress without completion')),
    ];
    rows.splice(11, 0, rows[10]); // The same persisted message fragment can be replayed.
    write(rows, JSON.stringify(assistant('running', 'end_turn', text('Valid JSON, still unterminated'))));

    const conversation = read();
    expect(conversation).toMatchObject({ conversationId, cwd, fromStart: true });
    expect(correlateTurns(conversation).continuous).toBe(true);
    expect(turns(conversation)).toEqual([
      { user: request, assistant: reply + '\nSecond text block', status: 'completed' },
      { user: 'Try the other comparison with my edit', assistant: 'Follow-up answer', status: 'completed' },
      { user: 'Interrupt this', assistant: null, status: 'aborted' },
      { user: 'Still working', assistant: null, status: 'running' },
    ]);
    expect(conversation.events.filter(e => e.kind === 'prompt').map(({ source, text }) => [source, text])).toEqual([
      ['typed', request], ['accepted_hint', 'Try the other comparison with my edit'], ['typed', 'Interrupt this'], ['typed', 'Still working'],
    ]);
    expect(conversation.events.map(event => event.seq)).toEqual([...new Set(conversation.events.map(event => event.seq))].sort((x, y) => x - y));
  });

  const done = (user, assistant) => ({ user, assistant, status: 'completed' });
  const expectTurns = (expected, state = {}) => {
    const conversation = read();
    expect(turns(conversation)).toEqual(expected);
    expect(correlateTurns(conversation)).toMatchObject({ fromStart: true, continuous: true, ...state });
    return correlateTurns(conversation).turns;
  };
  const answered = (id, asked, said) => [typed(asked), assistant(id, 'end_turn', text(said))];

  it('proves the start only through rows that hold no conversation', () => {
    write([...opening(), command('model', 'other'), user('<local-command-stdout>Set</local-command-stdout>'), ...answered('a', 'First', 'Reply')]);
    expectTurns([done('First', 'Reply')]);
    for (const before of [
      () => [attachment({ type: 'hook_success' }, { parentUuid: 'row-elsewhere' })],
      () => [assistant('lost', 'end_turn', text('An answer to something'))],
      () => [row('system', { subtype: 'compact_boundary' })],
      () => [woken('task-notification', '<scheduled-task>Daily</scheduled-task>'), assistant('daily', 'end_turn', text('Daily done'))],
    ]) {
      position = 0;
      write([...before(), ...answered('a', 'First', 'Reply')]);
      expect(correlateTurns(read()).fromStart).toBe(false);
    }
  });

  it.each(['typed', 'sdk', 'queued', 'something-new', undefined])('reads what a person sent, whatever way it came in (%s)', promptSource => {
    write([...opening(), typed('Do not push.', { promptSource }), assistant('a', 'end_turn', text('Right.'))]);
    expectTurns([done('Do not push.', 'Right.')]);
  });

  it('reads the request behind a system reminder', () => {
    const reminder = '<system-reminder>\nInternal\n</system-reminder>';
    write([
      ...opening(), typed(`${reminder}\n${reminder}\n  Stay local`), assistant('a', 'end_turn', text('One')),
      typed([text(reminder), text(`${reminder}\nGo on`)]), assistant('b', 'end_turn', text('Two')),
    ]);
    expectTurns([done('  Stay local', 'One'), done('Go on', 'Two')]);
  });

  it('keeps a request without readable text as one that is not known', () => {
    write([...opening(), ...answered('a', 'First', 'One'), typed([{ type: 'image' }]), assistant('b', 'end_turn', text('Nice picture'))]);
    expectTurns([done('First', 'One'), done(null, 'Nice picture')]);
  });

  it('reads a user row without labels as a request, and reports one it cannot place', () => {
    write([...opening(), user('From an older version'), assistant('a', 'end_turn', text('One'))]);
    expectTurns([done('From an older version', 'One')]);
    write([...opening(), ...answered('b', 'First', 'One'), user('Who sent this?', { promptSource: 'something-new' }), assistant('c', 'end_turn', text('Two'))]);
    expect(correlateTurns(read()).continuous).toBe(false);
    expect(JSON.stringify(read())).not.toContain('Who sent this?');
  });

  it('adds what the user typed while the agent worked to the running request', () => {
    write([
      ...opening(), typed('Find it'), assistant('a', 'tool_use', text('Looking'), { type: 'tool_use' }), user([{ type: 'tool_result' }]),
      queued('human', 'Do not push.'), queued('task-notification', '<task-notification>Done</task-notification>', 'task-notification'), queued('peer', '<agent-message>Hi</agent-message>'),
      assistant('b', 'end_turn', text('Found')),
    ]);
    expectTurns([done('Find it\n\nDo not push.', 'Found')]);
    position = 0;
    write([...opening(), typed('Find it'), queued('human', [text('Do not push.')]), assistant('c', 'end_turn', text('Found'))]);
    expectTurns([done('Find it\n\nDo not push.', 'Found')]);
  });

  it('reads queued messages from before they named their origin', () => {
    const old = (commandMode, prompt) => attachment({ type: 'queued_command', commandMode, prompt });
    write([
      ...opening(), typed('Find it'), old('task-notification', '<task-notification>Done</task-notification>'),
      old('prompt', 'Do not push.'), old('prompt', '<agent-message>Hi</agent-message>'), assistant('a', 'end_turn', text('Found')),
    ]);
    expectTurns([done('Find it\n\nDo not push.', 'Found')]);
  });

  it.each([
    ['a finished background task', () => [woken('task-notification', '<task-notification>Finished</task-notification>')]],
    ['another agent', () => [woken('peer', 'Message from a peer', { isMeta: true })]],
    ['a skill the user called', () => [command('ship', '', { origin: { kind: 'human' } }), user('Skill text', { isMeta: true })]],
  ])('gives the work started by %s back to the turn before it', (_name, wake) => {
    const start = [...opening(), ...answered('a', 'First', 'Started it')];
    write(start);
    const [before] = expectTurns([done('First', 'Started it')]);
    const wakeRows = wake();
    write([...start, ...wakeRows]);
    expectTurns([{ user: 'First', assistant: null, status: 'running' }]);
    const working = [...start, ...wakeRows, assistant('b', 'tool_use', text('Looking'), { type: 'tool_use' })];
    write(working);
    expectTurns([{ user: 'First', assistant: null, status: 'running' }]);
    const finished = [...working, assistant('c', 'end_turn', text('It passed'))];
    write(finished);
    const [after] = expectTurns([done('First', 'It passed')]);
    // The request stays one turn, but this is another completion of it, with a reply nobody was asked about.
    expect(after.turnId).not.toBe(before.turnId);
    expect(after.ordinal).toBeGreaterThan(before.ordinal);
    // Text the user did not write is never shown as theirs.
    expect(read().events.filter(event => event.kind === 'prompt' && event.source === 'injected')).toHaveLength(1);
    write([...finished, ...answered('d', 'Next', 'Done')]);
    expect(expectTurns([done('First', 'It passed'), done('Next', 'Done')])[0]).toEqual(after);
  });

  it('names a completion once, however many rows its final message has', () => {
    const start = [...opening(), ...answered('a', 'First', 'Started it'), woken('task-notification', '<task-notification>Finished</task-notification>')];
    const report = [...start, assistant('b', 'end_turn', text('It passed'))];
    write(report);
    const [one] = expectTurns([done('First', 'It passed')]);
    write([...report, assistant('b', 'end_turn', text('All of it'))]);
    const [whole] = expectTurns([done('First', 'It passed\nAll of it')]);
    expect(whole.turnId).toBe(one.turnId);
  });

  it('keeps the answer a turn had when the user went on before woken work was finished', () => {
    write([...opening(), ...answered('a', 'First', 'Answer'), woken('task-notification', '<task-notification>x</task-notification>'), assistant('b', 'tool_use', text('Looking')), ...answered('c', 'Next', 'Done')]);
    expectTurns([done('First', 'Answer'), done('Next', 'Done')]);
  });

  it('takes what the user added to a command for a request', () => {
    write([...opening(), command('fix', 'the timer, do not push', { origin: { kind: 'human' } }), user('Skill text', { isMeta: true }), assistant('a', 'end_turn', text('Fixed'))]);
    expectTurns([done('/fix the timer, do not push', 'Fixed')]);
  });

  it('clears nothing for a request that quotes the command', () => {
    const quoted = 'Why does <command-name>/clear</command-name>\n<command-args></command-args> stay in the log?';
    write([...opening(), ...answered('a', 'First', 'One'), ...answered('b', quoted, 'Two')]);
    expectTurns([done('First', 'One'), done(quoted, 'Two')]);
  });

  it('runs no turn again for a command that Claude Code answers itself, or a placeholder it writes', () => {
    write([
      ...opening(), ...answered('a', 'First', 'Answer'),
      command('effort', 'high'), user('<local-command-stdout>Set</local-command-stdout>'), user('<bash-input>ls</bash-input>'),
      row('assistant', { message: { role: 'assistant', id: 'none', model: '<synthetic>', stop_reason: 'stop_sequence', content: [text('No response requested.')] } }),
    ]);
    expectTurns([done('First', 'Answer')]);
  });

  it('stays in the conversation when the agent changes folder', () => {
    const elsewhere = { cwd: '/repo/claude-test/server' };
    write([...opening(), typed('First'), assistant('a', 'end_turn', text('One')), typed('Do not push.', elsewhere), { ...assistant('b', 'end_turn', text('Two')), ...elsewhere }]);
    expectTurns([done('First', 'One'), done('Do not push.', 'Two')]);
    expect(read({ conversationId, cwd: elsewhere.cwd })).toBeNull();
  });

  it('goes on through a compaction in the middle of a turn', () => {
    write([
      ...opening(), typed('First'), assistant('a', 'tool_use', text('Looking')),
      row('system', { subtype: 'compact_boundary', parentUuid: null, logicalParentUuid: 'row-elsewhere' }), user('Summary', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
      assistant('b', 'end_turn', text('Found')),
    ]);
    expectTurns([done('First', 'Found')]);
  });

  it('sets a request aside that was never answered before the next one', () => {
    write([...opening(), typed('First'), assistant('a', 'tool_use', text('Looking')), ...answered('b', 'Second', 'Two')]);
    expectTurns([{ user: 'First', assistant: null, status: 'aborted' }, done('Second', 'Two')]);
  });

  it('keeps the original objective across complete compaction and never uses its summary as a prompt', () => {
    write([
      typed('Original objective'),
      assistant('first', 'end_turn', text('First answer')),
      row('system', { subtype: 'compact_boundary', parentUuid: null }),
      user('Internal compaction summary', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
      typed('Continue after compaction'),
      assistant('next', 'end_turn', text('Second answer')),
    ]);
    expect(correlateTurns(read())).toMatchObject({ fromStart: true, continuous: true });
    expect(turns(read())).toEqual([
      { user: 'Original objective', assistant: 'First answer', status: 'completed' },
      { user: 'Continue after compaction', assistant: 'Second answer', status: 'completed' },
    ]);
  });

  it('takes the last finished message of a turn, which runs again while a later one is unfinished', () => {
    const rows = [
      ...opening(), typed('Request'),
      assistant('initial', 'end_turn', text('Superseded answer')),
      assistant('last', 'end_turn', text('Definitive answer')),
    ];
    write(rows);
    expectTurns([done('Request', 'Definitive answer')]);
    write([...rows, assistant('unfinished', null, text('Unfinished text'))]);
    expectTurns([{ user: 'Request', assistant: null, status: 'running' }]);
  });

  it('never links an answer with a known parent from an earlier turn to the current request', () => {
    const original = typed('Original request');
    write([
      original, assistant('original', 'end_turn', text('Original answer')),
      typed('Current request'),
      { ...assistant('old-branch', 'end_turn', text('Late answer from old branch')), parentUuid: original.uuid },
    ]);
    const conversation = read();
    expect(correlateTurns(conversation).continuous).toBe(false);
    expect(turns(conversation)).toEqual([
      { user: 'Original request', assistant: 'Original answer', status: 'completed' },
      { user: 'Current request', assistant: null, status: 'running' },
    ]);
  });

  it('withholds original-objective evidence in a compacted suffix', () => {
    write([
      row('system', { subtype: 'compact_boundary', parentUuid: null }),
      user('Internal summary', { isCompactSummary: true }),
      typed('Visible follow-up'),
      assistant('suffix', 'end_turn', text('Visible answer')),
    ]);
    expect(correlateTurns(read())).toMatchObject({ fromStart: false });
    expect(turns(read())).toEqual([{ user: 'Visible follow-up', assistant: 'Visible answer', status: 'completed' }]);
  });

  it('resets at a recorded clear and refuses to attach its output to the new request', () => {
    write([
      typed('Old request'), assistant('old', 'end_turn', text('Old reply')),
      user('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>'),
      user('<local-command-stdout>Cleared</local-command-stdout>', { isMeta: true }),
      typed('New request'), assistant('new', 'end_turn', text('New reply')),
    ]);
    expect(correlateTurns(read())).toMatchObject({ fromStart: true, continuous: true });
    expect(turns(read())).toEqual([{ user: 'New request', assistant: 'New reply', status: 'completed' }]);
  });

  it('withholds title-only, absent and different identities, including encoded cwd collisions', () => {
    expect(read()).toBeNull();
    write([{ type: 'ai-title', aiTitle: 'Search index only', sessionId: conversationId }]);
    expect(read()).toBeNull();
    write([typed('Same encoded directory')]);
    expect(read({ conversationId, cwd: '/repo/claude/test' })).toBeNull();
    expect(read({ conversationId: '22345678-1234-4234-8234-123456789abc', cwd })).toBeNull();
    write([typed('Wrong identity', { sessionId: '22345678-1234-4234-8234-123456789abc' })]);
    expect(read()).toBeNull();
  });

  it.each([
    [{ conversationId: '../path', cwd }, 'conversationId'],
    [{ conversationId, cwd: 'relative' }, 'cwd'],
    [{ conversationId, cwd: '/invalid\0cwd' }, 'cwd'],
  ])('rejects malformed lookup fields %#', (parameters, field) => {
    expect(() => read(parameters)).toThrow('invalid ' + field);
  });

  it.each([
    [() => null, 'row'],
    [() => ({ type: null }), 'type'],
    [() => user('text', { sessionId: null }), 'sessionId'],
    [() => user('text', { cwd: null }), 'cwd'],
    [() => user('text', { entrypoint: null }), 'entrypoint'],
    [() => user('text', { uuid: '' }), 'uuid'],
    [() => user('text', { parentUuid: 4 }), 'parentUuid'],
    [() => user('text', { isSidechain: null }), 'isSidechain'],
    [() => user('text', { isMeta: 0 }), 'isMeta'],
    [() => user('text', { isCompactSummary: null }), 'isCompactSummary'],
    [() => user('text', { isVisibleInTranscriptOnly: 1 }), 'isVisibleInTranscriptOnly'],
    [() => user('text', { interruptedByCancel: 'yes' }), 'interruptedByCancel'],
    [() => user('text', { isApiErrorMessage: null }), 'isApiErrorMessage'],
    [() => user('text', { agentName: false }), 'agentName'],
    [() => user('text', { promptSource: false }), 'promptSource'],
    [() => user('text', { origin: 'human' }), 'origin'],
    [() => user('text', { origin: { kind: '' } }), 'origin.kind'],
    [() => user('text', { rowSource: 4 }), 'rowSource'],
    [() => row('attachment', {}), 'attachment'],
    [() => attachment({ type: null }), 'attachment.type'],
    [() => attachment({ type: 'queued_command', commandMode: null }), 'attachment.commandMode'],
    [() => attachment({ type: 'queued_command', commandMode: 'prompt', prompt: 'x', origin: 'human' }), 'attachment.origin'],
    [() => queued('human', 4), 'attachment.prompt'],
    [() => row('assistant', { message: { role: 'assistant', id: 'a', model: 4, stop_reason: null, content: [] } }), 'message.model'],
    [() => user('text', { message: null }), 'message'],
    [() => user('text', { message: { role: 'assistant', content: 'text' } }), 'message.role'],
    [() => user(null), 'message.content'],
    [() => user([null]), 'message.content[0]'],
    [() => user([{ text: 'text' }]), 'message.content[0].type'],
    [() => user([text('\ud800')]), 'message.content[0].text'],
    [() => assistant(null, 'end_turn', text('text')), 'message.id'],
    [() => assistant('answer', 'bad reason', text('text')), 'message.stop_reason'],
    [() => row('system', {}), 'subtype'],
    [() => row('system', { subtype: 'local_command', content: null }), 'content'],
  ])('rejects malformed complete rows by field %#', (badRow, field) => {
    write([typed('First prompt'), badRow()]);
    expect(() => read()).toThrow(new Error(file + ':2: invalid ' + field));
  });

  it('reports complete invalid JSON without the raw transcript content', () => {
    write([typed('First prompt')], 'private fixture invalid JSON\n');
    expect(() => read()).toThrow(new Error(file + ':2: invalid JSON'));
  });
});
