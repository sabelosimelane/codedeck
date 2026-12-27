// The rules that need no terminal, checked for every provider and reason against one recorded table
// (helpers/suggestion-matrix.js): turn identity, evidence, the advisor's output and the socket messages.
// SuggestionJourneyMatrix.test.jsx holds the bar to the same table.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claimKey, FAILURE_REASONS, requireAdvice, requireClaimMarker, requireContextPacket, requireTurnIdentity,
  SUGGESTION_PROVIDERS, SUGGESTION_STATES, WITHHELD_REASONS,
} from '../../shared/prompt-suggestions.mjs';
import {
  requireActionMessage, requireFocusMessage, requireInsertMessage, requireStateMessage,
} from '../../shared/suggestion-protocol.mjs';
import { createHostFs } from '../host-fs.js';
import { createClaimStore } from '../prompt-suggestions/claim-store.js';
import { createSuggestionContext } from '../prompt-suggestions/context.js';
import { findConversation } from '../prompt-suggestions/conversation-binding.js';
import { resolveInstructions, resolveInstructionsNow } from '../prompt-suggestions/instructions.js';
import { buildContextPacket } from '../prompt-suggestions/packet.js';
import { createConversationReaders } from '../prompt-suggestions/readers/index.js';
import { InvalidReplyError, readAdvisoryReply } from '../prompt-suggestions/reply.js';
import { createSuggestionSessions } from '../prompt-suggestions/session-registry.js';
import {
  ACCEPTED_TEXTS, MATRIX_ID, MATRIX_PACKET, MATRIX_RULES, MATRIX_TURNS, PROVIDER_MATRIX, REASON_MATRIX, REFUSED_TEXTS, STATE_MATRIX,
} from './helpers/suggestion-matrix.js';
import { PROVIDER_FIXTURES } from './helpers/suggestion-providers.js';

const PANE = { hostId: 'local', sessionId: 'app-1', paneId: '%1', incarnationId: '99999999-1111-4111-8111-111111111111' };
const SCOPE = { hostId: PANE.hostId, sessionId: PANE.sessionId, paneId: PANE.paneId };
const SOCKET = '/private/tmp/tmux-501/default';
const PID = 101;
const providers = Object.keys(PROVIDER_MATRIX);
const IDENTITY_FIELDS = ['hostId', 'sessionId', 'paneId', 'incarnationId', 'provider', 'conversationId', 'turnId'];

describe('the table is complete', () => {
  it('has every provider, with a complete fixture and one thing missing from it', () => {
    expect([...providers].sort()).toEqual([...SUGGESTION_PROVIDERS].sort());
    expect(Object.keys(PROVIDER_FIXTURES).sort()).toEqual([...SUGGESTION_PROVIDERS].sort());
    for (const { missing } of Object.values(PROVIDER_MATRIX)) {
      expect(missing.field).toMatch(/\S/);
      expect(['rows', 'sidecar', 'sql', 'text'].filter(kind => Object.hasOwn(missing, kind))).toHaveLength(1);
      expect(WITHHELD_REASONS).toContain(missing.reason);
    }
  });

  it('has every reason under its state, and every state', () => {
    const under = state => Object.keys(REASON_MATRIX).filter(reason => REASON_MATRIX[reason].state === state).sort();
    expect(under('withheld')).toEqual([...WITHHELD_REASONS].sort());
    expect(under('failed')).toEqual([...FAILURE_REASONS].sort());
    expect(Object.keys(REASON_MATRIX)).toHaveLength(13);
    expect(Object.keys(STATE_MATRIX).sort()).toEqual([...SUGGESTION_STATES].sort());
  });
});

let home;
let cwd;
let reported;
beforeEach(() => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'suggestion-matrix-')));
  home = path.join(root, 'home');
  cwd = path.join(root, 'work', 'app');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), MATRIX_RULES);
  reported = [];
});
afterEach(() => fs.rmSync(path.dirname(home), { recursive: true, force: true }));

