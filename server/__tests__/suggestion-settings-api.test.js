import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SUGGESTION_PROVIDERS, backgroundKey, firstUseSettings, settingsKey } from '../../shared/prompt-suggestions.mjs';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createSuggestionSettingsStore } from '../prompt-suggestions/settings-store.js';
import { createPromptSuggestionsRouter, isSuggestionPath } from '../routes/prompt-suggestions.js';
import { mountPrivateAccess } from '../terminal-driver/service.js';
import { loopbackTestServer } from './helpers/loopback-test-server.js';

const BASE = '/api/prompt-suggestions';
const SETTINGS = `${BASE}/settings`;
const backgroundUrl = id => `${BASE}/agents/${id}/background`;
const BACKGROUND_ROUTE = `${BASE}/agents/:agentId/background`;
const HOST = 'localhost:43001';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNKNOWN_AGENT = '99999999-9999-4999-8999-999999999999';
const TITLES = { 400: 'Bad Request', 404: 'Not Found', 405: 'Method Not Allowed', 409: 'Conflict', 500: 'Internal Server Error', 503: 'Service Unavailable' };

const cleanup = [];
let directory;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'suggestion-settings-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup.splice(0).forEach(close => close());
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The access rules, the router, the store and SQLite as the backend puts them together. */
async function setup({ storeOptions = {}, wrapStore = store => store } = {}) {
  const file = path.join(directory, 'config.db');
  const db = new Database(file, { timeout: 20 });
  cleanup.push(() => db.close());
  db.exec('CREATE TABLE IF NOT EXISTS configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const agentStore = createAgentStore(db);
  const preset = agentStore.create({ name: 'Advisor', launchCommand: 'command codex --model gpt-6-sol', resetCommand: '/clear' });
  const custom = agentStore.create({ name: 'Launcher', launchCommand: 'example-launcher --start', resetCommand: '/clear' });
  const store = wrapStore(createSuggestionSettingsStore(db, { agentStore, ...storeOptions }));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const app = express();
  mountPrivateAccess(app, { access: { owner: 'owner@example.test', serveOrigin: 'https://deck.tail.test' }, logger });
  const globalParser = vi.fn(express.json());
  app.use((req, res, next) => (isSuggestionPath(req.path) ? next() : globalParser(req, res, next)));
  app.use(createPromptSuggestionsRouter({ store, logger }));
  app.all('/api/*', (req, res) => res.json({ other: req.body ?? null }));
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ error: 'other handler' }));
  const server = await loopbackTestServer(app);

  const send = (method, url, body, headers = {}) => {
    const pending = request(server)[method](url).set({ Host: HOST, ...headers });
    if (body === undefined) return pending;
    // Bytes go out as they are; the client would write a Buffer as JSON.
    return Buffer.isBuffer(body) ? pending.serialize(bytes => bytes).send(body) : pending.send(body);
  };
  return {
    db, file, agentStore, preset, custom, store, logger, globalParser, server, send,
    rows: () => db.prepare('SELECT key, value FROM configs ORDER BY key').all(),
    write: (key, value) => db.prepare('INSERT OR REPLACE INTO configs VALUES (?, ?)').run(key, value),
    lines: () => [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls],
  };
}

const settingsBody = (over = {}) => ({ ...firstUseSettings(), ...over });
const allOff = () => Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, false]));
const autoBody = (agent, over = {}) => ({ agentId: agent.id, agentRevision: agent.revision, revision: 0, mode: 'auto', executable: null, args: [], ...over });
const explicitBody = (agent, over = {}) => autoBody(agent, { mode: 'explicit', executable: process.execPath, args: ['--text-only'], ...over });
const without = (value, field) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));

function expectOk(response) {
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.headers['content-type']).toMatch(/^application\/json/);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['x-trace-id']).toMatch(UUID);
  return response.body;
}

