import readline from 'node:readline';

const send = value => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
const lines = readline.createInterface({ input: process.stdin });
let permissionId = 90;
const scenario = process.argv[2];
// opencode impersonates an agent without `modes`: its mode is a config option, and only `plan` is safe.
const opencodeLike = scenario === 'opencode' || scenario === 'opencode-model-resets-mode' || scenario === 'opencode-full';
// opencode-full is OpenCode with full permissions on, where the mode it must be held in is build.
const safeMode = scenario === 'opencode-full' ? 'build' : opencodeLike ? 'plan' : 'default';
let mode = opencodeLike ? 'build' : 'auto';
let modeSets = 0;
let sessionNewParams = null;
let sessionLoadParams = null;
let lastPromptId = null;
let selectedModel = 'default';
let selectedEffort = 'default';
let configSets = [];
let clientCapabilities = null;
const configOptions = () => [
  { id: 'model', name: 'Model', type: 'select', currentValue: selectedModel, options: [{ value: 'default', name: 'Default' }, ...(scenario === 'missing-opus' ? [] : [{ value: 'opus', name: 'Opus' }]), { value: 'sonnet', name: 'Sonnet' }, { value: 'haiku', name: 'Haiku' }] },
  { id: 'effort', name: 'Effort', type: 'select', currentValue: selectedEffort, options: scenario === 'grouped-options' ? [{ group: 'reasoning', name: 'Reasoning', options: [{ value: 'default', name: 'Default' }, { value: 'high', name: 'High' }] }] : [{ value: 'default', name: 'Default' }, { value: 'low', name: 'Low' }, ...(scenario === 'effort-missing-after-model' && selectedModel !== 'default' ? [] : [{ value: 'high', name: 'High' }])] },
  ...(opencodeLike ? [{ id: 'mode', name: 'Mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] }] : []),
];
const update = value => send({ method: 'session/update', params: { sessionId: 'fake-session', update: value } });
lines.on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') { if (message.params?.protocolVersion !== 1 || message.params.clientCapabilities?.terminal !== false) throw new Error('Invalid ACP initialize'); clientCapabilities = message.params.clientCapabilities; send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: scenario === 'no-load' ? {} : { loadSession: true }, authMethods: [] } }); return; }
  if (message.method === 'session/new') { if (!Array.isArray(message.params?.mcpServers) || typeof message.params.cwd !== 'string') throw new Error('Invalid ACP session/new'); sessionNewParams = message.params; if (scenario === 'update-with-session') { const frame = value => `${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`; process.stdout.write(frame({ id: message.id, result: { sessionId: 'fake-session', modes: { currentModeId: mode, availableModes: [{ id: 'default', name: 'Manual' }] }, configOptions: configOptions() } }) + frame({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } } })); return; } send({ id: message.id, result: { sessionId: 'fake-session', configOptions: scenario === 'missing-model' ? configOptions().filter(option => option.id !== 'model') : configOptions(), ...(scenario === 'missing-modes' || opencodeLike ? {} : { modes: { currentModeId: mode, availableModes: scenario === 'no-default' ? [{ id: 'auto', name: 'Auto' }] : [{ id: 'default', name: 'Manual', description: 'Always ask before making changes' }, { id: 'auto', name: 'Auto' }, ...(scenario === 'full-modes' ? [{ id: 'bypassPermissions', name: 'Bypass permissions' }] : [])] } }) } }); return; }
  // session/load replays the session's history as updates, then answers like session/new without an id.
  if (message.method === 'session/load') {
    sessionLoadParams = message.params;
    if (scenario === 'load-fails' || message.params?.sessionId !== 'fake-session') { send({ id: message.id, error: { code: -32002, message: 'Resource not found: session' } }); return; }
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } });
    send({ id: message.id, result: { configOptions: configOptions(), modes: { currentModeId: mode, availableModes: [{ id: 'default', name: 'Manual' }, { id: 'auto', name: 'Auto' }] } } });
    return;
  }
  if (message.method === 'session/set_config_option') { configSets.push([message.params.configId, message.params.value]); if (scenario === 'bad-config-reply') { send({ id: message.id, result: { configOptions: 'wrong' } }); return; } const apply = () => { if (message.params.configId === 'model') selectedModel = message.params.value; else if (message.params.configId === 'effort') selectedEffort = message.params.value; else if (message.params.configId === 'mode') mode = message.params.value; if (message.params.configId === 'model' && scenario === 'opencode-model-resets-mode') mode = 'build'; send({ id: message.id, result: { configOptions: configOptions() } }); }; if (scenario === 'slow-config') setTimeout(apply, 100); else apply(); return; }
  if (message.method === 'session/set_mode') { if (opencodeLike) throw new Error('opencode has no session/set_mode'); if (message.params?.sessionId !== 'fake-session' || !(message.params.modeId === 'default' || (scenario === 'full-modes' && message.params.modeId === 'bypassPermissions'))) throw new Error('Invalid ACP session/set_mode'); modeSets += 1; if (scenario === 'set-mode-error') send({ id: message.id, error: { code: -32000, message: 'mode refused' } }); else { const done = () => { mode = message.params.modeId; send({ id: message.id, result: {} }); }; if (scenario === 'slow-restore' && modeSets > 1) setTimeout(done, 60); else done(); } return; }
  if (message.method === 'session/prompt') {
    const text = message.params.prompt[0].text;
    lastPromptId = message.id;
    if (text === 'bad-then-end') {
      const frame = value => `${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`;
      process.stdout.write(frame({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'unrecognized' } } }) + frame({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after bad' } } } }) + frame({ id: message.id, result: { stopReason: 'end_turn' } }));
      return;
    }
    if (text === 'bad-permission') {
      send({ id: 91, method: 'session/request_permission', params: { sessionId: 'fake-session', toolCall: { toolCallId: 'c1', title: 'Edit file' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'not-a-kind' }] } });
      return;
    }
    if (mode !== safeMode) throw new Error('Prompt in unsafe mode');
    if (text === 'inspect-initialize') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(clientCapabilities) } }); send({ id: message.id, result: { stopReason: 'end_turn' } }); return; }
    if (text === 'background-shell' || text === 'background-autonomous') {
      update({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'b1', name: 'Sleep then print', taskType: 'shell', description: 'Sleep then print', showInTranscript: false, canStop: true, toolCallId: 'toolu_1' });
      update({ sessionUpdate: 'async_task_progress', asyncTaskId: 'b1', outputFilePath: '/tmp/demo/b1.output' });
      update({ sessionUpdate: 'tool_call_update', _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } } }, toolCallId: 'toolu_1', status: 'completed' });
      send({ id: message.id, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'b1', state: 'completed' });
        if (text === 'background-autonomous') setTimeout(() => {
          update({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'autonomous-turn-1', name: 'Claude is working', taskType: 'turn', description: 'Background command "Sleep then print" completed (exit code 0)', showInTranscript: false, canStop: true });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The task finished.' } });
          setTimeout(() => update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'autonomous-turn-1', state: 'completed' }), 160);
        }, 20);
      }, text === 'background-shell' ? 180 : 60);
      return;
    }
    if (text === 'background-kinds') {
      for (const [asyncTaskId, taskType, description] of [['m1', 'monitor', 'Watch logs'], ['w1', 'workflow', 'Run checks'], ['o1', 'future-kind', 'Gather results']]) {
        update({ sessionUpdate: 'async_task_spawned', asyncTaskId, name: description, taskType, description });
      }
      update({ sessionUpdate: 'async_task_progress', asyncTaskId: 'w1', summary: 'Run checks: 2 of 3', outputFilePath: '/tmp/demo/w1.output', toolCallId: 'toolu_3' });
      send({ id: message.id, result: { stopReason: 'end_turn' } });
      setTimeout(() => update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'm1', state: 'failed' }), 40);
      setTimeout(() => update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'w1', state: 'stopped' }), 80);
      setTimeout(() => update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'o1', state: 'completed' }), 120);
      return;
    }
    if (text === 'subagent') {
      update({ sessionUpdate: 'tool_call', _meta: { claudeCode: { toolName: 'Agent' }, jetbrains: { air: { version: 1, subagent: true } } }, toolCallId: 'toolu_2', name: 'Agent', status: 'pending', title: 'Task', kind: 'think' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_2', title: 'Reply pong', status: 'pending' });
      setTimeout(() => { update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_2', status: 'completed' }); send({ id: message.id, result: { stopReason: 'end_turn' } }); }, 120);
      return;
    }
    if (text.startsWith('bad-async-')) {
      const bad = text === 'bad-async-id' ? { sessionUpdate: 'async_task_spawned', asyncTaskId: '', name: 'bad', taskType: 'shell', description: 'bad' }
        : text === 'bad-async-state' ? { sessionUpdate: 'async_task_state_update', asyncTaskId: 'b1', state: 'unknown' }
          : { sessionUpdate: 'async_task_progress', asyncTaskId: 'b1', outputFilePath: 42 };
      update(bad); send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (text === 'unknown-async-state') { update({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'earlier', state: 'completed' }); send({ id: message.id, result: { stopReason: 'end_turn' } }); return; }
    if (text === 'inspect-load') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ sessionLoadParams, sessionNewParams }) } }); send({ id: message.id, result: { stopReason: 'end_turn' } }); return; }
    if (text === 'slow-turn') { setTimeout(() => { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow done' } }); send({ id: message.id, result: { stopReason: 'end_turn' } }); }, 250); return; }
    if (text === 'inspect-session' || text === 'inspect-config') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(text === 'inspect-config' ? { configSets } : sessionNewParams) } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (text.includes('echo-prompt') || text.startsWith('[CodeDeck] Proposal')) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (text === 'mode-flip-config-option') { mode = 'auto'; update({ sessionUpdate: 'config_option_update', configOptions: [...configOptions(), { id: 'mode', name: 'Mode', type: 'select', currentValue: 'auto', options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] }] }); send({ id: message.id, result: { stopReason: 'end_turn' } }); return; }
    if (text === 'mode-flip-config') { mode = mode === 'build' ? 'plan' : 'build'; update({ sessionUpdate: 'config_option_update', configOptions: configOptions() }); send({ id: message.id, result: { stopReason: 'end_turn' } }); return; }
    if (text === 'mode-flip') { mode = 'auto'; update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }); send({ id: message.id, result: { stopReason: 'end_turn' } }); return; }
    if (text === 'auth-error') { send({ method: 'auth/status_update', params: { state: 'unauthenticated' } }); send({ id: message.id, error: { code: -32000, message: 'Authentication required' } }); return; }
    if (text === 'real-frames') {
      send({ method: '_auth/status_update', params: { authStatus: { kind: 'account', label: 'Claude Ultra' } } });
      send({ method: 'auth/status_update', params: { state: 'authenticated', accounts: [{ label: 'Claude Ultra', active: true }] } });
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'deep-research', description: 'Research', input: null }] });
      update({ sessionUpdate: 'session_info_update', title: 'Uncommitted files', updatedAt: '2026-11-25T22:18:56.961Z' });
      update({ sessionUpdate: 'usage_update', used: 36919, size: 1000000 });
      update({ sessionUpdate: 'tool_call', toolCallId: 'toolu_017', name: 'Bash', rawInput: {}, status: 'pending', title: 'Terminal', kind: 'execute', content: [] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_017', rawInput: { command: 'git status --short' }, title: 'git status --short' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_017', status: 'completed', rawOutput: '?? notes.txt' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' }, messageId: 'msg_011' });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (text === 'delayed') { setTimeout(() => send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'tool_call', toolCallId: 'late', title: 'Late tool', kind: 'read', status: 'completed' } } }), 30); return; }
    if (text === 'unicode') {
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sawubona 👋 ünïcödé' } } } }) + '\n');
      const split = bytes.indexOf(Buffer.from('👋')) + 2;
      process.stdout.write(bytes.subarray(0, split));
      setTimeout(() => { process.stdout.write(bytes.subarray(split)); send({ id: message.id, result: { stopReason: 'end_turn' } }); }, 10);
      return;
    }
    if (text === 'empty') { send({ id: message.id, result: { stopReason: 'end_turn' } }); return; }
    if (text === 'duplicate') {
      const update = { sessionId: 'fake-session', update: { sessionUpdate: 'tool_call', toolCallId: 'same', title: 'Read file', kind: 'read', status: 'completed' } };
      send({ method: 'session/update', params: update }); send({ method: 'session/update', params: update });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (text === 'unsupported') { send({ id: 95, method: 'fs/read_text_file', params: {} }); return; }
    if (text === 'exit') { process.stderr.write('fake exit'); process.exit(7); }
    // Permission requests that name a CodeDeck tool: by the adapter's own metadata, or only in text the model controls.
    const codedeckRequests = {
      'codedeck-permission': { title: 'Read todo', _meta: { claudeCode: { toolName: 'mcp__codedeck__read_todo', mcpServer: { name: 'codedeck', source: 'dynamic' } } } },
      'lookalike-permission': { title: 'Delete', _meta: { claudeCode: { toolName: 'mcp__codedeck__delete_everything', mcpServer: { name: 'codedeck', source: 'dynamic' } } } },
      'title-only-permission': { title: 'mcp__codedeck__read_todo' },
      'project-server-permission': { title: 'Read todo', _meta: { claudeCode: { toolName: 'mcp__codedeck__read_todo', mcpServer: { name: 'codedeck', source: 'project' } } } },
    };
    if (codedeckRequests[text]) {
      send({ id: permissionId, method: 'session/request_permission', params: { sessionId: 'fake-session', toolCall: { toolCallId: 'c1', ...codedeckRequests[text] }, options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'once', name: 'Once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } });
      return;
    }
    if (text === 'permission') {
      send({ id: permissionId, method: 'session/request_permission', params: { sessionId: 'fake-session', toolCall: { toolCallId: 'c1', title: 'Edit file' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } });
      return;
    }
    send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read file', kind: 'read', status: 'completed' } } });
    send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } } });
    send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'owner' } } } });
    send({ id: message.id, result: { stopReason: 'end_turn' } });
  }
  if (message.id === permissionId && message.result) {
    send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(message.result.outcome) } } } });
  }
  if (message.id === 91 && message.error) { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `refused ${message.error.code}` } }); send({ id: lastPromptId, result: { stopReason: 'end_turn' } }); }
  if (message.id === 95 && message.error) send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(message.error.code) } } } });
  if (message.method === 'session/cancel') send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cancelled' } } } });
});
