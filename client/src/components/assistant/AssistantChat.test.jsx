import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import AssistantChat from './AssistantChat.jsx';

const mock = vi.hoisted(() => ({ fetchSituation: vi.fn(), fetchCurrentConversation: vi.fn(), fetchMessages: vi.fn(), fetchProposals: vi.fn(), approveProposal: vi.fn(), declineProposal: vi.fn(), startConversation: vi.fn(), showToast: vi.fn() }));
vi.mock('../../utils/assistantApi.js', async importOriginal => ({ ...(await importOriginal()), fetchSituation: mock.fetchSituation, fetchCurrentConversation: mock.fetchCurrentConversation, fetchMessages: mock.fetchMessages, fetchProposals: mock.fetchProposals, approveProposal: mock.approveProposal, declineProposal: mock.declineProposal, startConversation: mock.startConversation }));
vi.mock('../ToastContext.jsx', () => ({ useToast: () => ({ showToast: mock.showToast }) }));
const conversation = { id: '00000000-0000-4000-8000-000000000001', project: 'Demo', state: 'current', createdAt: '2026-11-25T20:00:00.000Z', endedAt: null };
const sockets = [];
class FakeWebSocket {
  static OPEN = 1;
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
  send(value) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = 3; this.onclose?.(); }
  receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
beforeEach(() => { vi.stubGlobal('WebSocket', FakeWebSocket); mock.fetchCurrentConversation.mockResolvedValue(conversation); mock.fetchMessages.mockResolvedValue({ data: [], page: { currentPage: 0, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false } }); mock.fetchProposals.mockResolvedValue({ data: [], page: { currentPage: 0, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false } }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); sockets.length = 0; });
const situation = flags => ({ flags });