/** One problem document with its headers, and its one log line with nothing but known names. */
function expectProblem(app, response, status, { fields = null, route = null } = {}) {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(response.headers['cache-control']).toBe('no-store');
  const { body } = response;
  const keys = ['type', 'title', 'timestamp', 'status', 'error', 'message', 'path', 'traceId', ...(status === 400 ? ['errors'] : [])];
  expect(Object.keys(body).sort()).toEqual(keys.sort());
  expect(body).toMatchObject({ type: 'about:blank', title: TITLES[status], status, error: status === 400 ? 'Validation Error' : TITLES[status] });
  expect(body.message.trim()).not.toBe('');
  expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
  expect(body.path).toBe(response.request.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0]);
  expect(body.traceId).toMatch(UUID);
  expect(response.headers['x-trace-id']).toBe(body.traceId);
  if (status === 400) {
    expect(body.errors.length).toBeGreaterThan(0);
    for (const error of body.errors) {
      expect(Object.keys(error).sort()).toEqual(['field', 'message']);
      expect(error.message.trim()).not.toBe('');
    }
    expect(new Set(body.errors.map(({ field }) => field)).size).toBe(body.errors.length);
  }
  if (fields !== null) expect(body.errors.map(({ field }) => field).sort()).toEqual([...fields].sort());
  const lines = app.lines().filter(([, data]) => data?.traceId === body.traceId);
  expect(lines).toHaveLength(1);
  const [event, line] = lines[0];
  expect(event).toBe(status < 500 ? 'suggestions.request_refused' : 'suggestions.request_failed');
  expect(line).toMatchObject({ method: response.request.method, status });
  expect(Object.keys(line).sort()).toEqual(['fields', 'method', 'route', 'status', 'time', 'traceId', ...(status < 500 ? [] : ['fault'])].sort());
  if (route !== null) expect(line.route).toBe(route);
  return { body, line };
}

describe('paths and construction', () => {
  it('matches its own paths in any case and no look-alike', () => {
    for (const value of [BASE, `${BASE}/`, SETTINGS, backgroundUrl('x'), SETTINGS.toUpperCase()]) expect(isSuggestionPath(value), value).toBe(true);
    for (const value of [`${BASE}-export`, `${BASE}2/settings`, '/api/prompt-suggestion', `/x${SETTINGS}`, '/api/config']) expect(isSuggestionPath(value), value).toBe(false);
    expect(() => isSuggestionPath(undefined)).toThrow(/path/);
  });

  it('names a missing part', () => {
    const store = { settings() {}, saveSettings() {}, background() {}, saveBackground() {} };
    const logger = { warn() {}, error() {} };
    for (const name of Object.keys(store)) expect(() => createPromptSuggestionsRouter({ store: without(store, name), logger })).toThrow(`store.${name}`);
    for (const name of Object.keys(logger)) expect(() => createPromptSuggestionsRouter({ store, logger: without(logger, name) })).toThrow(`logger.${name}`);
  });

  it('leaves every other request, its parser, headers and errors as released clients know them', async () => {
    const app = await setup();
    const other = await app.send('put', '/api/config/editorCommand', { value: 'code' });
    expect(other.body).toEqual({ other: { value: 'code' } });
    expect(other.headers['x-trace-id']).toBeUndefined();
    expect(other.headers['cache-control']).toBeUndefined();
    const lookAlike = await app.send('post', `${BASE}-export`, '{', { 'Content-Type': 'application/json' });
    expect([lookAlike.status, lookAlike.body]).toEqual([400, { error: 'other handler' }]);
    expect(app.globalParser).toHaveBeenCalledTimes(2);
    expectOk(await app.send('put', SETTINGS, settingsBody()));
    expect(app.globalParser).toHaveBeenCalledTimes(2);
    expect(app.lines()).toEqual([]);
  });
});

