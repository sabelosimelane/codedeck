import fs from 'node:fs';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createSuggestionContext } from '../prompt-suggestions/context.js';

const binding = Object.freeze({
  hostId: 'local', sessionId: 'app-1', paneId: '%1', incarnationId: '11111111-1111-4111-8111-111111111111', provider: 'codex',
  conversationId: 'conv-1', cwd: '/srv/app/web', worktreeRoot: '/srv/app', origin: 'start',
});
const turn = (seq, id, user, assistant) => [
  { kind: 'prompt', seq, turnId: id, text: user, source: 'typed' },
  ...(assistant === null ? [] : [{ kind: 'reply', seq: seq + 1, turnId: id, text: assistant }]),
  { kind: 'completed', seq: seq + 2, turnId: id },
];
const conversation = (extra = {}) => ({ conversationId: 'conv-1', cwd: '/srv/app/web', fromStart: true, events: turn(0, 'a', 'Find the leak', 'Found it.'), ...extra });
const RULES = [{ path: 'AGENTS.md', text: 'Stay local.' }];

function setup({ read = () => conversation(), current = async () => binding, readersFor, instructionsFor, instructionsNow } = {}) {
  const ports = {
    sessions: { current: vi.fn(current) },
    readersFor: vi.fn(readersFor ?? (() => ({ codex: { conversation: read } }))),
    instructionsFor: vi.fn(instructionsFor ?? (async () => ({ instructions: RULES }))),
    instructionsNow: vi.fn(instructionsNow ?? (() => ({ instructions: RULES }))),
    report: vi.fn(),
  };
  const context = createSuggestionContext(ports);
  return { ...ports, confirms: context.confirms, read: () => context.read('app-1', 'local') };
}
const coded = code => Object.assign(new Error(`${code}: refused`), { code });

describe('synchronous evidence confirmation', () => {
  it.each([
    ['unchanged', () => conversation(), true],
    ['record gone', () => null, false],
    ['newer turn', () => conversation({ events: [...conversation().events, ...turn(3, 'b', 'Check it', 'Checked.')] }), false],
    ['changed text', () => conversation({ events: turn(0, 'a', 'Find the leak', 'Still looking.') }), false],
    ['changed ordinal', () => conversation({ events: turn(1, 'a', 'Find the leak', 'Found it.') }), false],
  ])('checks %s without awaiting a port', async (_name, record, expected) => {
    const read = vi.fn(() => conversation());
    const context = setup({ read });
    const candidate = await context.read();
    read.mockImplementation(record);

    expect(context.confirms(binding, candidate)).toBe(expected);
    expect(context.instructionsFor).toHaveBeenCalledOnce();
    expect(context.report).not.toHaveBeenCalled();
  });

  const inheritedRules = [...RULES, { path: 'web/AGENTS.md', text: 'Run focused tests.' }];

  it.each([
    ['unchanged', { instructions: structuredClone(inheritedRules) }, true],
    ['revised', { instructions: [RULES[0], { path: 'web/AGENTS.md', text: 'Stop.' }] }, false],
    ['removed', { instructions: RULES }, false],
    ['added', { instructions: [...inheritedRules, { path: 'web/AGENTS.override.md', text: 'Wait.' }] }, false],
    ['reordered', { instructions: [...inheritedRules].reverse() }, false],
    ['unavailable', { reason: 'instructions_unavailable' }, false],
  ])('checks %s instructions for the bound worktree after reading the transcript', async (_name, answer, expected) => {
    const read = vi.fn(() => conversation());
    const context = setup({
      read,
      instructionsFor: async () => ({ instructions: inheritedRules }),
      instructionsNow: () => answer,
    });
    const candidate = await context.read();
    read.mockClear();

    expect(context.confirms(binding, candidate)).toBe(expected);
    expect(context.instructionsNow).toHaveBeenCalledExactlyOnceWith({
      hostId: binding.hostId, provider: binding.provider, cwd: binding.cwd, worktreeRoot: binding.worktreeRoot,
    });
    expect(read).toHaveBeenCalledBefore(context.instructionsNow);
    expect(context.instructionsFor).toHaveBeenCalledOnce();
  });

  it.each([
    ['fulfilled promise', async () => ({ instructions: RULES }), 'instructionsNow must be synchronous'],
    ['rejected promise', async () => { throw new Error('async failure'); }, 'instructionsNow must be synchronous'],
    ['invalid answer', () => ({ reason: 'unknown' }), 'instructions must be a list'],
    ['defect', () => { throw new TypeError('port defect'); }, 'port defect'],
  ])('surfaces %s from the instruction port', async (_name, instructionsNow, message) => {
    const context = setup({ instructionsNow });
    const candidate = await context.read();
    expect(() => context.confirms(binding, candidate)).toThrow(message);
    expect(context.report).not.toHaveBeenCalled();
  });

  it.each([new Error('invalid history ordinal'), coded('EACCES')])('reports and refuses %s', async error => {
    const read = vi.fn(() => conversation());
    const context = setup({ read });
    const candidate = await context.read();
    read.mockImplementation(() => { throw error; });

    expect(context.confirms(binding, candidate)).toBe(false);
    expect(context.report).toHaveBeenCalledExactlyOnceWith({
      hostId: 'local', sessionId: 'app-1', provider: 'codex', error,
    });
  });

  it('surfaces a reader defect', async () => {
    const read = vi.fn(() => conversation());
    const context = setup({ read });
    const candidate = await context.read();
    const error = new TypeError('reader programming error');
    read.mockImplementation(() => { throw error; });

    expect(() => context.confirms(binding, candidate)).toThrow(error);
    expect(context.report).not.toHaveBeenCalled();
  });

  it.each(['readersFor', 'conversation'])('refuses a promise from %s', async port => {
    const read = vi.fn(() => conversation());
    const readersFor = vi.fn(() => ({ codex: { conversation: read } }));
    const context = setup({ readersFor });
    const candidate = await context.read();
    const asyncPort = port === 'readersFor' ? readersFor : read;
    asyncPort.mockResolvedValue(asyncPort());

    expect(() => context.confirms(binding, candidate)).toThrow(`${port} must be synchronous`);
    expect(context.report).not.toHaveBeenCalled();
  });
});

