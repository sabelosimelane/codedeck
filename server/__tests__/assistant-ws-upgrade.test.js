import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createAssistantSocketHandler, routeUpgrade } from '../assistant/ws-upgrade.js';
import { createPrivateAccess } from '../mobile-access.js';

class Socket extends EventEmitter { readyState = 1; sent = []; close(code, reason) { this.code = code; this.reason = reason; this.readyState = 3; this.emit('close'); } send(value) { this.sent.push(JSON.parse(value)); } }
describe('assistant WebSocket routing', () => {
  it('lists activity for every live project and removes closed agents', () => {
    const agents = new Map();
    const handler = createAssistantSocketHandler({
      findProject: name => ({ name, defaultHost: 'local', path: '/tmp' }),
      store: { current: name => ({ id: `c-${name}`, project: name, state: 'current' }) },
      bridge: (_ws, { project, onClosed }) => {
        const agent = { activity: () => project === 'A' ? { state: 'answering', background: [{ kind: 'subagent', description: 'Reply pong' }] } : { state: 'idle', background: [] }, close: onClosed };
        agents.set(project, agent); return agent;
      },
    });
    handler(new Socket(), { url: '/ws/assistant?project=B' });
    handler(new Socket(), { url: '/ws/assistant?project=A' });
    expect(handler.activity()).toEqual([
      { project: 'B', state: 'idle', background: [] },
      { project: 'A', state: 'answering', background: [{ kind: 'subagent', description: 'Reply pong' }] },
    ]);
    agents.get('B').close();
    expect(handler.activity()).toEqual([{ project: 'A', state: 'answering', background: [{ kind: 'subagent', description: 'Reply pong' }] }]);
  });
  it('routes an authorized assistant upgrade through the real private access check', () => {
    const access = createPrivateAccess({ owner: 'owner@example.test', serveOrigin: 'https://deck.tail.test', localOrigins: ['http://localhost:43000', 'http://localhost:43001'] });
    const assistant = { handleUpgrade: vi.fn((req, socket, head, callback) => callback(new Socket())), emit: vi.fn() };
    const terminal = { handleUpgrade: vi.fn() };
    const socket = { end: vi.fn(), destroy: vi.fn() };
    const req = { url: '/ws/assistant?project=Demo', headers: { host: 'localhost:43001', origin: 'http://localhost:43000' }, socket: { remoteAddress: '127.0.0.1' } };
    routeUpgrade(req, socket, Buffer.alloc(0), { authorizeUpgrade: access.authorizeUpgrade, assistant, terminal });
    expect(assistant.handleUpgrade).toHaveBeenCalledOnce();
    expect(assistant.emit).toHaveBeenCalledWith('connection', expect.any(Socket), req);
    expect(socket.end).not.toHaveBeenCalled();
  });
  it('refuses assistant and terminal upgrades equally before routing', () => {
    const wss = { handleUpgrade: vi.fn() }; const terminal = { handleUpgrade: vi.fn() };
    for (const url of ['/ws/assistant?project=Demo', '/ws/terminal']) {
      const socket = { end: vi.fn() };
      routeUpgrade({ url }, socket, Buffer.alloc(0), { authorizeUpgrade: () => true, terminal, assistant: wss });
      expect(socket.end).toHaveBeenCalledWith(expect.stringContaining('403 Forbidden'));
    }
    expect(wss.handleUpgrade).not.toHaveBeenCalled(); expect(terminal.handleUpgrade).not.toHaveBeenCalled();
  });
  it('closes unknown, remote and missing projects with the specified codes', () => {
    const handler = createAssistantSocketHandler({ findProject: name => name === 'Remote' ? { name, defaultHost: 'remote', path: '/tmp' } : null, store: {}, bridge: vi.fn() });
    for (const [url, code] of [['/ws/assistant?project=No', 4404], ['/ws/assistant?project=Remote', 4409], ['/ws/assistant', 4400]]) {
      const ws = new Socket(); handler(ws, { url }); expect(ws.code).toBe(code);
    }
  });
  it('keeps at most maxIdleAgents agents idle without a panel, ending the one idle longest first', () => {
    const made = [];
    const bridge = vi.fn((ws, options) => {
      const agent = { close: vi.fn(() => options.onClosed()), attach: vi.fn(), sameSettings: () => true, fullPermissions: false, since: null, idleSince() { return this.since; }, goIdle(at) { this.since = at; options.onIdle(); } };
      made.push(agent);
      return agent;
    });
    const handler = createAssistantSocketHandler({ findProject: name => ({ name, defaultHost: 'local', path: '/tmp' }), store: { current: name => ({ id: `c-${name}`, project: name, state: 'current' }) }, bridge, maxIdleAgents: 2 });
    for (const name of ['A', 'B', 'C']) handler(new Socket(), { url: `/ws/assistant?project=${name}` });
    made[1].goIdle(100); made[0].goIdle(200);
    expect(made.some(agent => agent.close.mock.calls.length)).toBe(false);
    made[2].goIdle(300);
    expect(made[1].close).toHaveBeenCalledOnce();
    expect(made[0].close).not.toHaveBeenCalled(); expect(made[2].close).not.toHaveBeenCalled();
    // The ended agent's project starts a new one when its panel comes back.
    handler(new Socket(), { url: '/ws/assistant?project=B' });
    expect(bridge).toHaveBeenCalledTimes(4);
  });
  it('refuses an invalid idle agent limit', () => {
    expect(() => createAssistantSocketHandler({ findProject: () => null, store: {}, bridge: vi.fn(), maxIdleAgents: 0 })).toThrow(/maxIdleAgents/);
  });
  it('ends every running agent that has full permissions, with a notice, and leaves the others', () => {
    const projects = { Demo: { name: 'Demo', defaultHost: 'local', path: '/tmp' }, Other: { name: 'Other', defaultHost: 'local', path: '/tmp' } };
    const full = { close: vi.fn(), attach: vi.fn(), sameSettings: () => false, fullPermissions: true };
    const asking = { close: vi.fn(), attach: vi.fn(), sameSettings: () => true, fullPermissions: false };
    const fresh = { close: vi.fn(), attach: vi.fn(), sameSettings: () => true, fullPermissions: false };
    const bridge = vi.fn().mockReturnValueOnce(full).mockReturnValueOnce(asking).mockReturnValueOnce(fresh);
    const revoked = { id: 8, conversationId: 'c-Demo', role: 'notice', content: 'Full permissions were turned off, so this agent was stopped. Reload the page to start it again in ask-first mode.', toolName: null, proposalId: null, createdAt: '2026-11-29T10:00:00.000Z' };
    const append = vi.fn(() => revoked);
    const handler = createAssistantSocketHandler({ findProject: name => projects[name] ?? null, store: { current: name => ({ id: `c-${name}`, project: name, state: 'current' }), append }, bridge });
    const demo = new Socket(); const other = new Socket();
    handler(demo, { url: '/ws/assistant?project=Demo' }); handler(other, { url: '/ws/assistant?project=Other' });
    expect(handler.revokeFullPermissions()).toBe(1);
    expect(full.close).toHaveBeenCalledOnce(); expect(asking.close).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith('c-Demo', { role: 'notice', content: 'Full permissions were turned off, so this agent was stopped. Reload the page to start it again in ask-first mode.' });
    expect(demo.sent).toContainEqual({ type: 'message', message: revoked });
    expect(demo.readyState).toBe(3); expect(other.readyState).toBe(1);
    // The panel that reconnects gets a new agent instead of the one that was ended.
    handler(new Socket(), { url: '/ws/assistant?project=Demo' });
    expect(bridge).toHaveBeenCalledTimes(3); expect(full.attach).not.toHaveBeenCalled();
  });
  it('ends a full-permission agent whose panel is gone without sending to its socket', () => {
    const full = { close: vi.fn(), attach: vi.fn(), sameSettings: () => false, fullPermissions: true };
    const append = vi.fn();
    const handler = createAssistantSocketHandler({ findProject: () => ({ name: 'Demo', defaultHost: 'local', path: '/tmp' }), store: { current: () => ({ id: 'c', project: 'Demo', state: 'current' }), append }, bridge: () => full });
    const ws = new Socket(); handler(ws, { url: '/ws/assistant?project=Demo' }); ws.close(); ws.sent.length = 0;
    expect(handler.revokeFullPermissions()).toBe(1);
    expect(full.close).toHaveBeenCalledOnce(); expect(ws.sent).toEqual([]);
  });
  const notice = { id: 7, conversationId: 'c', role: 'notice', content: 'The assistant was opened elsewhere.', toolName: null, proposalId: null, createdAt: '2026-11-25T20:00:00.000Z' };
  const demo = () => ({ name: 'Demo', defaultHost: 'local', path: '/tmp' });
  it('a second socket for the same conversation and settings takes over the running agent', () => {
    const live = { close: vi.fn(), attach: vi.fn(), sameSettings: vi.fn(() => true) }; const bridge = vi.fn(() => live);
    const append = vi.fn(() => notice);
    const handler = createAssistantSocketHandler({ findProject: demo, store: { current: () => ({ id: 'c', project: 'Demo', state: 'current' }), append }, bridge });
    const first = new Socket(); const second = new Socket();
    handler(first, { url: '/ws/assistant?project=Demo' }); handler(second, { url: '/ws/assistant?project=Demo' });
    expect(bridge).toHaveBeenCalledTimes(1);
    expect(live.attach).toHaveBeenCalledWith(second); expect(live.close).not.toHaveBeenCalled();
    expect(first.sent).toContainEqual({ type: 'message', message: notice });
    expect(append).toHaveBeenCalledWith('c', { role: 'notice', content: 'The assistant was opened elsewhere.' });
  });
  it('a reload whose old socket already closed takes over the agent without a notice', () => {
    const live = { close: vi.fn(), attach: vi.fn(), sameSettings: () => true }; const bridge = vi.fn(() => live);
    const append = vi.fn(() => notice);
    const handler = createAssistantSocketHandler({ findProject: demo, store: { current: () => ({ id: 'c', project: 'Demo', state: 'current' }), append }, bridge });
    const first = new Socket(); handler(first, { url: '/ws/assistant?project=Demo' }); first.close();
    const second = new Socket(); handler(second, { url: '/ws/assistant?project=Demo' });
    expect(bridge).toHaveBeenCalledTimes(1); expect(live.attach).toHaveBeenCalledWith(second); expect(append).not.toHaveBeenCalled();
  });
  it.each([
    ['the assistant settings changed', { id: 'c' }, false],
    ['a new conversation started', { id: 'd' }, true],
  ])('starts a fresh agent when %s, ending the old one', (_case, next, same) => {
    const old = { close: vi.fn(), attach: vi.fn(), sameSettings: () => same }; const fresh = { close: vi.fn(), attach: vi.fn(), sameSettings: () => true };
    const bridge = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh);
    let conversation = { id: 'c', project: 'Demo', state: 'current' };
    const handler = createAssistantSocketHandler({ findProject: demo, store: { current: () => conversation, append: vi.fn(() => notice) }, bridge });
    const first = new Socket(); handler(first, { url: '/ws/assistant?project=Demo' });
    conversation = { ...conversation, ...next };
    const second = new Socket(); handler(second, { url: '/ws/assistant?project=Demo' });
    expect(old.close).toHaveBeenCalled(); expect(old.attach).not.toHaveBeenCalled(); expect(first.readyState).toBe(3);
    expect(bridge).toHaveBeenCalledTimes(2); expect(bridge.mock.calls[1][0]).toBe(second);
  });
  it('starts a fresh agent once the old one has ended by itself', () => {
    const bridge = vi.fn((ws, { onClosed }) => ({ close: vi.fn(), attach: vi.fn(), sameSettings: () => true, end: onClosed }));
    const handler = createAssistantSocketHandler({ findProject: demo, store: { current: () => ({ id: 'c', project: 'Demo', state: 'current' }), append: vi.fn(() => notice) }, bridge });
    handler(new Socket(), { url: '/ws/assistant?project=Demo' });
    bridge.mock.results[0].value.end();
    handler(new Socket(), { url: '/ws/assistant?project=Demo' });
    expect(bridge).toHaveBeenCalledTimes(2); expect(bridge.mock.results[0].value.attach).not.toHaveBeenCalled();
  });
  it('reports bridge start errors to the browser before closing with 1011', () => {
    const error = new Error('adapter unavailable'); const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const handler = createAssistantSocketHandler({ findProject: () => ({ name: 'Demo', path: '/tmp' }), store: { current: () => ({ id: 'c', project: 'Demo', state: 'current' }) }, bridge: () => { throw error; } });
      const ws = new Socket(); handler(ws, { url: '/ws/assistant?project=Demo' });
      expect(ws.sent).toContainEqual({ type: 'spawn_error', message: 'adapter unavailable' });
      expect(ws.code).toBe(1011); expect(log).toHaveBeenCalledWith(expect.stringContaining('[assistant]'), error);
    } finally { log.mockRestore(); }
  });
});