describe('settings', () => {
  it('reads first use without saving it, replaces the whole record and reads it back', async () => {
    const app = await setup();
    expect(expectOk(await app.send('get', SETTINGS))).toEqual({
      revision: 0, agentId: null,
      enabled: { claude: false, codex: true, cursor: true, agy: true, opencode: true, muse: true, kiro: true, aider: true },
    });
    expect(app.rows()).toEqual([]);

    const enabled = { ...allOff(), claude: true, kiro: true };
    const saved = { revision: 1, agentId: app.preset.id, enabled };
    expect(expectOk(await app.send('put', SETTINGS, { revision: 0, agentId: app.preset.id, enabled }))).toEqual(saved);
    expect(expectOk(await app.send('get', SETTINGS))).toEqual(saved);
    expect(expectOk(await app.send('put', SETTINGS, { ...saved, agentId: null }))).toEqual({ revision: 2, agentId: null, enabled });
    expect(expectOk(await app.send('put', SETTINGS, { revision: 2, agentId: null, enabled: allOff() }))).toEqual({ revision: 3, agentId: null, enabled: allOff() });
  });

  const wrong = [
    ['revision', [undefined, null, '0', -1, 1.5, true, Number.MAX_SAFE_INTEGER + 1]],
    ['agentId', [undefined, '', 'nobody', 7, [], '11111111-1111-1111-8111-111111111111', "' OR 1=1 --", '<script>alert(1)</script>']],
    ['enabled', [undefined, null, [], true, 'all']],
  ].flatMap(([field, values]) => values.map(value => [field, value]));
  it.each(wrong)('refuses %s %j and saves nothing', async (field, value) => {
    const app = await setup();
    expectProblem(app, await app.send('put', SETTINGS, settingsBody({ [field]: value })), 400, { fields: [field], route: SETTINGS });
    expect(app.rows()).toEqual([]);
  });

  it.each(SUGGESTION_PROVIDERS)('refuses every value of enabled.%s that is not a boolean', async provider => {
    const app = await setup();
    for (const value of [undefined, null, 0, 'true', [], {}]) {
      const enabled = { ...firstUseSettings().enabled, [provider]: value };
      expectProblem(app, await app.send('put', SETTINGS, settingsBody({ enabled })), 400, { fields: [`enabled.${provider}`] });
    }
    expect(app.rows()).toEqual([]);
  });

  it('reports every bad field, unknown ones and the query in one answer', async () => {
    const app = await setup();
    const body = { revision: -1, agentId: 'x', enabled: { ...allOff(), codex: 1, gemini: true }, extra: 1 };
    const { line } = expectProblem(app, await app.send('put', `${SETTINGS}?dry=1`, body), 400, {
      fields: ['query', 'revision', 'agentId', 'enabled.codex', 'enabled.gemini', 'extra'],
    });
    expect([...line.fields].sort()).toEqual(['agentId', 'enabled.codex', 'query', 'revision', 'unknown']);
  });

  it('keeps a removed advisor readable and lets the owner switch it off', async () => {
    const app = await setup();
    const saved = expectOk(await app.send('put', SETTINGS, settingsBody({ agentId: app.preset.id })));
    app.agentStore.remove(app.preset.id);
    expect(expectOk(await app.send('get', SETTINGS))).toEqual(saved);
    expect(expectOk(await app.send('put', SETTINGS, { ...saved, enabled: allOff() }))).toEqual({ ...saved, revision: 2, enabled: allOff() });
  });

  it('answers 404 for an unknown advisor and 409 for one that is not set up or a stale revision', async () => {
    const app = await setup();
    expectProblem(app, await app.send('put', SETTINGS, settingsBody({ agentId: UNKNOWN_AGENT })), 404, { route: SETTINGS });
    const { body } = expectProblem(app, await app.send('put', SETTINGS, settingsBody({ agentId: app.custom.id })), 409);
    expect(body.message).not.toContain('example-launcher');
    expect(app.rows()).toEqual([]);

    expectOk(await app.send('put', backgroundUrl(app.custom.id), explicitBody(app.custom)));
    expectOk(await app.send('put', SETTINGS, settingsBody({ agentId: app.custom.id })));
    const before = app.rows();
    expectProblem(app, await app.send('put', SETTINGS, settingsBody({ agentId: app.custom.id })), 409);
    expect(app.rows()).toEqual(before);
  });

  it('lets exactly one of several concurrent saves through', async () => {
    const app = await setup();
    const answers = await Promise.all(SUGGESTION_PROVIDERS.map(provider => app.send('put', SETTINGS, settingsBody({ enabled: { ...allOff(), [provider]: true } }))));
    const won = answers.filter(({ status }) => status === 200);
    expect(won).toHaveLength(1);
    for (const lost of answers.filter(answer => answer !== won[0])) expectProblem(app, lost, 409);
    expect(expectOk(await app.send('get', SETTINGS))).toEqual(won[0].body);
  });
});