/** Writes a provider's own files, binds the terminal by them, applies `change` and reads the evidence. */
async function evidence(provider, turns, change = () => {}) {
  const run = PROVIDER_FIXTURES[provider].write({ home, cwd, socket: SOCKET, paneId: PANE.paneId, pid: PID, id: MATRIX_ID, turns });
  const found = await findConversation(
    { provider, cwd, paneId: PANE.paneId, tmuxSocketPath: SOCKET, processes: [{ pid: PID, argv: run.argv }], ...(provider === 'aider' ? { sharedHistory: false } : {}) },
    { home, fs, openFiles: async () => run.files ?? [] },
  );
  const sessions = createSuggestionSessions({ identify: async ids => new Map(ids.map(id => [id, { paneId: PANE.paneId, incarnationId: PANE.incarnationId }])) });
  await sessions.bind({ ...PANE, provider, cwd, worktreeRoot: cwd, ...found });
  change(run.file);
  const readers = createConversationReaders({ home, fs, Database });
  const hostFs = createHostFs({ kind: 'local' });
  return createSuggestionContext({
    sessions,
    readersFor: () => readers,
    instructionsFor: input => resolveInstructions(input, { hostId: 'local', fs: hostFs }),
    instructionsNow: input => resolveInstructionsNow(input, {
      hostId: 'local',
      fs: { lstat: fs.lstatSync, realpath: fs.realpathSync.native, readFile: fs.readFileSync },
    }),
    report: fault => reported.push(fault),
  }).read(PANE.sessionId, PANE.hostId);
}

function rewrite(file, change) {
  const before = fs.readFileSync(file, 'utf8');
  const after = change(before);
  // A change that found nothing to take out would prove nothing.
  expect(after).not.toBe(before);
  fs.writeFileSync(file, after);
}

function takeOut({ rows, sidecar, sql, text }) {
  return file => {
    if (rows) rewrite(file, log => rows(log.trimEnd().split('\n').map(line => JSON.parse(line))).map(row => `${JSON.stringify(row)}\n`).join(''));
    else if (sidecar) rewrite(file.replace(/\.jsonl$/, '.json'), json => JSON.stringify(sidecar(JSON.parse(json))));
    else if (text) rewrite(file, text);
    else {
      const db = new Database(file);
      try { expect(db.prepare(sql).run().changes).toBe(1); } finally { db.close(); }
    }
  };
}

const inFolder = text => text.replace('{cwd}', cwd);
const recorded = (provider, turn) => ({
  identity: { ...PANE, provider, conversationId: inFolder(PROVIDER_MATRIX[provider].conversationId), turnId: inFolder(turn.turnId) },
  ordinal: turn.ordinal,
});

describe.each(providers)('%s: identity and evidence', provider => {
  const { latest, earlier, missing } = PROVIDER_MATRIX[provider];

  it('gives the recorded packet under the recorded identity', async () => {
    const result = await evidence(provider, MATRIX_TURNS);
    expect(result).toEqual({ state: 'ready', ...recorded(provider, latest), packet: MATRIX_PACKET });
    expect(requireContextPacket(result.packet)).toBe(result.packet);
    expect(requireTurnIdentity(result.identity)).toBe(result.identity);
    expect(reported).toEqual([]);
  });

  it(`withholds as ${missing.reason} without the ${missing.field}`, async () => {
    expect(await evidence(provider, MATRIX_TURNS, takeOut(missing))).toEqual({ state: 'withheld', reason: missing.reason });
    expect(reported).toEqual([]);
  });

  it('lets each turn be claimed once, and none from before it', async () => {
    const before = await evidence(provider, MATRIX_TURNS.slice(0, 2));
    expect(before).toMatchObject({ state: 'ready', ...recorded(provider, earlier) });
    const first = { identity: before.identity, ordinal: before.ordinal };
    const last = recorded(provider, latest);
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT)');
      const claims = createClaimStore(db);
      const claim = marker => claims.claim(marker, { binding: marker.identity });
      expect([first, first, last, last, first].map(claim)).toEqual(['claimed', 'duplicate', 'claimed', 'duplicate', 'stale']);
      expect(claims.read(SCOPE)).toEqual(last);
      // The terminal runs something else by now: another conversation, another pane or nothing.
      const cleared = { ...last.identity, conversationId: 'another' };
      for (const binding of [cleared, { ...last.identity, incarnationId: MATRIX_ID }, null]) expect(claims.claim(last, { binding })).toBe('stale');
      expect(claims.read(SCOPE)).toEqual(last);
      expect(claim({ identity: cleared, ordinal: 0 })).toBe('claimed');
    } finally { db.close(); }
  });

  it('refuses an identity with any field missing, blank or added', () => {
    const { identity, ordinal } = recorded(provider, latest);
    expect(Object.keys(identity).sort()).toEqual([...IDENTITY_FIELDS].sort());
    for (const field of IDENTITY_FIELDS) {
      const { [field]: _, ...partial } = identity;
      expect(() => requireTurnIdentity(partial), field).toThrow(new RegExp(`\\b${field}: `));
      expect(() => requireTurnIdentity({ ...identity, [field]: ' ' }), field).toThrow(new RegExp(`\\b${field}: `));
      expect(() => requireClaimMarker({ identity: partial, ordinal }), field).toThrow(`identity.${field}: `);
    }
    expect(() => requireTurnIdentity({ ...identity, title: 'x' })).toThrow('title: Unexpected field');
    for (const wrong of [undefined, null, -1, 1.5, '1']) expect(() => requireClaimMarker({ identity, ordinal: wrong })).toThrow('ordinal: ');
  });
});

