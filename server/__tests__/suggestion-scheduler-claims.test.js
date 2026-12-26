import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimKey } from '../../shared/prompt-suggestions.mjs';
import { createClaimStore } from '../prompt-suggestions/claim-store.js';
import { SuggestionRecordError } from '../prompt-suggestions/settings-store.js';

const scope = { hostId: 'local', sessionId: 'dev', paneId: '%1' };
const binding = {
  ...scope, incarnationId: 'instance-a', provider: 'codex', conversationId: 'conversation-a',
  cwd: '/project', worktreeRoot: '/project', origin: 'start',
};
const marker = {
  identity: { ...scope, incarnationId: 'instance-a', provider: 'codex', conversationId: 'conversation-a', turnId: 'turn-a' },
  ordinal: 12,
};
const next = (changes, ordinal) => ({ identity: { ...marker.identity, ...changes }, ordinal });
const key = claimKey(scope);
const deleted = Symbol('omitted');
let directory;
let filename;
let db;
let store;

beforeEach(() => {
  directory = mkdtempSync(join(process.cwd(), '.suggestion-claims-test-'));
  filename = join(directory, 'claims.sqlite');
  db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  store = createClaimStore(db);
});

afterEach(() => {
  if (db?.open) db.close();
  rmSync(directory, { recursive: true, force: true });
});

function storeRaw(value) {
  db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run(key, value);
}