describe('background command', () => {
  it('reads automatic detection first, saves an explicit command and returns to automatic', async () => {
    const app = await setup();
    const url = backgroundUrl(app.custom.id);
    expect(expectOk(await app.send('get', url))).toEqual(autoBody(app.custom));
    expect(app.rows()).toEqual([]);
    const saved = { ...explicitBody(app.custom), revision: 1 };
    expect(expectOk(await app.send('put', url, explicitBody(app.custom)))).toEqual(saved);
    expect(expectOk(await app.send('get', url))).toEqual(saved);
    expect(expectOk(await app.send('put', url, autoBody(app.custom, { revision: 1 })))).toEqual(autoBody(app.custom, { revision: 2 }));
    expect(app.agentStore.get(app.custom.id)).toEqual(app.custom);
  });

  it('saves a command without running it', async () => {
    const app = await setup();
    const marker = path.join(directory, 'was-run');
    const executable = path.join(directory, 'advisor');
    writeFileSync(executable, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    expectOk(await app.send('put', backgroundUrl(app.custom.id), explicitBody(app.custom, { executable, args: ['$(touch x)', '; echo'] })));
    expectOk(await app.send('put', SETTINGS, settingsBody({ agentId: app.custom.id })));
    expectOk(await app.send('get', backgroundUrl(app.custom.id)));
    expect(existsSync(marker)).toBe(false);
  });

  const text = (length, character = 'a') => character.repeat(length);
  const wrong = [
    ['agentId', [undefined, null, '', 7, UNKNOWN_AGENT]],
    ['agentRevision', [undefined, null, 0, -1, 1.5, '1']],
    ['revision', [undefined, null, -1, 0.5, '0']],
    ['executable', [undefined, null, '', 'advisor', './advisor', 7, '/bin/a\nb', '/bin/a\u0000b', `/${text(1024)}`]],
    ['args', [undefined, null, 'text', {}, Array(33).fill('a')]],
  ].flatMap(([field, values]) => values.map(value => [field, value]));
  it.each(wrong)('refuses %s %j and saves nothing', async (field, value) => {
    const app = await setup({ storeOptions: { checkExecutable: () => null } });
    const response = await app.send('put', backgroundUrl(app.custom.id), explicitBody(app.custom, { [field]: value }));
    expectProblem(app, response, 400, { fields: [field], route: BACKGROUND_ROUTE });
    expect(app.rows()).toEqual([]);
  });

  it.each([undefined, null, '', 'automatic', 1])('refuses mode %j', async mode => {
    const app = await setup();
    const { body } = expectProblem(app, await app.send('put', backgroundUrl(app.custom.id), autoBody(app.custom, { mode })), 400);
    expect(body.errors.map(({ field }) => field)).toContain('mode');
    expect(app.rows()).toEqual([]);
  });

  it('refuses a command in automatic mode, an unknown field and each bad argument by its place', async () => {
    const app = await setup();
    const url = backgroundUrl(app.custom.id);
    expectProblem(app, await app.send('put', url, explicitBody(app.custom, { mode: 'auto' })), 400, { fields: ['executable', 'args'] });
    expectProblem(app, await app.send('put', url, { ...autoBody(app.custom), shell: true }), 400, { fields: ['shell'] });
    const args = ['', 'fine', null, 7, 'a\u0007', text(513), ['x']];
    const { line } = expectProblem(app, await app.send('put', url, explicitBody(app.custom, { args })), 400, {
      fields: ['args.0', 'args.2', 'args.3', 'args.4', 'args.5', 'args.6'],
    });
    expect(line.fields).toEqual(['args.0', 'args.2', 'args.3', 'args.4', 'args.5', 'args.6']);
  });

  it('accepts the largest path and arguments, also with every character escaped', async () => {
    const app = await setup({ storeOptions: { checkExecutable: () => null } });
    const url = backgroundUrl(app.custom.id);
    const full = explicitBody(app.custom, { executable: `/${text(1023)}`, args: ['a', ...Array(31).fill(text(512))] });
    expect(expectOk(await app.send('put', url, full))).toEqual({ ...full, revision: 1 });
    expect(expectOk(await app.send('put', url, { ...full, revision: 1, args: [] })).args).toEqual([]);

    const wide = explicitBody(app.custom, { revision: 2, executable: `/${text(1023, '😀')}`, args: Array(32).fill(text(512, '😀')) });
    const escaped = JSON.stringify(wide).replace(/[\ud800-\udfff]/g, unit => `\\u${unit.charCodeAt(0).toString(16)}`);
    expect(escaped.length).toBeGreaterThan(200_000);
    expect(expectOk(await app.send('put', url, escaped, { 'Content-Type': 'application/json' }))).toEqual({ ...wide, revision: 3 });
  });

  it('reports an executable that is not there or cannot be executed on its field', async () => {
    const app = await setup();
    const plain = path.join(directory, 'notes.txt');
    writeFileSync(plain, 'text', { mode: 0o644 });
    for (const executable of [path.join(directory, 'absent'), plain, directory]) {
      expectProblem(app, await app.send('put', backgroundUrl(app.custom.id), explicitBody(app.custom, { executable })), 400, { fields: ['executable'] });
    }
    expect(app.rows()).toEqual([]);
  });

  it('answers 404 for an unknown agent and 400 for an id that is none, on GET and PUT', async () => {
    const app = await setup();
    const unknown = { id: UNKNOWN_AGENT, revision: 1 };
    expectProblem(app, await app.send('get', backgroundUrl(UNKNOWN_AGENT)), 404, { route: BACKGROUND_ROUTE });
    expectProblem(app, await app.send('put', backgroundUrl(UNKNOWN_AGENT), autoBody(unknown)), 404);
    for (const id of ['nobody', '%zz', '%27%20OR%201=1', '11111111-1111-1111-8111-111111111111']) {
      expectProblem(app, await app.send('get', backgroundUrl(id)), 400, { fields: ['agentId'], route: BACKGROUND_ROUTE });
      expectProblem(app, await app.send('put', backgroundUrl(id), autoBody(app.custom)), 400, { fields: ['agentId'] });
    }
    app.agentStore.remove(app.custom.id);
    expectProblem(app, await app.send('get', backgroundUrl(app.custom.id)), 404);
    expectProblem(app, await app.send('put', backgroundUrl(app.custom.id), autoBody(app.custom)), 404);
  });

  it('answers 409 when the agent or the record changed since it was read', async () => {
    const app = await setup();
    const url = backgroundUrl(app.custom.id);
    expectProblem(app, await app.send('put', url, autoBody(app.custom, { agentRevision: 2 })), 409);
    expect(app.rows()).toEqual([]);
    const answers = await Promise.all(['a', 'b', 'c', 'd'].map(arg => app.send('put', url, explicitBody(app.custom, { args: [arg] }))));
    const won = answers.filter(({ status }) => status === 200);
    expect(won).toHaveLength(1);
    for (const lost of answers.filter(answer => answer !== won[0])) expectProblem(app, lost, 409);
    expect(expectOk(await app.send('get', url))).toEqual(won[0].body);
  });
});

/** Both pairs: `[name, url(app), a body its PUT accepts, route]`. */
const PAIRS = [
  ['settings', () => SETTINGS, () => settingsBody(), SETTINGS],
  ['background', app => backgroundUrl(app.preset.id), app => autoBody(app.preset), BACKGROUND_ROUTE],
];

describe.each(PAIRS)('transport of %s', (_name, urlOf, bodyOf, route) => {
  it('refuses a body that is missing, malformed, no object, oversized, compressed or not JSON', async () => {
    const app = await setup();
    const url = urlOf(app);
    const good = JSON.stringify(bodyOf(app));
    const json = { 'Content-Type': 'application/json' };
    const bad = [
      [undefined, {}], ['', json], ['{', json], [`${good}x`, json], [Buffer.from([0x22, 0xff, 0x22]), json],
      [good, { 'Content-Type': 'text/plain' }], [good, { 'Content-Type': 'application/json; charset=latin1' }],
      [good, { ...json, 'Content-Encoding': 'gzip' }], [good.padEnd(256 * 1024 + 1), json],
    ];
    for (const [body, headers] of bad) expectProblem(app, await app.send('put', url, body, headers), 400, { fields: ['body'], route });
    for (const body of ['null', '[]', '"text"', '7']) expectProblem(app, await app.send('put', url, body, json), 400, { route });
    expect(app.rows()).toEqual([]);
    expectOk(await app.send('put', url, good.padEnd(256 * 1024), json));
  });

  it('refuses any query parameter and a body on GET', async () => {
    const app = await setup();
    const url = urlOf(app);
    for (const query of ['page=0', 'x', 'enabled[claude]=true']) {
      expectProblem(app, await app.send('get', `${url}?${query}`), 400, { fields: ['query'], route });
      expectProblem(app, await app.send('put', `${url}?${query}`, bodyOf(app)), 400, { fields: ['query'] });
    }
    expectProblem(app, await app.send('get', url, { a: 1 }), 400, { fields: ['body'] });
    expect(app.rows()).toEqual([]);
  });

  it('answers 405 with Allow to other methods and 404 below and beside it', async () => {
    const app = await setup();
    const url = urlOf(app);
    for (const method of ['post', 'delete', 'patch']) {
      const response = await app.send(method, url, {});
      expectProblem(app, response, 405, { route });
      expect(response.headers.allow).toBe('GET, PUT');
    }
    for (const other of [`${url}/more`, BASE, `${BASE}/agents`]) expectProblem(app, await app.send('get', other), 404, { route: `${BASE}/*` });
  });

  it('refuses a foreign origin and a foreign Tailscale user before anything is read or saved', async () => {
    const app = await setup();
    const url = urlOf(app);
    for (const headers of [{ Origin: 'https://evil.test' }, { 'Tailscale-User-Login': 'intruder@example.test' }]) {
      for (const [method, body] of [['get', undefined], ['put', bodyOf(app)]]) {
        const response = await app.send(method, url, body, headers);
        expect(response.status).toBe(403);
        expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
        expect(response.body).toMatchObject({ status: 403, message: 'Private instance access denied', path: url, traceId: expect.stringMatching(UUID) });
      }
    }
    expect(app.rows()).toEqual([]);
    expectOk(await app.send('put', url, bodyOf(app), { Origin: 'http://localhost:43000' }));
  });

  it('answers 503 with Retry-After while another process holds the database', async () => {
    const app = await setup();
    const holder = new Database(app.file);
    try {
      holder.exec('BEGIN EXCLUSIVE');
      const response = await app.send('put', urlOf(app), bodyOf(app));
      const { line } = expectProblem(app, response, 503, { route });
      expect(response.headers['retry-after']).toBe('1');
      expect(line.fault).toBe('storage_busy');
    } finally {
      holder.close();
    }
    expectOk(await app.send('put', urlOf(app), bodyOf(app)));
  });

  it('answers 500 for a damaged record without its content, and does not overwrite it', async () => {
    const app = await setup();
    const url = urlOf(app);
    const key = route === SETTINGS ? settingsKey : backgroundKey(app.preset.id);
    for (const value of ['{"revision":"private-value"', JSON.stringify({ ...bodyOf(app), revision: 'private-value' })]) {
      app.write(key, value);
      for (const [method, body] of [['get', undefined], ['put', bodyOf(app)]]) {
        const response = await app.send(method, url, body);
        const { line } = expectProblem(app, response, 500, { route });
        expect(line.fault).toBe('damaged_record');
        expect(response.text).not.toContain('private-value');
      }
      expect(app.rows()).toEqual([{ key, value }]);
    }
    expect(JSON.stringify(app.lines())).not.toContain('private-value');
  });

  it('hides an unexpected fault from the caller and its message from the log', async () => {
    const broken = () => { throw new Error('private-value'); };
    const app = await setup({ wrapStore: () => ({ settings: broken, saveSettings: broken, background: broken, saveBackground: broken }) });
    for (const [method, body] of [['get', undefined], ['put', bodyOf(app)]]) {
      const response = await app.send(method, urlOf(app), body);
      expect(expectProblem(app, response, 500, { route }).line.fault).toBe('unexpected');
      expect(response.text).not.toContain('private-value');
    }
    expect(JSON.stringify(app.lines())).not.toContain('private-value');
  });
});

it('keeps sent secrets, arguments, paths and made-up names out of refusals and the log', async () => {
  const app = await setup();
  const url = backgroundUrl(app.custom.id);
  const secret = `sk-${'invented0'.repeat(3)}`;
  const answers = [
    await app.send('put', url, explicitBody(app.custom, { args: [secret, `--api-key=${secret}`] })),
    await app.send('put', url, explicitBody(app.custom, { executable: `/absent/${secret}` })),
    await app.send('put', url, { ...explicitBody(app.custom), [secret]: 1, madeUpName: secret }),
    await app.send('put', url, `{"args":["${secret}"`, { 'Content-Type': 'application/json' }),
    await app.send('put', `${url}?token=${secret}`, autoBody(app.custom)),
    await app.send('put', SETTINGS, settingsBody({ agentId: secret })),
  ];
  for (const answer of answers) {
    expectProblem(app, answer, 400);
    expect(answer.text).not.toContain(secret);
  }
  expectOk(await app.send('put', url, explicitBody(app.custom, { args: ['--quiet-argument'] })));
  const log = JSON.stringify([app.lines(), console.warn.mock.calls]);
  for (const text of [secret, '/absent', 'madeUpName', '--quiet-argument', process.execPath, app.custom.id]) expect(log).not.toContain(text);
  expect(app.rows()).toHaveLength(1);
});