it('keeps the claims of terminals with similar names apart', () => {
  const keys = [['a', 'b', '%1'], ['a","b', '%1', '%1'], ['a', 'b","%1', '%1'], ['a', 'b', '%11']]
    .map(([hostId, sessionId, paneId]) => claimKey({ hostId, sessionId, paneId }));
  expect(new Set(keys).size).toBe(keys.length);
});

describe('every reason to withhold has evidence that leads to it', () => {
  const turn = (index, user, assistant) => ({ turnId: `turn-${index}`, ordinal: index, user, assistant, status: 'completed' });
  const talk = (turns = MATRIX_TURNS, more = {}) => ({ conversationId: 'talk', cwd: '/srv/app', fromStart: true, continuous: true, turns: turns.map(([user, reply], index) => turn(index, user, reply)), ...more });
  const packet = (conversation, text = MATRIX_RULES) => buildContextPacket({ conversation, instructions: [{ path: 'AGENTS.md', text }] });
  const contextOf = (binding, instructions) => createSuggestionContext({
    sessions: { current: async () => binding },
    readersFor: () => ({ codex: { conversation: () => ({
      conversationId: 'talk', cwd: '/srv/app', fromStart: true,
      events: [
        { kind: 'prompt', seq: 0, turnId: 't', text: 'Fix it', source: 'typed' },
        { kind: 'reply', seq: 1, turnId: 't', text: 'Fixed.' },
        { kind: 'completed', seq: 2, turnId: 't' },
      ],
    }) } }),
    instructionsFor: async () => instructions,
    instructionsNow: () => instructions,
    report: fault => reported.push(fault),
  }).read(PANE.sessionId, PANE.hostId);
  const binding = { ...PANE, provider: 'codex', conversationId: 'talk', cwd: '/srv/app', worktreeRoot: '/srv/app', origin: 'start' };
  const cases = {
    unbound_session: () => contextOf(null, { instructions: [] }),
    missing_objective: () => packet(talk(MATRIX_TURNS, { fromStart: false })),
    incomplete_history: () => packet(talk(MATRIX_TURNS, { continuous: false })),
    missing_reply: () => packet(talk([...MATRIX_TURNS, ['And now?', null]])),
    instructions_unavailable: () => contextOf(binding, { reason: 'instructions_unavailable' }),
    unsafe_context: () => packet(talk([['Use ghp_inventedinventedinvented', 'Done.']])),
    context_too_large: () => packet(talk(), 'x'.repeat(32768)),
  };

  it('starts from evidence that is enough', async () => {
    expect(packet(talk())).toEqual({ state: 'ready', turnId: 'turn-2', ordinal: 2, packet: MATRIX_PACKET });
    expect(await contextOf(binding, { instructions: [] })).toMatchObject({ state: 'ready', ordinal: 2 });
  });

  it.each(WITHHELD_REASONS)('%s', async reason => {
    expect(await cases[reason]()).toEqual({ state: 'withheld', reason });
  });
});

const json = value => Buffer.from(JSON.stringify(value));
const refused = bytes => {
  let error;
  try { readAdvisoryReply('json', bytes); } catch (thrown) { error = thrown; }
  expect(error).toBeInstanceOf(InvalidReplyError);
  expect(REASON_MATRIX[error.code].state).toBe('failed');
  return error;
};