async function raceClaims() {
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const databaseModule = createRequire(import.meta.url).resolve('better-sqlite3');
  const claimModule = new URL('../prompt-suggestions/claim-store.js', import.meta.url).href;
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    const Database = require(workerData.databaseModule);
    (async () => {
      const { createClaimStore } = await import(workerData.claimModule);
      const db = new Database(workerData.filename);
      const store = createClaimStore(db);
      parentPort.postMessage('ready');
      Atomics.wait(workerData.gate, 0, 0);
      try {
        parentPort.postMessage(store.claim(workerData.marker, { binding: workerData.binding }));
      } finally {
        db.close();
      }
    })().catch(error => { setImmediate(() => { throw error; }); });
  `;

  let ready = 0;
  const workers = [];
  try {
    return await Promise.all(Array.from({ length: 2 }, () => new Promise((resolve, reject) => {
      const worker = new Worker(source, {
        eval: true, workerData: { gate, filename, databaseModule, claimModule, marker, binding },
      });
      workers.push(worker);
      worker.on('message', message => {
        if (message !== 'ready') {
          resolve(message);
          return;
        }
        ready += 1;
        if (ready === 2) {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        }
      });
      worker.on('error', reject);
      worker.on('exit', code => reject(new Error(`Claim worker exited before responding (${code})`)));
    })));
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

describe('durable latest-turn claims', () => {
  it('serializes competing SQLite connections and stores only the marker', async () => {
    expect(store.read(scope)).toBeNull();
    expect((await raceClaims()).sort()).toEqual(['claimed', 'duplicate']);
    const rows = db.prepare('SELECT key, value FROM configs').all();
    expect(rows.map(row => ({ key: row.key, value: JSON.parse(row.value) }))).toEqual([{ key, value: marker }]);
  });

  it('rejects duplicates, older turns and rival turns at the same ordinal across restart', () => {
    expect(store.claim(marker, { binding })).toBe('claimed');
    db.close();
    db = new Database(filename);
    store = createClaimStore(db);
    expect(store.read(scope)).toEqual(marker);
    expect(store.claim(next({}, 13), { binding })).toBe('duplicate');
    expect(store.claim(next({ turnId: 'older' }, 11), { binding })).toBe('stale');
    expect(store.claim(next({ turnId: 'rival' }, 12), { binding })).toBe('stale');
    expect(store.read(scope)).toEqual(marker);
    const later = next({ turnId: 'later' }, 14);
    expect(store.claim(later, { binding })).toBe('claimed');
    expect(store.read(scope)).toEqual(later);
  });

  it.each([
    ['another conversation', { conversationId: 'conversation-b' }],
    ['a replaced pane instance', { incarnationId: 'instance-b' }],
    ['a different provider with the same conversation ID', { provider: 'claude' }],
  ])('requires live confirmation of %s and rejects late evidence from the old binding', (_case, change) => {
    expect(store.claim(marker, { binding: null })).toBe('stale');
    expect(store.read(scope)).toBeNull();
    expect(store.claim(marker, { binding })).toBe('claimed');
    const replacement = next(change, 0);
    const live = { ...binding, ...change };
    expect(store.claim(replacement, { binding })).toBe('stale');
    expect(store.read(scope)).toEqual(marker);
    expect(store.claim(replacement, { binding: live })).toBe('claimed');
    expect(store.claim(marker, { binding: live })).toBe('stale');
    expect(store.read(scope)).toEqual(replacement);
  });

  it.each(Object.entries({
    hostId: 'remote', sessionId: 'other', paneId: '%2',
    incarnationId: 'other', provider: 'claude', conversationId: 'other',
  }))('compares the live binding field %s before claiming', (field, value) => {
    expect(store.claim(marker, { binding: { ...binding, [field]: value } })).toBe('stale');
    expect(store.read(scope)).toBeNull();
  });

  const damagedFields = Object.keys(marker.identity).flatMap(field => [
    [field, deleted], [field, null], [field, ''],
  ]);
  it.each([
    ...damagedFields,
    ['hostId', 'remote'], ['sessionId', 'other'], ['paneId', '%2'],
    ['provider', 'unknown'], ['extra', 'example private payload'],
  ])('rejects damaged stored identity field %s without replacing the row', (field, value) => {
    const identity = { ...marker.identity, [field]: value };
    if (value === deleted) delete identity[field];
    const raw = JSON.stringify({ ...marker, identity });
    storeRaw(raw);
    expect(() => store.read(scope)).toThrow(SuggestionRecordError);
    expect(() => store.claim(next({ turnId: 'later' }, 13), { binding })).toThrow(SuggestionRecordError);
    try {
      store.read(scope);
    } catch (error) {
      expect(error.fields).toEqual(['identity.' + field]);
      expect(error.message).not.toContain('example private payload');
    }
    expect(db.prepare('SELECT value FROM configs WHERE key = ?').get(key).value).toBe(raw);
  });

  it.each([
    ['value', '{'],
    ['value', 'null'],
    ['identity', JSON.stringify({ ordinal: 3 })],
    ['ordinal', JSON.stringify({ identity: marker.identity })],
    ...[null, -1, 0.25, '12', Number.MAX_SAFE_INTEGER + 1].map(ordinal =>
      ['ordinal', JSON.stringify({ ...marker, ordinal })]),
    ['extra', JSON.stringify({ ...marker, extra: 'example private payload' })],
  ])('rejects malformed stored record field %s', (field, raw) => {
    storeRaw(raw);
    expect(() => store.read(scope)).toThrow(expect.objectContaining({ name: 'SuggestionRecordError', fields: [field] }));
  });

  it('validates a candidate before attempting to persist it', () => {
    expect(() => store.claim(next({ turnId: '' }, 12), { binding })).toThrow(/identity\.turnId/);
    expect(() => store.claim(next({}, -1), { binding })).toThrow(/ordinal/);
    expect(() => store.claim({ ...marker, advice: 'extra' }, { binding })).toThrow(/advice/);
    expect(store.read(scope)).toBeNull();
  });

  it('expires exactly one host and session, across panes, with quoted and wildcard-like names', () => {
    const target = { hostId: 'host"_%', sessionId: 'session"%_' };
    const keys = [
      { ...target, paneId: '%1' },
      { ...target, paneId: '%2' },
      { ...target, hostId: target.hostId + 'suffix', paneId: '%1' },
      { ...target, sessionId: target.sessionId + 'suffix', paneId: '%1' },
      { ...target, hostId: 'host"ab', paneId: '%1' },
      { ...target, sessionId: 'session"abc', paneId: '%1' },
      { ...target, hostId: 'HOST"_%', paneId: '%1' },
    ];
    for (const entry of keys) {
      expect(store.claim(next(entry, 12), { binding: { ...binding, ...entry } })).toBe('claimed');
    }
    db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run('unrelated', '{}');
    expect(() => store.expire({ hostId: target.hostId })).toThrow(/sessionId/);
    store.expire(target);
    store.expire(target);
    expect(keys.slice(0, 2).map(entry => store.read(entry))).toEqual([null, null]);
    expect(keys.slice(2).map(entry => store.read(entry))).toEqual(keys.slice(2).map(entry => next(entry, 12)));
    expect(db.prepare('SELECT value FROM configs WHERE key = ?').get('unrelated').value).toBe('{}');
  });
});
