import { describe, expect, it, vi } from 'vitest';
import { SuggestionBindingError, createSuggestionSessions, identityFor } from '../prompt-suggestions/session-registry.js';

const INC = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const binding = (extra = {}) => ({
  hostId: 'local', sessionId: 'app-1', paneId: '%1', incarnationId: INC(1), provider: 'codex',
  conversationId: 'conv-1', cwd: '/srv/app', worktreeRoot: '/srv/app', origin: 'start', ...extra,
});
const second = (extra = {}) => binding({ sessionId: 'app-2', paneId: '%2', incarnationId: INC(2), conversationId: 'conv-2', ...extra });

function setup() {
  const panes = new Map([['app-1', { incarnationId: INC(1), paneId: '%1' }], ['app-2', { incarnationId: INC(2), paneId: '%2' }]]);
  const identify = vi.fn(async ids => new Map(ids.map(id => [id, panes.get(id) ?? null])));
  return { panes, identify, sessions: createSuggestionSessions({ identify }) };
}
const refusal = code => ({ name: 'SuggestionBindingError', code });

describe('suggestion session registry', () => {
  it('binds at start and gives the turn identity of that terminal', async () => {
    const { sessions } = setup();
    await sessions.bind(binding());
    const current = await sessions.current('app-1', 'local');
    expect(current).toEqual(binding());
    expect(identityFor(current, 'turn-9')).toEqual({ hostId: 'local', sessionId: 'app-1', paneId: '%1', incarnationId: INC(1), provider: 'codex', conversationId: 'conv-1', turnId: 'turn-9' });
    expect(() => identityFor(current, ' ')).toThrow('turnId');
  });

  it('keeps two terminals in one folder apart', async () => {
    const { sessions } = setup();
    await Promise.all([sessions.bind(binding()), sessions.bind(second())]);
    expect((await sessions.current('app-1', 'local')).conversationId).toBe('conv-1');
    expect((await sessions.current('app-2', 'local')).conversationId).toBe('conv-2');
  });

  it('replaces the conversation on resume, and frees the earlier one', async () => {
    const { sessions } = setup();
    await sessions.bind(binding());
    await sessions.bind(binding({ conversationId: 'conv-old', origin: 'resume' }));
    expect(await sessions.current('app-1', 'local')).toMatchObject({ conversationId: 'conv-old', origin: 'resume' });
    await sessions.bind(second({ conversationId: 'conv-1' }));
    expect((await sessions.current('app-2', 'local')).conversationId).toBe('conv-1');
  });

  it.each([
    ['a replacement pane', { incarnationId: INC(1), paneId: '%7' }], ['a new incarnation', { incarnationId: INC(3), paneId: '%1' }],
    ['no main pane', { incarnationId: INC(1), paneId: null }], ['a terminal that is gone', null],
  ])('does not answer for %s, and refuses to bind to it', async (_name, live) => {
    const { sessions, panes } = setup();
    await sessions.bind(binding());
    panes.set('app-1', live);
    expect(await sessions.current('app-1', 'local')).toBeNull();
    await expect(sessions.bind(binding())).rejects.toMatchObject(refusal('not_live'));
  });

  it('refuses one conversation in two live terminals, also when they bind together', async () => {
    const { sessions } = setup();
    const results = await Promise.allSettled([sessions.bind(binding()), sessions.bind(second({ conversationId: 'conv-1' }))]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(results[1].reason).toBeInstanceOf(SuggestionBindingError);
    expect(results[1].reason).toMatchObject(refusal('conversation_in_use'));
    expect(await sessions.current('app-2', 'local')).toBeNull();
  });

  it('lets a conversation move once its terminal was replaced', async () => {
    const { sessions, panes } = setup();
    await sessions.bind(binding());
    panes.set('app-1', { incarnationId: INC(3), paneId: '%3' });
    await sessions.bind(second({ conversationId: 'conv-1', origin: 'resume' }));
    expect((await sessions.current('app-2', 'local')).conversationId).toBe('conv-1');
    panes.set('app-1', { incarnationId: INC(1), paneId: '%1' });
    expect(await sessions.current('app-1', 'local')).toBeNull();
  });

  it('allows the same id for another provider', async () => {
    const { sessions } = setup();
    await sessions.bind(binding());
    await sessions.bind(second({ conversationId: 'conv-1', provider: 'muse' }));
    expect(await sessions.current('app-2', 'local')).toMatchObject({ conversationId: 'conv-1', provider: 'muse' });
  });

  it.each(['reset', 'release'])('forgets the conversation on %s, and binds again after it', async method => {
    const { sessions } = setup();
    await sessions.bind(binding());
    sessions[method]({ hostId: 'local', sessionId: 'app-1' });
    expect(await sessions.current('app-1', 'local')).toBeNull();
    await sessions.bind(binding({ conversationId: 'conv-new' }));
    expect((await sessions.current('app-1', 'local')).conversationId).toBe('conv-new');
  });

  it('does not store a bind that a reset overtook', async () => {
    const { sessions } = setup();
    const pending = sessions.bind(binding());
    sessions.reset({ hostId: 'local', sessionId: 'app-1' });
    await expect(pending).rejects.toMatchObject(refusal('superseded'));
    expect(await sessions.current('app-1', 'local')).toBeNull();
  });

  it('does not answer with a conversation that was reset during the reading', async () => {
    const { sessions } = setup();
    await sessions.bind(binding());
    const reading = sessions.current('app-1', 'local');
    sessions.reset({ hostId: 'local', sessionId: 'app-1' });
    expect(await reading).toBeNull();
  });

  it('passes on a failed look at the terminals, and keeps the binding', async () => {
    const { sessions, identify } = setup();
    await sessions.bind(binding());
    identify.mockRejectedValueOnce(new Error('tmux did not answer'));
    await expect(sessions.current('app-1', 'local')).rejects.toThrow('tmux did not answer');
    identify.mockRejectedValueOnce(new Error('tmux did not answer'));
    await expect(sessions.bind(binding())).rejects.toThrow('tmux did not answer');
    expect(await sessions.current('app-1', 'local')).toEqual(binding());
  });

  it('answers null for another host and an unknown session', async () => {
    const { sessions } = setup();
    await sessions.bind(binding());
    expect(await sessions.current('app-1', 'build-box')).toBeNull();
    expect(await sessions.current('app-3', 'local')).toBeNull();
  });

  it('keeps its own copy of what it was given', async () => {
    const { sessions } = setup();
    const given = binding();
    const pending = sessions.bind(given);
    given.conversationId = 'changed';
    await pending;
    expect((await sessions.current('app-1', 'local')).conversationId).toBe('conv-1');
  });

  it.each([
    ['hostId', ''], ['sessionId', 'a\nb'], ['paneId', '1'], ['incarnationId', 'x'], ['provider', 'other'], ['conversationId', ' '],
    ['cwd', 'app'], ['worktreeRoot', null], ['origin', 'guess'], ['surplus', 1],
  ])('refuses a binding with a bad %s before looking at the terminal', async (field, value) => {
    const { sessions, identify } = setup();
    await expect(sessions.bind(binding({ [field]: value }))).rejects.toThrow(field);
    expect(identify).not.toHaveBeenCalled();
  });

  it.each([
    ['no Map', {}], ['a missing session', new Map()], ['a bad incarnation', new Map([['app-1', { incarnationId: 'x', paneId: '%1' }]])],
    ['a bad pane', new Map([['app-1', { incarnationId: INC(1), paneId: 1 }]])],
  ])('refuses a malformed look at the terminals: %s', async (_name, answer) => {
    const sessions = createSuggestionSessions({ identify: async () => answer });
    await expect(sessions.bind(binding())).rejects.toThrow('terminal identity');
  });

  it('refuses bad keys and a missing port', async () => {
    const { sessions } = setup();
    await expect(sessions.current('', 'local')).rejects.toThrow('sessionId');
    expect(() => sessions.reset({ hostId: '', sessionId: 'app-1' })).toThrow('hostId');
    expect(() => sessions.release({ hostId: 'local' })).toThrow('sessionId');
    expect(() => createSuggestionSessions({})).toThrow('identify');
  });
});