describe('what an advisor may answer', () => {
  it.each(providers)('takes the one suggestion recorded for %s', provider => {
    const advice = { kind: 'suggestion', text: PROVIDER_MATRIX[provider].suggestion };
    expect(readAdvisoryReply('json', json(advice))).toEqual(advice);
    expect(requireAdvice(advice)).toBe(advice);
  });

  it('takes a plain none', () => {
    expect(readAdvisoryReply('json', json({ kind: 'none' }))).toEqual({ kind: 'none' });
    expect(requireAdvice({ kind: 'none' })).toEqual({ kind: 'none' });
  });

  it.each(Object.entries(ACCEPTED_TEXTS))('takes %s', (_, text) => {
    expect(readAdvisoryReply('json', json({ kind: 'suggestion', text }))).toEqual({ kind: 'suggestion', text });
  });

  it.each(Object.entries(REFUSED_TEXTS))('refuses %s as text', (_, text) => {
    refused(json({ kind: 'suggestion', text }));
    expect(() => requireAdvice({ kind: 'suggestion', text })).toThrow('text: ');
  });

  it.each([
    ['nothing', ''],
    ['no JSON', 'Run the test.'],
    ['a list', '[{"kind":"none"}]'],
    ['two answers', '{"kind":"none"}\n{"kind":"none"}'],
    ['words around the answer', 'Here it is: {"kind":"none"}'],
    ['an unknown kind', '{"kind":"approve","text":"Run the test."}'],
    ['no kind', '{"text":"Run the test."}'],
    ['a suggestion without text', '{"kind":"suggestion"}'],
    ['none with a text', '{"kind":"none","text":"Run the test."}'],
    ['an unknown field', '{"kind":"suggestion","text":"Run the test.","send":true}'],
    ['the same key twice', '{"kind":"none","kind":"suggestion","text":"Run the test."}'],
    ['the same key twice, once escaped', '{"kind":"suggestion","text":"Run the test.","\\u0074ext":"Push it."}'],
  ])('refuses %s, without quoting it', (_, text) => {
    expect(refused(Buffer.from(text)).message).not.toMatch(/Run the test|Push it|Here it is|approve|send/);
  });

  it('refuses bytes that are no text', () => {
    refused(Buffer.from([0x7b, 0xff, 0x7d]));
  });
});

describe('socket messages', () => {
  const state = (name, more) => ({ type: 'suggestion_state', state: name, ...more });
  const shown = (text = 'Run the test.') => state('visible', { id: 'example-1', text });
  // One complete message for every state.
  const whole = Object.keys(STATE_MATRIX).flatMap(name => {
    if (name === 'visible') return [shown()];
    const reasons = Object.keys(REASON_MATRIX).filter(reason => REASON_MATRIX[reason].state === name);
    return reasons.length ? reasons.map(reason => state(name, { reason })) : [state(name)];
  });
  const messages = [
    ...whole.map(message => [requireStateMessage, message]),
    [requireFocusMessage, { type: 'suggestion_focus', active: true, inputGeneration: 4 }],
    [requireActionMessage, { type: 'suggestion_action', id: 'example-1', action: 'insert' }],
    [requireActionMessage, { type: 'suggestion_action', id: 'example-1', action: 'dismiss' }],
    [requireInsertMessage, { type: 'suggestion_insert', id: 'example-1', inputGeneration: 4 }],
  ];

  it.each(messages.map(([check, message]) => [JSON.stringify(message), check, message]))('takes %s, and not with a field more or less', (_, check, message) => {
    expect(check(message)).toBe(message);
    expect(() => check({ ...message, cwd: '/srv/app' })).toThrow('Unexpected field');
    for (const field of Object.keys(message)) {
      const { [field]: _removed, ...partial } = message;
      expect(() => check(partial), field).toThrow(new RegExp(`\\b${field}: `));
    }
  });

  it.each(Object.keys(REASON_MATRIX))('takes the reason %s only under its own state', reason => {
    for (const name of Object.keys(STATE_MATRIX)) {
      const attempt = () => requireStateMessage(state(name, { reason, ...(name === 'visible' ? { id: 'example-1', text: 'x' } : {}) }));
      if (name === REASON_MATRIX[reason].state) expect(attempt()).toMatchObject({ reason });
      else expect(attempt, name).toThrow('reason: ');
    }
  });

  it.each(Object.entries(REFUSED_TEXTS))('never shows %s', (_, text) => {
    expect(() => requireStateMessage(shown(text))).toThrow('text: ');
  });

  it.each(Object.entries(ACCEPTED_TEXTS))('shows %s', (_, text) => {
    expect(requireStateMessage(shown(text)).text).toBe(text);
  });
});
