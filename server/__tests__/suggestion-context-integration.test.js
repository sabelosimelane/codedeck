// Every provider from the raw files its CLI writes to the packet an advisor would get. Real: the search
// for the conversation, the session registry, the readers and the packet. Supplied:
// what tmux and the process table say.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createSuggestionContext } from '../prompt-suggestions/context.js';
import { findConversation } from '../prompt-suggestions/conversation-binding.js';
import { createConversationReaders } from '../prompt-suggestions/readers/index.js';
import { createSuggestionSessions } from '../prompt-suggestions/session-registry.js';
import { PROVIDER_FIXTURES } from './helpers/suggestion-providers.js';

vi.mock('node:child_process', async original => {
  const actual = await original();
  const spied = Object.fromEntries(Object.entries(actual).map(([name, value]) => [name, typeof value === 'function' && name !== 'ChildProcess' ? vi.fn(value) : value]));
  return { ...spied, default: spied };
});

const SOCKET = '/private/tmp/tmux-501/default';
const LONG = '🐈'.repeat(230);
const TURNS = [[`  Find the leak.\n${LONG}`, `Found it. ${LONG}\nIt is the timer.`], ['Do not push anything', 'Understood.'], ['Fix it', 'Fixed the timer.']];
const OTHER = [['Review the patch', 'Two remarks.']];
const uuid = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;