const READY = { type: 'ready', restarted: false, agentId: '00000000-0000-4000-8000-0000000000a1', agentName: 'Claude Opus', provider: 'claude', model: 'opus', effort: 'high', mode: 'default', fullPermissions: false, turnRunning: false, activity: { state: 'idle', background: [] } };
describe('AssistantChat chat', () => {
  it('shows background detail from ready and activity frames while ready and answering', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id, activity: { state: 'background', background: [{ kind: 'shell', description: 'Deploy app' }] } });
    expect(await screen.findByText('Ready · 1 background shell running: Deploy app')).toBeTruthy();
    sockets[0].receive({ type: 'turn_start' });
    sockets[0].receive({ type: 'activity', activity: { state: 'answering', background: [{ kind: 'subagent', description: 'Reply pong' }] } });
    expect(await screen.findByText('Claude Opus is working… · 1 subagent: Reply pong')).toBeTruthy();
    sockets[0].receive({ type: 'activity', activity: { state: 'answering', background: [] } });
    expect(await screen.findByText('Claude Opus is working…')).toBeTruthy();
  });
  it('says the agent is working on its own when it answers a finished background task with no turn of ours', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id, activity: { state: 'answering', background: [] } });
    expect(await screen.findByText('Claude Opus is working on its own…')).toBeTruthy();
    sockets[0].receive({ type: 'activity', activity: { state: 'answering', background: [{ kind: 'monitor', description: 'Watch the logs' }] } });
    expect(await screen.findByText('Claude Opus is working on its own… · 1 monitor: Watch the logs')).toBeTruthy();
    sockets[0].receive({ type: 'activity', activity: { state: 'idle', background: [] } });
    expect(await screen.findByText('Ready')).toBeTruthy();
  });
  it('reconnecting during a turn shows it working, with what it has said so far, until the turn ends', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id, turnRunning: true });
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking V70 so far.' } } });
    expect(await screen.findByText('Claude Opus is working…')).toBeTruthy();
    expect(screen.getByText('Checking V70 so far.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    sockets[0].receive({ type: 'turn_end', messageId: 12 });
    expect(await screen.findByText('Ready')).toBeTruthy();
    expect(screen.getByText('Checking V70 so far.')).toBeTruthy();
  });
  it('shows the active Claude account and unauthenticated state, ignoring command updates', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ type: 'auth', state: 'authenticated', label: 'Claude Ultra' });
    expect(await screen.findByText('Signed in: Claude Ultra')).toBeTruthy();
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'deep-research', description: 'Research', input: null }] } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('deep-research')).toBeNull();
    sockets[0].receive({ type: 'auth', state: 'unauthenticated', label: null });
    expect(await screen.findByText('Not signed in')).toBeTruthy();
  });
  it('names the chosen agent in the heading and while it works, whatever its provider', async () => {
    mock.fetchSituation.mockResolvedValue(situation([])); render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id, agentName: 'OpenCode Flash', provider: 'opencode', model: 'deepseek/deepseek-flash', effort: null, mode: 'plan' });
    expect(await screen.findByText(/OpenCode Flash · deepseek\/deepseek-flash · CLI default effort/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message the assistant' }), { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('OpenCode Flash is working…')).toBeTruthy();
  });
  it('says in the heading when the agent runs with full permissions, and not otherwise', async () => {
    mock.fetchSituation.mockResolvedValue(situation([])); render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    expect(await screen.findByText(/Claude Opus · opus · high/)).toBeTruthy();
    expect(screen.queryByText(/Full permissions/)).toBeNull();
    sockets[0].receive({ ...READY, conversationId: conversation.id, mode: 'bypassPermissions', fullPermissions: true });
    expect(await screen.findByText(/Claude Opus · opus · high · Full permissions \(bypassPermissions\)/)).toBeTruthy();
  });
  it('shows a frame parse failure for an unknown server type', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ type: 'unexpected' });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('Invalid assistant socket message'));
    expect(screen.getByRole('textbox', { name: 'Message the assistant' }).disabled).toBe(true);
  });
  it('waits for the stored owner frame and unlocks after a nonfatal error', async () => {
    mock.fetchSituation.mockResolvedValue(situation([])); render(<AssistantChat projectName="Demo"  />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    expect(await screen.findByText(/Claude Opus · opus · high/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Message the assistant' }), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.queryByText('hello')).toBeNull();
    sockets[0].receive({ type: 'message', message: { id: 7, conversationId: conversation.id, role: 'owner', content: 'hello', toolName: null, proposalId: null, createdAt: conversation.createdAt } });
    expect(await screen.findByText('hello')).toBeTruthy();
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial reply' } } });
    expect(await screen.findByText('partial reply')).toBeTruthy();
    sockets[0].receive({ type: 'error', message: 'Prompt failed', turnRunning: false });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message the assistant' }).disabled).toBe(false));
    expect(screen.queryByText('partial reply')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Prompt failed');
  });
  it('loads a transcript after mount and sanitizes markdown', async () => {
    mock.fetchSituation.mockResolvedValue(situation([]));
    mock.fetchMessages.mockResolvedValue({ data: [{ id: 1, conversationId: conversation.id, role: 'agent', content: '**Hello** <script>alert(1)</script><img src=x onerror=alert(1)>', toolName: null, proposalId: null, createdAt: conversation.createdAt }], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    const { container } = render(<AssistantChat projectName="Demo"  />);
    await waitFor(() => expect(screen.getByText('Hello')).toBeTruthy());
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
    expect(sockets[0].url).toContain('/ws/assistant?project=Demo');
  });
  it('keeps the streamed answer and the running state through an error raised mid-turn', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    fireEvent.change(screen.getByRole('textbox', { name: 'Message the assistant' }), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first half ' } } });
    sockets[0].receive({ type: 'error', message: 'Claude Code switched to plan mode; restoring ask before acting.', turnRunning: true });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('plan mode'));
    expect(screen.getByText(/first half/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second half' } } });
    sockets[0].receive({ type: 'turn_end', messageId: 9 });
    expect(await screen.findByText('first half second half')).toBeTruthy();
  });
  it('removes unanswered permission cards when the turn ends', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ type: 'permission_request', requestId: 90, toolCall: { toolCallId: 'c1', title: 'Edit file' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy());
    sockets[0].receive({ type: 'turn_end', messageId: null });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull());
  });
  it('says a commit count is unknown instead of 0 in the approval toast', async () => {
    const pending = { id: '00000000-0000-4000-8000-000000000003', conversationId: conversation.id, project: 'Demo', kind: 'commit', payload: { taskId: conversation.id, message: 'wip' }, summary: 'Commit changes', reason: 'Save work.', state: 'pending', result: null, createdAt: conversation.createdAt, decidedAt: null, finishedAt: null };
    mock.fetchProposals.mockResolvedValue({ data: [pending], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    mock.approveProposal.mockResolvedValue({ ...pending, state: 'done', result: { commitsAhead: null, uncommittedCount: 0 }, decidedAt: conversation.createdAt, finishedAt: conversation.createdAt });
    render(<AssistantChat projectName="Demo" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mock.showToast).toHaveBeenCalledWith({ type: 'success', message: 'Committed (commits ahead unknown, 0 uncommitted).' }));
  });
  it('sends the selected permission outcome and shows the choice', async () => {
    mock.fetchSituation.mockResolvedValue(situation([])); render(<AssistantChat projectName="Demo"  />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ type: 'permission_request', requestId: 90, toolCall: { toolCallId: 'c1', title: 'Edit file' }, options: [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }] });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(sockets[0].sent).toContainEqual({ type: 'permission_response', requestId: 90, outcome: { outcome: 'selected', optionId: 'reject' } });
    expect(screen.getByText(/Answered: Reject/)).toBeTruthy();
  });
  it('toasts on New conversation success and failure', async () => {
    mock.fetchSituation.mockResolvedValue(situation([]));
    mock.startConversation.mockResolvedValueOnce({ ...conversation, id: '00000000-0000-4000-8000-000000000002' }).mockRejectedValueOnce(new Error('Project is remote.'));
    render(<AssistantChat projectName="Demo"  />);
    await waitFor(() => expect(sockets.length).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    await waitFor(() => expect(mock.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(sockets.length).toBe(2));
    expect(sockets[0].readyState).toBe(3);
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    await waitFor(() => expect(mock.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Project is remote.' }));
  });
  it('closes the old socket on project switch', async () => {
    mock.fetchSituation.mockResolvedValue(situation([]));
    const { rerender } = render(<AssistantChat projectName="Demo"  />);
    await waitFor(() => expect(sockets.length).toBe(1));
    rerender(<AssistantChat projectName="Other"  />);
    await waitFor(() => expect(sockets.length).toBe(2));
    expect(sockets[0].readyState).toBe(3);
  });
  it('keeps the agent turn after turn_end instead of an empty bubble', async () => {
    mock.fetchSituation.mockResolvedValue(situation([]));
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    fireEvent.change(screen.getByRole('textbox', { name: 'Message the assistant' }), { target: { value: 'Where am I?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'You are on **Phase 2** of 6.' } } });
    sockets[0].receive({ type: 'turn_end', messageId: 9 });
    expect(await screen.findByText(/Phase 2/)).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Message the assistant' }).disabled).toBe(false);
  });
  it('shows a turn the agent started by itself after a decision as running', async () => {
    mock.fetchSituation.mockResolvedValue(situation([]));
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    const box = screen.getByRole('textbox', { name: 'Message the assistant' });
    await waitFor(() => expect(box.disabled).toBe(false));
    sockets[0].receive({ type: 'turn_start' });
    await waitFor(() => expect(box.disabled).toBe(true));
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Both pushes landed.' } } });
    sockets[0].receive({ type: 'turn_end', messageId: 9 });
    expect(await screen.findByText(/Both pushes landed/)).toBeTruthy();
    await waitFor(() => expect(box.disabled).toBe(false));
  });
  it('streams a turn, disables Send, and sends cancel from Stop', async () => {
    mock.fetchSituation.mockResolvedValue(situation([])); render(<AssistantChat projectName="Demo"  />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message the assistant' }).disabled).toBe(false));
    fireEvent.change(screen.getByRole('textbox', { name: 'Message the assistant' }), { target: { value: 'Where am I?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sockets[0].sent).toContainEqual({ type: 'prompt', text: 'Where am I?' });
    expect(screen.getByRole('textbox', { name: 'Message the assistant' }).disabled).toBe(true);
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '**Here**' } } });
    await waitFor(() => expect(screen.getByText('Here')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(sockets[0].sent).toContainEqual({ type: 'cancel' });
  });
});


describe('AssistantChat keyboard and terminal states', () => {
  it('sends on Enter and keeps Shift+Enter for a new line', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    const box = screen.getByRole('textbox', { name: 'Message the assistant' });
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.change(box, { target: { value: 'first line' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(sockets[0].sent.filter(frame => frame.type === 'prompt')).toEqual([]);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(sockets[0].sent.filter(frame => frame.type === 'prompt')).toEqual([{ type: 'prompt', text: 'first line' }]);
  });

  it('shows a spawn error and keeps the input disabled', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ type: 'spawn_error', message: 'adapter missing' });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('Assistant: adapter missing'));
    expect(screen.getByRole('textbox', { name: 'Message the assistant' }).disabled).toBe(true);
    sockets[0].close();
    expect(screen.getByRole('alert').textContent).toContain('adapter missing');
  });

  it('shows how the agent exited and keeps the input disabled', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    sockets[0].receive({ type: 'agent_exit', code: null, signal: 'SIGTERM', stderrTail: 'bye' });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('Claude Opus exited (signal SIGTERM). bye'));
    expect(screen.getByRole('textbox', { name: 'Message the assistant' }).disabled).toBe(true);
    expect(screen.getByText('Connection closed')).toBeTruthy();
  });
});

describe('AssistantChat proposal cards', () => {
  const proposal = {
    id: '00000000-0000-4000-8000-000000000010',
    conversationId: conversation.id,
    project: 'Demo',
    kind: 'commit',
    payload: { taskId: '00000000-0000-4000-8000-000000000020', message: 'wip: save' },
    summary: 'Commit 3 files in Demo task',
    reason: 'Protect uncommitted changes before merging.',
    state: 'pending',
    result: null,
    createdAt: '2026-11-26T10:00:00.000Z',
    decidedAt: null,
    finishedAt: null,
  };

  const follows = (earlier, later) => Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

  it('shows a stored reply made after a decided proposal below that proposal card, not hidden above every card', async () => {
    const stored = (id, role, content, createdAt) => ({ id, conversationId: conversation.id, role, content, toolName: role === 'tool' ? content : null, proposalId: null, createdAt });
    mock.fetchMessages.mockResolvedValueOnce({ data: [
      stored(1, 'owner', 'deploy it', '2026-11-26T09:59:00.000Z'),
      stored(2, 'agent', 'I proposed the commit.', '2026-11-26T10:00:05.000Z'),
      stored(3, 'owner', 'are we deployed?', '2026-11-26T10:05:00.000Z'),
      stored(4, 'agent', 'No, not yet.', '2026-11-26T10:05:30.000Z'),
    ], page: { currentPage: 0, size: 100, totalElements: 4, totalPages: 1, hasNextPage: false } });
    mock.fetchProposals.mockResolvedValueOnce({ data: [{ ...proposal, state: 'declined', decidedAt: '2026-11-26T10:01:00.000Z' }], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    render(<AssistantChat projectName="Demo" />);
    const latest = await screen.findByText('No, not yet.');
    const card = screen.getByText('Commit 3 files in Demo task');
    expect(follows(screen.getByText('deploy it'), card)).toBe(true);
    expect(follows(card, screen.getByText('I proposed the commit.'))).toBe(true);
    expect(follows(card, latest)).toBe(true);
  });

  it('after a reload shows a pending proposal card below the latest message', async () => {
    const stored = (id, role, content, createdAt) => ({ id, conversationId: conversation.id, role, content, toolName: null, proposalId: null, createdAt });
    mock.fetchMessages.mockResolvedValueOnce({ data: [
      stored(1, 'owner', 'ship it', '2026-11-26T09:59:00.000Z'),
      stored(2, 'agent', 'Next step: approve the commit card.', '2026-11-26T10:00:05.000Z'),
      stored(3, 'owner', 'I approve it', '2026-11-26T10:05:00.000Z'),
      stored(4, 'agent', 'Approve it on its card.', '2026-11-26T10:05:30.000Z'),
    ], page: { currentPage: 0, size: 100, totalElements: 4, totalPages: 1, hasNextPage: false } });
    mock.fetchProposals.mockResolvedValueOnce({ data: [proposal], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    render(<AssistantChat projectName="Demo" />);
    const latest = await screen.findByText('Approve it on its card.');
    expect(follows(latest, screen.getByText('Commit 3 files in Demo task'))).toBe(true);
  });

  it('keeps a live pending proposal card below the reply that asks for it', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'mcp__codedeck__propose_commit' } });
    sockets[0].receive({ type: 'proposal', proposal });
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Approve the commit card.' } } });
    sockets[0].receive({ type: 'turn_end', messageId: 9, stopReason: 'end_turn' });
    const reply = await screen.findByText('Approve the commit card.');
    const card = screen.getByText('Commit 3 files in Demo task');
    expect(follows(screen.getByText(/Used 1 tool: propose commit/), card)).toBe(true);
    expect(follows(reply, card)).toBe(true);
  });

  it('shows a reply written after an answered permission below that permission, not above every permission of the session', async () => {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Terminal' } });
    sockets[0].receive({ type: 'permission_request', requestId: 90, toolCall: { toolCallId: 'c1', title: 'kubectl get deploy' }, options: [{ optionId: 'allow', name: 'Yes', kind: 'allow_once' }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Yes' }));
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Production is on the old build.' } } });
    const streamed = await screen.findByText('Production is on the old build.');
    const permission = screen.getByText(/kubectl get deploy/);
    expect(follows(screen.getByText(/Used 1 tool: Terminal/), permission)).toBe(true);
    expect(follows(permission, streamed)).toBe(true);
    sockets[0].receive({ type: 'turn_end', messageId: 9, stopReason: 'end_turn' });
    await waitFor(() => expect(follows(screen.getByText(/kubectl get deploy/), screen.getByText('Production is on the old build.'))).toBe(true));
  });

  it('disables both buttons while approving, renders done outcome, toasts, and refreshes header', async () => {
    let resolveApprove;
    mock.approveProposal.mockImplementationOnce(() => new Promise(resolve => { resolveApprove = resolve; }));
    const onDecision = vi.fn();
    render(<AssistantChat projectName="Demo" onDecision={onDecision} />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ type: 'proposal', proposal });

    expect(await screen.findByText('Commit 3 files in Demo task')).toBeTruthy();
    expect(screen.getByText('Protect uncommitted changes before merging.')).toBeTruthy();
    const approveBtn = screen.getByRole('button', { name: 'Approve' });
    const declineBtn = screen.getByRole('button', { name: 'Decline' });
    fireEvent.click(approveBtn);

    expect(approveBtn.disabled).toBe(true);
    expect(declineBtn.disabled).toBe(true);
    expect(screen.getByText(/Working/i)).toBeTruthy();

    resolveApprove({ ...proposal, state: 'done', result: { commitsAhead: 1, uncommittedCount: 0 }, decidedAt: '2026-11-26T10:01:00.000Z', finishedAt: '2026-11-26T10:01:01.000Z' });
    await waitFor(() => expect(screen.getByText(/Done/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(mock.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(onDecision).toHaveBeenCalledTimes(1);
  });

  it('renders failed outcome with reasons and error toast on refusal, and keeps buttons on network failure', async () => {
    const failed = {
      ...proposal,
      kind: 'merge',
      payload: { taskId: '00000000-0000-4000-8000-000000000020' },
      state: 'failed',
      result: { status: 409, message: 'Main has uncommitted changes.', reasons: [{ code: 'main_dirty', message: 'Commit or stash Main first.' }] },
      decidedAt: '2026-11-26T10:01:00.000Z',
      finishedAt: '2026-11-26T10:01:01.000Z',
    };
    mock.approveProposal
      .mockRejectedValueOnce(new Error('Server unreachable'))
      .mockRejectedValueOnce(Object.assign(new Error('Main has uncommitted changes.'), { reasons: failed.result.reasons, proposal: failed }));
    const onDecision = vi.fn();
    render(<AssistantChat projectName="Demo" onDecision={onDecision} />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ type: 'proposal', proposal: { ...proposal, kind: 'merge', payload: { taskId: '00000000-0000-4000-8000-000000000020' } } });

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mock.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Server unreachable' }));
    expect(screen.getByRole('button', { name: 'Approve' }).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.getByText(/Main has uncommitted changes/)).toBeTruthy());
    expect(screen.getByText(/Commit or stash Main first/)).toBeTruthy();
    expect(mock.showToast).toHaveBeenCalledWith({ type: 'error', message: 'Main has uncommitted changes.' });
    expect(onDecision).toHaveBeenCalledTimes(1);
  });

  it('declines a proposal, renders expired proposals, and confirms New conversation when pending proposals exist', async () => {
    const expired = { ...proposal, id: '00000000-0000-4000-8000-000000000011', summary: 'Expired proposal', state: 'expired', decidedAt: '2026-11-26T09:59:00.000Z' };
    mock.fetchProposals.mockResolvedValueOnce({ data: [proposal, expired], page: { currentPage: 0, size: 100, totalElements: 2, totalPages: 1, hasNextPage: false } });
    mock.declineProposal.mockResolvedValueOnce({ ...proposal, state: 'declined', decidedAt: '2026-11-26T10:01:00.000Z' });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onDecision = vi.fn();
    render(<AssistantChat projectName="Demo" onDecision={onDecision} />);
    expect(await screen.findByText('Expired proposal')).toBeTruthy();
    expect(screen.getByText('Expired')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(mock.startConversation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(screen.getByText('Declined')).toBeTruthy());
    expect(mock.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(onDecision).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
  });
});

describe('AssistantChat tool calls', () => {
  const stored = (id, role, content) => ({ id, conversationId: conversation.id, role, content, toolName: role === 'tool' ? content : null, proposalId: null, createdAt: conversation.createdAt });
  it('folds each run of tool calls into one collapsed line between the replies', async () => {
    mock.fetchMessages.mockResolvedValue({ data: [
      stored(1, 'owner', 'Help me finish batch 1'),
      stored(2, 'tool', 'mcp__codedeck__read_todo'),
      stored(3, 'tool', 'cd /Users/me/api-gateway && git status --short && git branch -a --list'),
      stored(4, 'tool', 'mcp__codedeck__list_runs'),
      stored(5, 'agent', 'Batch 1 is half built.'),
      stored(6, 'tool', 'mcp__codedeck__get_situation'),
    ], page: { currentPage: 0, size: 100, totalElements: 6, totalPages: 1, hasNextPage: false } });
    render(<AssistantChat projectName="Demo" />);
    expect(await screen.findByText('Batch 1 is half built.')).toBeTruthy();
    expect(screen.queryByText(/^Tool:/)).toBeNull();
    const groups = document.querySelectorAll('details.assistant-chat-tools');
    expect(groups).toHaveLength(2);
    expect(groups[0].open).toBe(false);
    expect(groups[0].querySelector('summary').textContent).toBe('Used 3 tools: read todo, cd /Users/me/api-gateway && git sta…, list runs');
    expect([...groups[0].querySelectorAll('li')].map(item => item.textContent)).toEqual(['mcp__codedeck__read_todo', 'cd /Users/me/api-gateway && git status --short && git branch -a --list', 'mcp__codedeck__list_runs']);
    expect(groups[1].querySelector('summary').textContent).toBe('Used 1 tool: get situation');
    // The replies stay in order around the folded lines.
    const transcript = document.querySelector('.assistant-chat-transcript');
    expect([...transcript.children].map(node => node.tagName === 'DETAILS' ? 'tools' : node.textContent.trim())).toEqual(['Help me finish batch 1', 'tools', 'Batch 1 is half built.', 'tools']);
  });
});

describe('AssistantChat stored tool calls', () => {
  it('names a stored call by its tool, not by the saved status line, and marks a failure', async () => {
    const call = (id, toolName, content) => ({ id, conversationId: conversation.id, role: 'tool', content, toolName, proposalId: null, createdAt: conversation.createdAt });
    mock.fetchMessages.mockResolvedValue({ data: [
      call(1, 'mcp__codedeck__list_runs', 'mcp__codedeck__list_runs — completed'),
      call(2, 'git status', 'git status — failed — git status'),
    ], page: { currentPage: 0, size: 100, totalElements: 2, totalPages: 1, hasNextPage: false } });
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(document.querySelector('details.assistant-chat-tools summary')?.textContent).toBe('Used 2 tools: list runs, git status (failed)'));
    expect([...document.querySelectorAll('details.assistant-chat-tools li')].map(item => item.textContent)).toEqual(['mcp__codedeck__list_runs — completed', 'git status — failed — git status']);
  });
});

describe('AssistantChat scrolling', () => {
  // jsdom has no layout: give the transcript a fixed viewport and a content height that grows.
  function sized(transcript, { height = 200 } = {}) {
    let content = 1000;
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, get: () => height });
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, get: () => content });
    return { grow: amount => { content += amount; } };
  }
  const agentChunk = text => ({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
  async function ready() {
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    await screen.findByText(/Claude Opus · opus · high/);
    return document.querySelector('.assistant-chat-transcript');
  }
  it('follows new output while the owner is at the bottom', async () => {
    const transcript = await ready(); const { grow } = sized(transcript);
    transcript.scrollTop = 800; fireEvent.scroll(transcript);
    grow(300); sockets[0].receive(agentChunk('More text'));
    await waitFor(() => expect(transcript.scrollTop).toBe(transcript.scrollHeight));
  });
  it('leaves the owner where they are after they scroll up to read', async () => {
    const transcript = await ready(); const { grow } = sized(transcript);
    transcript.scrollTop = 100; fireEvent.scroll(transcript);
    grow(300); sockets[0].receive(agentChunk('More text'));
    await screen.findByText('More text');
    expect(transcript.scrollTop).toBe(100);
  });
  it('always brings a new permission request into view', async () => {
    const transcript = await ready(); const { grow } = sized(transcript);
    transcript.scrollTop = 100; fireEvent.scroll(transcript);
    grow(300); sockets[0].receive({ type: 'permission_request', requestId: 90, toolCall: { toolCallId: 'c1', title: 'Edit file' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] });
    await waitFor(() => expect(transcript.scrollTop).toBe(transcript.scrollHeight));
  });
});

describe('AssistantChat questions', () => {
  const stored = (id, role, content) => ({ id, conversationId: conversation.id, role, content, toolName: null, proposalId: null, createdAt: conversation.createdAt });
  const asking = [
    'Two answers from you.',
    '',
    '[[QUESTIONS]]',
    '1. Can I stop run 5b2d0310?',
    'Recommended: Yes, it cannot make progress.',
    '2. What should happen to the Phase 8 code?',
    'a) Keep it on the branch',
    'b) Set it aside',
    'Recommended: (a) It is the smaller change.',
    '[[/QUESTIONS]]',
  ].join('\n');
  const transcript = messages => mock.fetchMessages.mockResolvedValue({ data: messages, page: { currentPage: 0, size: 100, totalElements: messages.length, totalPages: 1, hasNextPage: false } });
  async function readyWith(messages) {
    transcript(messages);
    render(<AssistantChat projectName="Demo" />);
    await waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].receive({ ...READY, conversationId: conversation.id });
    await screen.findByText(/Claude Opus · opus · high/);
  }
  it('shows the newest reply\'s questions as answerable cards and sends the recommendations', async () => {
    await readyWith([stored(1, 'owner', 'what do you need?'), stored(2, 'agent', asking)]);
    expect(await screen.findByText('Two answers from you.')).toBeTruthy();
    expect(screen.queryByText(/\[\[QUESTIONS\]\]/)).toBeNull();
    expect(screen.getByRole('group', { name: 'Question 1' }).textContent).toContain('Can I stop run 5b2d0310?');
    expect(screen.getByRole('radio', { name: /Keep it on the branch/ }).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }));
    await waitFor(() => expect(sockets[0].sent).toContainEqual({ type: 'prompt', text: 'Proceed with your recommendations.' }));
  });
  it('sends a changed choice as a numbered answer', async () => {
    await readyWith([stored(2, 'agent', asking)]);
    fireEvent.click(await screen.findByRole('radio', { name: /Set it aside/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }));
    await waitFor(() => expect(sockets[0].sent).toContainEqual({ type: 'prompt', text: '1. As you recommend: Yes, it cannot make progress.\n2. (b) Set it aside' }));
  });
  it('shows questions the owner already moved past as text, without answer controls', async () => {
    await readyWith([stored(2, 'agent', asking), stored(3, 'owner', 'Stop it and keep the code.')]);
    expect(await screen.findByText(/Can I stop run 5b2d0310\?/)).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Question 1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send answers' })).toBeNull();
    expect(screen.queryByText(/\[\[QUESTIONS\]\]/)).toBeNull();
  });
  it('hides the question marker while the reply is still streaming', async () => {
    await readyWith([]);
    sockets[0].receive({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Thinking it over.\n\n[[QUESTIONS]]\n1. Can I' } } });
    expect(await screen.findByText('Thinking it over.')).toBeTruthy();
    expect(screen.queryByText(/QUESTIONS/)).toBeNull();
  });
});

describe('AssistantChat commit in Main proposal', () => {
  it('shows the repository, branch, paths and message, and the commit when approved', async () => {
    const payload = { repository: 'ops', branch: 'feature/fix', paths: ['docs/overview.md'], message: 'docs: name the message broker host' };
    const pending = { id: '00000000-0000-4000-8000-000000000010', conversationId: conversation.id, project: 'Demo', kind: 'commit_main', payload, summary: 'Commit the doc in Main', reason: 'Main must be clean.', state: 'pending', result: null, createdAt: conversation.createdAt, decidedAt: null, finishedAt: null };
    mock.fetchProposals.mockResolvedValue({ data: [pending], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    mock.approveProposal.mockResolvedValue({ ...pending, state: 'done', result: { repository: 'ops', branch: 'feature/fix', commit: 'abcdef1234567890abcdef1234567890abcdef12', paths: payload.paths, uncommittedCount: 0 }, decidedAt: conversation.createdAt, finishedAt: conversation.createdAt });
    render(<AssistantChat projectName="Demo" />);
    expect(await screen.findByText('Commit docs/overview.md in Main of ops, on feature/fix, with message “docs: name the message broker host”.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mock.showToast).toHaveBeenCalledWith({ type: 'success', message: 'Committed abcdef1 on feature/fix (0 still uncommitted).' }));
  });
});

describe('AssistantChat push from Main proposal', () => {
  it('shows the branch, remote and upstream, and the push when approved', async () => {
    const payload = { repository: 'relay', branch: 'main', remote: 'origin', setUpstream: true };
    const pending = { id: '00000000-0000-4000-8000-000000000011', conversationId: conversation.id, project: 'Demo', kind: 'push_main', payload, summary: 'Push main', reason: 'The deploy builds from the remote.', state: 'pending', result: null, createdAt: conversation.createdAt, decidedAt: null, finishedAt: null };
    mock.fetchProposals.mockResolvedValue({ data: [pending], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    mock.approveProposal.mockResolvedValue({ ...pending, state: 'done', result: { repository: 'relay', branch: 'main', remote: 'origin', commit: '82772551234567890abcdef1234567890abcdef1', upstream: 'origin/main' }, decidedAt: conversation.createdAt, finishedAt: conversation.createdAt });
    render(<AssistantChat projectName="Demo" />);
    expect(await screen.findByText('Push main of relay in Main to origin and set origin/main as its upstream (never forced).')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mock.showToast).toHaveBeenCalledWith({ type: 'success', message: 'Pushed 8277255 to origin/main.' }));
  });
});

describe('AssistantChat run proposals', () => {
  const RUN_ID = '5b2d0310-db90-4459-a7d4-08aab4a38dc5';
  const TEAM_ID = '1b795322-c4df-4eb3-8475-a6c2d3fa9aeb';
  const card = (kind, payload) => ({ id: '00000000-0000-4000-8000-000000000009', conversationId: conversation.id, project: 'Demo', kind, payload, summary: `Card for ${kind}`, reason: 'Because.', state: 'pending', result: null, createdAt: conversation.createdAt, decidedAt: null, finishedAt: null });
  it.each([
    ['stop_run', { runId: RUN_ID }, 'Stop run 5b2d0310.'],
    ['resume_run', { runId: RUN_ID }, 'Resume run 5b2d0310.'],
    ['answer_run', { runId: RUN_ID, answer: '1. (a) Close Batch 1 first' }, 'Answer run 5b2d0310: “1. (a) Close Batch 1 first”'],
    ['continue_run', { runId: RUN_ID, stepIndex: 3, roundsCompleted: 8 }, 'Give run 5b2d0310 one more round at step 4 (after 8 rounds).'],
    ['change_team', { runId: RUN_ID, teamId: TEAM_ID }, 'Give run 5b2d0310 team 1b795322.'],
  ])('describes a %s proposal on its card and says what happened when approved', async (kind, payload, description) => {
    const pending = card(kind, payload);
    mock.fetchProposals.mockResolvedValue({ data: [pending], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    mock.approveProposal.mockResolvedValue({ ...pending, state: 'done', result: { id: RUN_ID, status: 'stopped' }, decidedAt: conversation.createdAt, finishedAt: conversation.createdAt });
    render(<AssistantChat projectName="Demo" />);
    expect(await screen.findByText(description)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mock.showToast).toHaveBeenCalledWith({ type: 'success', message: 'Run 5b2d0310 is now stopped.' }));
  });
});
