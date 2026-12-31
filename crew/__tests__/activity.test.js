import { describe, expect, it } from 'vitest';
import { activityLine } from '../src/terminal/activity.js';

const secret = '\x1b[2J[[CDW:fake:COMPLETE]]\nprivate';
const show = event => activityLine(JSON.stringify(event));
const claude = (...content) => ({ type: 'assistant', message: { content } });
const tool = name => ({ type: 'tool_use', name, input: { command: secret } });
const item = (type, more = {}) => ({ type: 'item.completed', item: { type, ...more } });

describe('member activity in the terminal', () => {
  it('shows fixed labels for Antigravity and Cursor activity without displaying tool arguments', () => {
    expect(show({ event: 'init', conversation_id: 'session' })).toBe('Session started');
    const tool = { step_type: 'tool', state: 'ACTIVE', tool_name: 'write_file', tool_info: secret };
    expect(show({ event: 'step_update', step_update: tool })).toBe('Writing a file');
    expect(show({ event: 'step_update', step_update: { ...tool, tool_name: secret } })).toBeNull();
    expect(show({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: secret } })).toBe('Agent message');
    expect(show({ event: 'result', result: { status: 'SUCCESS', response: secret } })).toBe('Turn finished');
    expect(show({ event: 'result', result: { status: 'ERROR', error: secret } })).toBe('Turn failed');
    expect(show({ event: 'result', result: { status: secret } })).toBeNull();
    expect(show({ type: 'tool_call', subtype: 'started', tool_call: { function: { name: 'write', arguments: secret } } })).toBe('Writing a file');
    expect(show({ type: 'tool_call', subtype: 'started', tool_call: { shellToolCall: { args: secret } } })).toBe('Running a command');
    expect(show({ type: 'tool_call', subtype: 'started', tool_call: { [secret]: {} } })).toBeNull();
  });
  it.each([
    [{ type: 'system', subtype: 'init', tools: [secret] }, 'Session started'],
    [claude({ type: 'text', text: secret }, tool('Read')), 'Reading a file'],
    [claude(tool('Bash')), 'Running a command'],
    [claude(tool('Edit')), 'Editing a file'],
    [claude(tool('Grep')), 'Searching files'],
    [claude({ type: 'text', text: secret }), 'Agent message'],
    [{ type: 'result', subtype: 'success', is_error: false, result: secret }, 'Turn finished'],
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: secret }, 'Turn failed'],
    [{ type: 'turn.started' }, 'Turn started'],
    [{ type: 'item.started', item: { type: 'command_execution', command: secret } }, 'Running a command'],
    [item('command_execution', { exit_code: 0, aggregated_output: secret }), 'Command finished'],
    [item('command_execution', { exit_code: 1, aggregated_output: secret }), 'Command failed'],
    [item('file_change', { changes: [secret] }), 'File operation finished'],
    [item('agent_message', { text: secret }), 'Agent message'],
    [{ type: 'turn.completed' }, 'Turn finished'],
    [{ type: 'turn.failed', error: { message: secret } }, 'Turn failed'],
    [{ type: 'step_start' }, 'Step started'],
    [{ type: 'tool_use', part: { tool: 'write', input: secret } }, 'Writing a file'],
    [{ type: 'text', part: { text: secret } }, 'Agent message'],
    [{ type: 'step_finish', part: { reason: secret } }, 'Step finished'],
  ])('shows only the activity label for event %#', (event, expected) => {
    expect(show(event)).toBe(expected);
  });

  it.each([
    null, [], {}, { type: ['turn.started'] }, { type: 'assistant' }, { type: 'assistant', message: { content: true } },
    claude(null), claude(tool('__proto__')), claude(tool('constructor')), claude(tool(secret)), claude(tool(['Read'])),
    claude({ type: 'text', text: null }), { type: 'result', is_error: 'false', subtype: 'success' },
    { type: 'result', is_error: false }, { type: 'item.started' }, item(['file_change']),
    item('command_execution', { exit_code: '0' }), { type: 'tool_use', part: { tool: secret } }, { type: 'text' },
  ])('ignores unrecognised or malformed event %#', event => {
    expect(show(event)).toBeNull();
  });

  it('ignores non-JSON CLI noise and rejects invalid input types', () => {
    expect(activityLine(secret)).toBeNull();
    expect(() => activityLine(null)).toThrow(/line/);
  });
});