let home;
let cwd;
let panes;
let sessions;
let context;
let reported;
beforeEach(() => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'suggestion-')));
  home = path.join(root, 'home');
  cwd = path.join(root, 'work', 'app');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  panes = new Map();
  reported = [];
  sessions = createSuggestionSessions({ identify: async ids => new Map(ids.map(id => [id, panes.get(id) ?? null])) });
  const readers = createConversationReaders({ home, fs, Database });
  context = createSuggestionContext({
    sessions,
    readersFor: hostId => (hostId === 'local' ? readers : null),
    report: fault => reported.push(fault),
  });
  for (const value of Object.values(childProcess)) if (vi.isMockFunction(value)) value.mockClear();
  vi.spyOn(net.Socket.prototype, 'connect');
  vi.spyOn(globalThis, 'fetch');
});
afterEach(() => {
  try {
    // No advisor may be asked by any of this, whatever the outcome.
    for (const value of Object.values(childProcess)) if (vi.isMockFunction(value)) expect(value).not.toHaveBeenCalled();
    expect(net.Socket.prototype.connect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(path.dirname(home), { recursive: true, force: true });
  }
});

const TAB = { 1: { sessionId: 'app-1', paneId: '%1', pid: 101 }, 2: { sessionId: 'app-2', paneId: '%2', pid: 202 } };

/** Writes what the CLI in a tab wrote, and answers its processes and open files. */
function record(provider, tab, id, turns, extra = {}) {
  return PROVIDER_FIXTURES[provider].write({ home, cwd, socket: SOCKET, ...TAB[tab], id, turns, ...extra });
}
/** Looks which conversation a tab runs and binds it, as at a start or resume. */
async function bind(provider, tab, { argv, files = [] }, { incarnation = tab, sharedHistory = false } = {}) {
  const { sessionId, paneId, pid } = TAB[tab];
  panes.set(sessionId, { paneId, incarnationId: uuid(incarnation) });
  const found = await findConversation(
    { provider, cwd, paneId, tmuxSocketPath: SOCKET, processes: [{ pid, argv }], ...(provider === 'aider' ? { sharedHistory } : {}) },
    { home, fs, openFiles: async asked => (asked === pid ? files : []) },
  );
  if (!found) return null;
  return sessions.bind({ hostId: 'local', sessionId, paneId, incarnationId: uuid(incarnation), provider, cwd, worktreeRoot: cwd, ...found });
}
const read = (tab, hostId = 'local') => context.read(TAB[tab].sessionId, hostId);
const packetOf = turns => ({
  objective: turns[0][0],
  exchanges: turns.slice(0, -1).map(([user, assistant]) => ({ user, assistant })),
  currentRequest: turns.at(-1)[0],
  latestReply: turns.at(-1)[1],
});
const ready = (binding, turns) => ({
  state: 'ready',
  ordinal: expect.any(Number),
  identity: {
    hostId: 'local', sessionId: binding.sessionId, paneId: binding.paneId, incarnationId: binding.incarnationId,
    provider: binding.provider, conversationId: binding.conversationId, turnId: expect.stringMatching(/\S/),
  },
  packet: packetOf(turns),
});
const UNBOUND = { state: 'withheld', reason: 'unbound_session' };

it('covers every provider', () => {
  expect(Object.keys(PROVIDER_FIXTURES).sort()).toEqual([...SUGGESTION_PROVIDERS].sort());
});

describe.each(Object.keys(PROVIDER_FIXTURES))('%s', provider => {
  const { missing, malformed } = PROVIDER_FIXTURES[provider];

  it('builds and rechecks conversation-only suggestions despite large sensitive project files', async () => {
    const binding = await bind(provider, 1, record(provider, 1, uuid(1), TURNS));
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'password: fake-fixture' + 'a'.repeat(70464));
    fs.symlinkSync('AGENTS.md', path.join(cwd, 'CLAUDE.md'));
    const result = await read(1);
    expect(result.state, result.reason).toBe('ready');
    expect(result.packet).not.toHaveProperty('instructions');
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'Other rules');
    expect(context.confirms(binding, result)).toBe(true);
    expect(await read(1)).toEqual(result);
    expect(reported).toEqual([]);
  });

  it('gives the exact packet of the completed conversation, and the same turn when read again', async () => {
    const binding = await bind(provider, 1, record(provider, 1, uuid(1), TURNS));
    const result = await read(1);
    expect(result).toEqual(ready(binding, TURNS));
    expect(await read(1)).toEqual(result);
    expect(reported).toEqual([]);
  });

  it('leaves a running turn open and records the interruption without a completed reply', async () => {
    const request = 'Do the next check';
    const binding = await bind(provider, 1, record(provider, 1, uuid(1), [...TURNS, [request, null]]));
    const readers = createConversationReaders({ home, fs, Database });
    const events = async () => (await readers[provider].conversation({ conversationId: binding.conversationId, cwd })).events;
    expect(await read(1)).toEqual({ state: 'waiting' });
    const facts = async turnId => (await events()).filter(event => event.turnId === turnId && event.kind !== 'progress').map(event => event.kind);
    const prompt = (await events()).findLast(event => event.kind === 'prompt');
    expect(prompt).toMatchObject({ text: request });
    expect(await facts(prompt.turnId)).toEqual(['prompt']);
    record(provider, 1, uuid(1), [...TURNS, { request, interrupted: true }]);
    expect(await read(1)).toEqual({ state: 'waiting' });
    expect(await facts(prompt.turnId)).toEqual(['prompt', 'aborted']);
  });

  it('withholds with the exact reason when evidence is missing', async () => {
    const run = record(provider, 1, uuid(1), TURNS);
    await bind(provider, 1, run);
    missing.change({ home, cwd, ...TAB[1], id: uuid(1), run });
    expect(await read(1)).toEqual(missing.expected);
  });

  it('says invalid data for a malformed record, without quoting it', async () => {
    const run = record(provider, 1, uuid(1), TURNS);
    await bind(provider, 1, run);
    malformed({ home, cwd, ...TAB[1], id: uuid(1), run });
    expect(await read(1)).toEqual({ state: 'failed', reason: 'invalid_data' });
    expect(reported).toMatchObject([{ hostId: 'local', sessionId: 'app-1', provider }]);
    expect(reported[0].error.message).not.toContain('timer');
  });

  it('does not mix two terminals in one folder', async () => {
    const first = await bind(provider, 1, record(provider, 1, uuid(1), TURNS));
    const second = await bind(provider, 2, record(provider, 2, uuid(2), OTHER));
    expect(await read(1)).toEqual(ready(first, TURNS));
    expect(await read(2)).toEqual(ready(second, OTHER));
  });

  it('gives a replacement pane nothing of the terminal before it', async () => {
    const run = record(provider, 1, uuid(1), TURNS);
    await bind(provider, 1, run);
    panes.set('app-1', { paneId: '%1', incarnationId: uuid(9) });
    expect(await read(1)).toEqual(UNBOUND);
    panes.set('app-1', { paneId: '%7', incarnationId: uuid(1) });
    expect(await read(1)).toEqual(UNBOUND);
    panes.set('app-1', null);
    expect(await read(1)).toEqual(UNBOUND);
  });

  it('continues a resumed conversation in a new terminal, with the same turn identity', async () => {
    await bind(provider, 1, record(provider, 1, uuid(1), TURNS));
    const before = await read(1);
    panes.set('app-1', null);
    const resumed = await bind(provider, 2, record(provider, 2, uuid(1), TURNS, { resume: true }));
    // Aider cannot name an earlier conversation on its command line.
    if (provider !== 'aider') expect(resumed.origin).toBe('resume');
    const after = await read(2);
    expect(after).toEqual(ready(resumed, TURNS));
    expect(after.identity.turnId).toBe(before.identity.turnId);
    expect(after.ordinal).toBe(before.ordinal);
    expect(await read(1)).toEqual(UNBOUND);
  });

  it('forgets a cleared session until its new conversation is bound', async () => {
    await bind(provider, 1, record(provider, 1, uuid(1), TURNS));
    sessions.reset({ hostId: 'local', sessionId: 'app-1' });
    expect(await read(1)).toEqual(UNBOUND);
    const cleared = await bind(provider, 1, record(provider, 1, uuid(3), OTHER, { after: uuid(1) }));
    expect(await read(1)).toEqual(ready(cleared, OTHER));
  });
});

describe('whatever the provider', () => {
  it('refuses two Aiders that write one history file', async () => {
    expect(await bind('aider', 1, record('aider', 1, uuid(1), TURNS), { sharedHistory: true })).toBeNull();
    expect(await read(1)).toEqual(UNBOUND);
  });

  it('never answers a terminal of another host from local files', async () => {
    const binding = await bind('codex', 1, record('codex', 1, uuid(1), TURNS));
    await sessions.bind({ ...binding, hostId: 'build-box' });
    expect(await read(1, 'build-box')).toEqual({ state: 'withheld', reason: 'missing_objective' });
  });

  it('can use a Codex conversation even when a project instruction link is broken', async () => {
    const binding = await bind('codex', 1, record('codex', 1, uuid(1), TURNS));
    fs.symlinkSync(path.join(cwd, 'gone.md'), path.join(cwd, 'AGENTS.md'));
    const result = await read(1);
    expect(result).toEqual(ready(binding, TURNS));
    expect(context.confirms(binding, result)).toBe(true);
  });
});