describe('suggestion context', () => {
  it('gives the packet and the identity of the turn it was built from', async () => {
    const context = setup();
    expect(await context.read()).toEqual({
      state: 'ready', ordinal: 2,
      identity: { hostId: 'local', sessionId: 'app-1', paneId: '%1', incarnationId: binding.incarnationId, provider: 'codex', conversationId: 'conv-1', turnId: 'a' },
      packet: { objective: 'Find the leak', exchanges: [], currentRequest: 'Find the leak', latestReply: 'Found it.', instructions: RULES },
    });
    expect(context.sessions.current).toHaveBeenCalledWith('app-1', 'local');
    expect(context.instructionsFor).toHaveBeenCalledWith({ hostId: 'local', provider: 'codex', cwd: '/srv/app/web', worktreeRoot: '/srv/app' });
    expect(context.report).not.toHaveBeenCalled();
  });

  it('reads nothing for a terminal without a conversation', async () => {
    const context = setup({ current: async () => null });
    expect(await context.read()).toEqual({ state: 'withheld', reason: 'unbound_session' });
    expect(context.readersFor).not.toHaveBeenCalled();
    expect(context.instructionsFor).not.toHaveBeenCalled();
  });

  it.each([['gone', null], ['another pane', { ...binding, incarnationId: '22222222-2222-4222-8222-222222222222' }], ['another conversation', { ...binding, conversationId: 'conv-2' }]])('drops the answer when the terminal is %s by the time it is ready', async (_name, later) => {
    const current = vi.fn().mockResolvedValueOnce(binding).mockResolvedValue(later);
    expect(await setup({ current }).read()).toEqual({ state: 'withheld', reason: 'unbound_session' });
  });

  it.each([
    ['nothing was recorded', { read: () => null }, { state: 'withheld', reason: 'missing_objective' }],
    ['the host has no readers', { readersFor: () => null }, { state: 'withheld', reason: 'missing_objective' }],
    ['the turn still runs', { read: () => conversation({ events: turn(0, 'a', 'Find it', null).slice(0, 1) }) }, { state: 'waiting' }],
    ['the reply is missing', { read: () => conversation({ events: turn(0, 'a', 'Find it', null) }) }, { state: 'withheld', reason: 'missing_reply' }],
  ])('looks for no instructions when %s', async (_name, ports, expected) => {
    const context = setup(ports);
    expect(await context.read()).toEqual(expected);
    expect(context.instructionsFor).not.toHaveBeenCalled();
  });

  it('withholds when the instructions could not be established', async () => {
    expect(await setup({ instructionsFor: async () => ({ reason: 'instructions_unavailable' }) }).read()).toEqual({ state: 'withheld', reason: 'instructions_unavailable' });
  });

  it('says invalid data for a malformed record, and reports which one', async () => {
    const error = new Error('/home/x.jsonl:3: invalid ordinal');
    const context = setup({ read: () => { throw error; } });
    expect(await context.read()).toEqual({ state: 'failed', reason: 'invalid_data' });
    expect(context.report).toHaveBeenCalledExactlyOnceWith({ hostId: 'local', sessionId: 'app-1', provider: 'codex', error });
    // Events that contradict each other are malformed too.
    const twice = [...turn(0, 'a', 'One', 'Two'), { kind: 'progress', seq: 0, turnId: 'a' }];
    expect(await setup({ read: () => conversation({ events: twice }) }).read()).toEqual({ state: 'failed', reason: 'invalid_data' });
  });

  it.each(['EACCES', 'SQLITE_BUSY'])('withholds and reports a history that could not be read (%s)', async code => {
    const context = setup({ read: () => { throw coded(code); } });
    expect(await context.read()).toEqual({ state: 'withheld', reason: 'incomplete_history' });
    expect(context.report).toHaveBeenCalledOnce();
  });

  it('calls a damaged database invalid data', async () => {
    expect(await setup({ read: () => { throw coded('SQLITE_CORRUPT'); } }).read()).toEqual({ state: 'failed', reason: 'invalid_data' });
  });

  it('does not hide a defect or a failed look at the terminal', async () => {
    await expect(setup({ read: () => { throw new TypeError('x is not a function'); } }).read()).rejects.toThrow('x is not a function');
    await expect(setup({ current: async () => { throw new Error('tmux timed out'); } }).read()).rejects.toThrow('tmux timed out');
  });

  it.each([
    ['conversationId', { read: () => conversation({ conversationId: 'conv-2' }) }], ['cwd', { read: () => conversation({ cwd: '/srv/app' }) }],
    ['readers', { readersFor: () => ({}) }], ['readers', { readersFor: () => undefined }],
    ['instructions', { instructionsFor: async () => null }], ['instructions', { instructionsFor: async () => ({ reason: 'other' }) }], ['instructions', { instructionsFor: async () => ({ instructions: RULES, reason: 'instructions_unavailable' }) }],
  ])('refuses a port that answers with a wrong %s', async (field, ports) => {
    await expect(setup(ports).read()).rejects.toThrow(field);
  });

  it.each(['sessions', 'readersFor', 'instructionsFor', 'instructionsNow', 'report'])('needs %s', name => {
    const { sessions, readersFor, instructionsFor, instructionsNow, report } = setup();
    expect(() => createSuggestionContext({ sessions, readersFor, instructionsFor, instructionsNow, report, [name]: undefined })).toThrow(name);
  });
});

describe('conversation readers', () => {
  // Imported here: the module needs every provider's reader.
  const load = () => import('../prompt-suggestions/readers/index.js');
  it('has one reader for every provider', async () => {
    const readers = (await load()).createConversationReaders({ home: '/nowhere/home', fs, Database });
    expect(Object.keys(readers).sort()).toEqual([...SUGGESTION_PROVIDERS].sort());
    for (const reader of Object.values(readers)) expect(reader.conversation).toBeTypeOf('function');
  });
  it.each([['home', { home: 'relative' }], ['fs', { fs: null }], ['Database', { Database: null }]])('needs %s', async (field, extra) => {
    const { createConversationReaders } = await load();
    expect(() => createConversationReaders({ home: '/nowhere/home', fs, Database, ...extra })).toThrow(field);
  });
});
