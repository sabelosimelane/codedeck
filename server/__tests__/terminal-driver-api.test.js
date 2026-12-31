import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createPrivateAccess } from '../mobile-access.js';
import { createDriverHttp, createTerminalDriversRouter, isDriverPath } from '../routes/terminal-drivers.js';
import { driverTarget, TerminalUnavailableError } from '../terminal-driver/targets.js';
import { driverApp, HOST, uuid } from './helpers/driver-app.js';
import { loopbackTestServer } from './helpers/loopback-test-server.js';

const children = vi.hoisted(() => ({ calls: [] }));
vi.mock('node:child_process', async load => {
  const real = await load();
  const spied = Object.fromEntries(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'].map(name => [name, Object.assign((...args) => {
    children.calls.push(name);
    return real[name](...args);
  }, real[name])]));
  return { ...real, ...spied, default: { ...real, ...spied } };
});

const LIST = '/api/terminal-drivers';
const SETTINGS = '/api/terminal-driver-settings';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DRIVER_FIELDS = ['id', 'sessionId', 'objective', 'agentId', 'agentName', 'agentRevision', 'effort', 'promptCap', 'promptsSent', 'state', 'activity', 'stopReason', 'message', 'currentTerminal', 'createdAt', 'stoppedAt'];

let app;
beforeEach(async () => {
  children.calls.length = 0;
  app = await driverApp();
});
afterEach(() => {
  // Phase 2 reads and records. Whatever a test did, nothing was typed, asked or launched.
  expect(app.port.typeLiteral).not.toHaveBeenCalled();
  expect(app.port.pressEnter).not.toHaveBeenCalled();
  expect(children.calls).toEqual([]);
  app.db.close();
});

const rows = () => app.db.prepare('SELECT * FROM terminal_drivers ORDER BY created_at, id').all();
const refusals = () => app.logger.warn.mock.calls.filter(([event]) => event === 'driver.request_refused').map(([, data]) => data);
const failures = () => app.logger.error.mock.calls.filter(([event]) => event === 'driver.request_failed').map(([, data]) => data);
const TITLES = { 400: 'Validation Error', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 413: 'Payload Too Large', 415: 'Unsupported Media Type', 500: 'Internal Server Error', 503: 'Service Unavailable' };

/** One problem document, its headers and its one log line. */
function expectProblem(response, status, fields = null) {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(response.headers['cache-control']).toBe('no-store');
  const { body } = response;
  const keys = ['type', 'title', 'status', 'detail', 'error', 'message', 'timestamp', 'path', 'traceId', ...(status === 400 ? ['errors'] : [])];
  expect(Object.keys(body).sort()).toEqual(keys.sort());
  expect(body).toMatchObject({ type: 'about:blank', title: TITLES[status], error: TITLES[status], status });
  expect(body.detail).toBe(body.message);
  expect(body.message.trim()).not.toBe('');
  expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
  expect(body.path).toBe(response.request.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0]);
  expect(body.traceId).toMatch(UUID);
  expect(response.headers['x-trace-id']).toBe(body.traceId);
  if (status === 400) {
    expect(body.errors.length).toBeGreaterThan(0);
    for (const error of body.errors) expect(Object.keys(error).sort()).toEqual(['field', 'message']);
    expect(new Set(body.errors.map(error => error.field)).size).toBe(body.errors.length);
  }
  if (fields !== null) expect(body.errors.map(error => error.field)).toEqual(fields);
  const log = status >= 500 ? failures() : refusals();
  const lines = log.filter(line => line.traceId === body.traceId);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ status, method: response.request.method });
  expect((status >= 500 ? refusals() : failures()).filter(line => line.traceId === body.traceId)).toEqual([]);
  return body;
}
function expectOk(response, status = 200) {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['x-trace-id']).toMatch(UUID);
  expect(response.headers['content-type']).toMatch(/^application\/json/);
  return response.body;
}
const start = (sessionId = 'demo-1', over = {}) => {
  if (!app.reals.has(sessionId)) app.terminal(sessionId);
  return app.send('post', LIST, app.startBody(sessionId, over));
};
const page = (currentPage, size, totalElements) => ({ currentPage, size, totalElements, totalPages: Math.ceil(totalElements / size), hasNextPage: (currentPage + 1) * size < totalElements });

/** Each route with a valid request for a driver that exists. */
const ROUTES = [
  ['GET drivers', 'get', () => LIST, null, LIST],
  ['POST drivers', 'post', () => LIST, () => app.startBody('demo-9'), LIST],
  ['GET driver', 'get', id => `${LIST}/${id}`, null, `${LIST}/:id`],
  ['PUT driver', 'put', id => `${LIST}/${id}`, () => ({ state: 'stopped' }), `${LIST}/:id`],
  ['POST driver reply', 'post', id => `${LIST}/${id}/replies`, () => ({ seq: 1, answer: 'Wait' }), `${LIST}/:id/replies`],
  ['GET driver chat', 'get', id => `${LIST}/${id}/chat`, null, `${LIST}/:id/chat`],
  ['POST driver chat', 'post', id => `${LIST}/${id}/chat`, () => ({ question: 'Right direction?' }), `${LIST}/:id/chat`],
  ['GET turns', 'get', id => `${LIST}/${id}/turns`, null, `${LIST}/:id/turns`],
  ['GET settings', 'get', () => SETTINGS, null, SETTINGS],
  ['PUT settings', 'put', () => SETTINGS, () => ({ agentId: '', effort: null, promptCap: 15 }), SETTINGS],
];

describe('2.5 access, tracing and errors', () => {
  it('would notice a child process, however it is started', async () => {
    for (const name of ['node:child_process', 'child_process']) {
      const { execFileSync } = await import(name);
      execFileSync('true');
    }
    expect(children.calls).toEqual(['execFileSync', 'execFileSync']);
    children.calls.length = 0;
  });

  it('names the missing trace when a denial has none', () => {
    const { denialFor } = createDriverHttp({ logger: app.logger });
    expect(() => denialFor({ path: LIST })({}, { path: LIST, originalUrl: LIST, method: 'GET' }, { status: 403, message: 'no' })).toThrow(/not traced/);
  });

  it('matches both families and their descendants, and no similar name', () => {
    for (const value of [LIST, `${LIST}/`, `${LIST}/x/turns`, SETTINGS, `${SETTINGS}/x`, LIST.toUpperCase()]) expect(isDriverPath(value), value).toBe(true);
    for (const value of ['/api/terminal-driver', '/api/terminal-drivers-export', '/api/terminal-driver-settings2', '/x/api/terminal-drivers', '/api/terminals']) expect(isDriverPath(value), value).toBe(false);
    expect(() => isDriverPath(undefined)).toThrow(/path/);
  });

  it('leaves its own paths to its own parser and every other path to the global one', async () => {
    await start();
    expect(app.globalParser).not.toHaveBeenCalled();
    const other = await app.send('post', '/api/terminal-drivers-export', { a: 1 });
    expect(other.body).toEqual({ body: { a: 1 } });
    expect(other.headers['x-trace-id']).toBeUndefined();
    expect(app.globalParser).toHaveBeenCalledTimes(1);
    expect((await app.send('post', '/api/terminal-drivers-export', '{', { 'Content-Type': 'application/json' })).body).toEqual({ error: 'other handler' });
  });

  it.each(ROUTES)('%s is refused to a foreign origin before its body or fields are looked at', async (_name, method, url, body, route) => {
    const { id } = app.seed('demo-1');
    app.terminal('demo-9');
    const refused = await app.send(method, `${url(id)}?nonsense=1`, body === null ? undefined : '{', { Origin: 'https://evil.test', 'Content-Type': 'application/json' });
    const problem = expectProblem(refused, 403);
    expect(problem.message).toBe('Private instance access denied');
    expect(refusals()).toEqual([{ traceId: problem.traceId, method: method.toUpperCase(), route, status: 403, fields: [], time: expect.any(String) }]);
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();
    expect(app.port.inspect).not.toHaveBeenCalled();
    expect(app.port.identify).not.toHaveBeenCalled();
    expect(app.store.get(id).state).toBe('driving');
    expect(rows()).toHaveLength(1);
  });

  it.each([
    ['a foreign host', { Host: 'evil.test' }], ['an identity header on a local request', { 'Tailscale-User-Login': 'owner@example.test' }],
    ['another account over Serve', { Host: 'deck.tail.test', Origin: 'https://deck.tail.test', 'Tailscale-User-Login': 'attacker@example.test' }],
  ])('refuses %s', async (_name, headers) => {
    expectProblem(await app.send('get', LIST, undefined, headers), 403);
  });

  it('lets the owner in locally with or without an origin, and over Serve', async () => {
    expectOk(await app.send('get', LIST));
    const local = await app.send('get', LIST, undefined, { Origin: 'http://localhost:43000' });
    expectOk(local);
    expect(local.headers['access-control-allow-origin']).toBe('http://localhost:43000');
    expectOk(await app.send('get', LIST, undefined, { Host: 'deck.tail.test', Origin: 'https://deck.tail.test', 'Tailscale-User-Login': 'owner@example.test' }));
  });

  it('answers a preflight with a trace and without caching', async () => {
    const response = await app.send('options', LIST, undefined, { Origin: 'http://localhost:43000' });
    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-headers']).toContain('X-Driver-Question-Seq');
    expect(response.headers['x-trace-id']).toMatch(UUID);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('does not log a refusal a second time under the companion name', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expectProblem(await app.send('get', LIST, undefined, { Origin: 'https://evil.test' }), 403);
      expect(warn).not.toHaveBeenCalled();
      const other = await app.send('get', '/api/other', undefined, { Origin: 'https://evil.test' });
      expect(other.status).toBe(403);
      expect(other.body).toMatchObject({ title: 'Companion Error', message: 'Private instance access denied' });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it('requires a denial adapter that is a function', () => {
    expect(() => createPrivateAccess({ denialFor: 'x' })).toThrow(/denialFor/);
  });

  const objective = 'a'.repeat(1900);
  /** A Start body padded with JSON whitespace to exactly this many bytes. */
  const padded = bytes => {
    const text = JSON.stringify(app.startBody('demo-1', { objective }));
    return text.slice(0, -1) + ' '.repeat(bytes - Buffer.byteLength(text)) + '}';
  };
  it.each([[16383, 201], [16384, 201], [16385, 413]])('reads a body of %i bytes: %i', async (bytes, status) => {
    app.terminal('demo-1');
    const body = padded(bytes);
    expect(Buffer.byteLength(body)).toBe(bytes);
    const response = await app.send('post', LIST, body, { 'Content-Type': 'application/json' });
    if (status === 201) expectOk(response, 201);
    else expectProblem(response, 413);
    expect(rows()).toHaveLength(status === 201 ? 1 : 0);
  });

  it.each([['POST drivers', 'post', () => LIST], ['POST reply', 'post', id => `${LIST}/${id}/replies`], ['POST chat', 'post', id => `${LIST}/${id}/chat`], ['PUT driver', 'put', id => `${LIST}/${id}`], ['PUT settings', 'put', () => SETTINGS]])('%s takes UTF-8 JSON and nothing else', async (_name, method, url) => {
    const { id } = app.seed('demo-1');
    const send = (body, headers) => app.send(method, url(id), body, headers);
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/json; charset=utf-16', 'application/jsonp', 'application/problem+json']) {
      expectProblem(await send('{"state":"stopped"}', { 'Content-Type': type }), 415);
    }
    expectProblem(await send('{}', { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }), 415);
    for (const body of ['{', '', 'null', '[]', '5', '"text"', '{"a":1,}']) expectProblem(await send(body, { 'Content-Type': 'application/json' }), 400, ['body']);
    expectProblem(await send(undefined), 400, ['body']);
    expectProblem(await send(`{}${' '.repeat(16383)}`, { 'Content-Type': 'application/json' }), 413);
    expectProblem(await send(`{}${' '.repeat(16382)}`, { 'Content-Type': 'application/json' }), 400);
    expectProblem(await app.send(method, url(id)).set('Content-Type', 'application/json; charset="UTF-8"').send('{'), 400, ['body']);
    expect(app.store.get(id).state).toBe('driving');
    expect(app.settingsStore.get().promptCap).toBe(15);
  });

  it('refuses bytes that are not UTF-8', async () => {
    const { port } = app.server.address();
    const status = await new Promise((resolve, reject) => {
      const outgoing = http.request({ host: '127.0.0.1', port, path: SETTINGS, method: 'PUT', headers: { Host: HOST, 'Content-Type': 'application/json' } }, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; }).on('end', () => resolve([response.statusCode, JSON.parse(text).errors[0].field]));
      });
      outgoing.on('error', reject);
      outgoing.end(Buffer.concat([Buffer.from('{"agentId":"'), Buffer.from([0xff, 0xfe]), Buffer.from('","effort":null,"promptCap":15}')]));
    });
    expect(status).toEqual([400, 'body']);
  });

  it('answers a request that names the whole URL', async () => {
    const { port } = app.server.address();
    const ask = headers => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: `http://${HOST}${LIST}?page=x`, headers: { Host: HOST, ...headers } }, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; }).on('end', () => resolve([response.statusCode, JSON.parse(text).path]));
      }).on('error', reject);
    });
    expect(await ask({})).toEqual([400, LIST]);
    expect(await ask({ Origin: 'https://evil.test' })).toEqual([403, LIST]);
    expect(refusals().map(line => line.route)).toEqual([LIST, LIST]);
  });

  it('keeps what the caller sent out of the log', async () => {
    app.terminal('demo-1');
    const secret = 'zebra-crossing';
    expectProblem(await app.send('post', `${LIST}?${secret}=1`, { ...app.startBody('demo-1'), objective: `password=${secret}`, [`${secret}<b>`]: secret }), 400);
    expectProblem(await app.send('get', `${LIST}/${secret}`), 400, ['id']);
    expectProblem(await app.send('get', `${LIST}/${secret}/${secret}`), 404);
    expectProblem(await app.send('post', LIST, `{"${secret}`, { 'Content-Type': 'application/json' }), 400, ['body']);
    const [first, second, third] = refusals();
    expect(first).toMatchObject({ route: LIST, fields: ['unknown', 'objective'] });
    expect(second).toMatchObject({ route: `${LIST}/:id`, fields: ['id'] });
    expect(third).toMatchObject({ route: `${LIST}/*`, fields: [] });
    expect(JSON.stringify([app.logger.warn.mock.calls, app.logger.info.mock.calls, app.logger.error.mock.calls])).not.toContain(secret);
  });

  it('answers an unknown endpoint and an unsupported method of the family itself', async () => {
    const { id } = app.seed('demo-1');
    for (const [method, url] of [['delete', LIST], ['delete', `${LIST}/${id}`], ['post', `${LIST}/${id}`], ['get', `${LIST}/${id}/turns/1`], ['post', SETTINGS], ['get', `${SETTINGS}/x`]]) {
      expect(expectProblem(await app.send(method, url), 404).message).toBe('Driver endpoint not found');
    }
    expectProblem(await app.send('get', `${LIST}/%zz`), 400, ['id']);
  });

  it('refuses to serve a request that was not traced before access control', async () => {
    const http = createDriverHttp({ logger: app.logger });
    const bare = express();
    bare.use(createTerminalDriversRouter({ store: app.store, settingsStore: app.settingsStore, rules: { parse() {}, snapshot() {} }, targets: { inspect() {}, identify() {} }, http, logger: app.logger, engine: app.engine, chat: app.chat, chats: app.chats }));
    const seen = [];
    bare.use((error, _req, res, _next) => { seen.push(error.message); res.status(500).end(); });
    const response = await request(await loopbackTestServer(bare)).get(SETTINGS);
    expect(response.status).toBe(500);
    expect(seen).toEqual([expect.stringMatching(/not traced/)]);
  });

  it('requires its collaborators', () => {
    const http = createDriverHttp({ logger: app.logger });
    const deps = { store: app.store, settingsStore: app.settingsStore, rules: { parse() {}, snapshot() {} }, targets: { inspect() {}, identify() {} }, http, logger: app.logger, engine: app.engine, chat: app.chat, chats: app.chats };
    expect(() => createTerminalDriversRouter(deps)).not.toThrow();
    expect(() => createTerminalDriversRouter({ ...deps, engine: { ...app.engine, reply: null } })).toThrow('engine.reply');
    for (const name of Object.keys(deps)) expect(() => createTerminalDriversRouter({ ...deps, [name]: undefined }), name).toThrow(new RegExp(name));
    expect(() => createDriverHttp({})).toThrow(/logger/);
  });
});

describe('2.6 start, read, switch off and settings', () => {
  it('starts a driver with what was shown, and reads it back', async () => {
    app.terminal('demo-1');
    const created = expectOk(await start('demo-1', { objective: ' Find the cause\r\nand fix it ' }), 201);
    expect(Object.keys(created)).toEqual(DRIVER_FIELDS);
    expect(created).toEqual({
      id: expect.stringMatching(UUID), sessionId: 'demo-1', objective: 'Find the cause\nand fix it', agentId: app.agent.id, agentName: 'Reviewer', agentRevision: 1,
      effort: 'high', promptCap: 15, promptsSent: 0, state: 'driving', activity: 'waiting_for_agent', stopReason: null, message: null, currentTerminal: true,
      createdAt: '2026-12-24T10:00:00.000Z', stoppedAt: null,
    });
    expect(expectOk(await app.send('get', `${LIST}/${created.id}`))).toEqual(created);
    expect(rows()[0]).toMatchObject({ incarnation_id: app.reals.get('demo-1').incarnationId, pane_id: '%1', agent_cli: 'codex' });
  });

  it('logs a start and a stop once each, after the commit, with the request that caused them', async () => {
    const started = await start();
    const { id } = started.body;
    const stopped = await app.send('put', `${LIST}/${id}`, { state: 'stopped' });
    await app.send('put', `${LIST}/${id}`, { state: 'stopped' });
    expect(app.logger.info.mock.calls).toEqual([
      ['driver.started', { driverId: id, sessionId: 'demo-1', time: started.body.createdAt, traceId: started.headers['x-trace-id'] }],
      ['driver.stopped', { driverId: id, sessionId: 'demo-1', stopReason: 'owner', time: stopped.body.stoppedAt, traceId: stopped.headers['x-trace-id'] }],
    ]);
  });

  it('starts over an agent that is working or asking, without reading its state', async () => {
    app.terminal('demo-1');
    expectOk(await start(), 201);
    expect(app.port.inspect).toHaveBeenCalledTimes(1);
  });

  it('exposes the current question sequence only to clients requesting it', async () => {
    const headers = { 'X-Driver-Question-Seq': '1' };
    app.terminal('demo-1');
    const created = expectOk(await app.send('post', LIST, app.startBody('demo-1'), headers), 201);
    expect(created.questionSeq).toBeNull();
    const url = `${LIST}/${created.id}`;
    for (const lastSeq of [0, 1]) {
      askOwner(created.id, lastSeq);
      expect(expectOk(await app.send('get', url))).not.toHaveProperty('questionSeq');
      expect(expectOk(await app.send('get', url, undefined, headers)).questionSeq).toBe(lastSeq + 1);
      expect(expectOk(await app.send('get', LIST, undefined, headers)).data[0].questionSeq).toBe(lastSeq + 1);
      app.store.resume(created.id, lastSeq + 1);
    }
    expect(expectOk(await app.send('put', url, { state: 'stopped' }, headers)).questionSeq).toBeNull();
  });

  it('rejects a malformed question sequence preference', async () => {
    expectProblem(await app.send('get', LIST, undefined, { 'X-Driver-Question-Seq': '2' }), 400, ['X-Driver-Question-Seq']);
    expect(refusals().at(-1).fields).toEqual(['X-Driver-Question-Seq']);
  });

  it.each([
    ['deleted', () => app.agentStore.remove(app.agent.id), 'agentId'],
    ['ineligible', () => app.agentStore.update(app.agent.id, { name: 'Reviewer', launchCommand: 'bash', resetCommand: '/clear', revision: 1 }), 'agentId'],
    ['changed provider', () => app.agentStore.update(app.agent.id, { name: 'Reviewer', launchCommand: 'command codex', resetCommand: '/clear', revision: 2 }), 'effort'],
  ])('identifies a %s saved choice for the dialog to refresh', async (_reason, change, field) => {
    app.terminal('demo-1');
    if (field === 'effort') app.agentStore.update(app.agent.id, { name: 'Reviewer', launchCommand: 'command claude', resetCommand: '/clear', revision: 1 });
    const body = app.startBody('demo-1', { agentRevision: app.agentStore.get(app.agent.id).revision, effort: field === 'effort' ? 'max' : 'high' });
    change();
    expectProblem(await app.send('post', LIST, body), 400, [field]);
    expect(rows()).toEqual([]);
  });

  it('shows what an active driver is doing', async () => {
    const { id } = app.seed('demo-1');
    const activity = async () => (await app.send('get', `${LIST}/${id}`)).body.activity;
    expect(await activity()).toBe('waiting_for_agent');
    app.deciding.add(id);
    expect(await activity()).toBe('deciding');
    app.store.reserve(id, { lastSeq: 0, prompt: 'Next', reason: 'why' });
    app.deciding.delete(id);
    expect(await activity()).toBe('sending');
    app.store.ask(id, { lastSeq: 1, message: 'Is it safe to go on?', reason: 'why', input: 'unconfirmed' });
    const asked = expectOk(await app.send('get', `${LIST}/${id}`));
    expect(asked).toMatchObject({ state: 'driving', activity: 'blocked', stopReason: null, message: 'Is it safe to go on?', stoppedAt: null });
    expect(Object.keys(asked)).toEqual(DRIVER_FIELDS);
    expect(expectOk(await app.send('get', `${LIST}/${id}/turns?action=ask_owner`)).data[0]).toMatchObject({ prompt: null, message: 'Is it safe to go on?' });
    app.store.resume(id, 2);
    expect(expectOk(await app.send('get', `${LIST}/${id}`))).toMatchObject({ activity: 'waiting_for_agent', message: null });
    app.stop(id);
    app.deciding.add(id);
    expect(await activity()).toBeNull();
  });

  it.each([
    ['already driven', 'This terminal is already driven', () => app.seed('demo-1')],
    ['remote', 'Remote terminals cannot be driven', () => app.reals.set('demo-1', { ...app.reals.get('demo-1'), host: 'devbox', incarnationId: null, paneId: null, foregroundCommand: null, agentCli: null })],
    ['owned by a workflow', 'A workflow owns this terminal', () => app.runs.push({ status: 'running', worktreeState: 'external', steps: [{ sessionId: null, priorSessionIds: ['demo-1'] }] })],
    ['closing', 'This terminal is closing', () => app.closing.add('demo-1')],
    ['without an agent', 'No verified agent prompt is available', () => app.reals.set('demo-1', { ...app.reals.get('demo-1'), foregroundCommand: 'zsh', agentCli: null })],
    ['replaced under the same ID', 'The terminal changed. Reopen Driver', () => app.reals.set('demo-1', { ...app.reals.get('demo-1'), incarnationId: uuid(999) })],
    ['shown with an older agent', 'The saved agent changed. Choose it again', () => app.agentStore.update(app.agent.id, { name: 'Reviewer', launchCommand: 'command codex', resetCommand: '/clear', revision: 1 })],
    ['shown with another limit', 'The prompt limit changed. Review it again', () => app.settingsStore.save({ agentId: '', effort: null, promptCap: 20 })],
  ])('refuses a terminal %s and stores nothing', async (_name, message, arrange) => {
    app.terminal('demo-1');
    const body = app.startBody('demo-1');
    arrange();
    const before = rows();
    expect(expectProblem(await app.send('post', LIST, body), 409).message).toBe(message);
    expect(rows()).toEqual(before);
  });

  it('says which conflict comes first', async () => {
    app.terminal('demo-1');
    app.seed('demo-1');
    const body = app.startBody('demo-1', { target: 'a'.repeat(64), agentRevision: 7, promptCap: 3 });
    app.closing.add('demo-1');
    expect((await app.send('post', LIST, body)).body.message).toBe('This terminal is already driven');
    app.db.prepare('DELETE FROM terminal_drivers').run();
    expect((await app.send('post', LIST, body)).body.message).toBe('This terminal is closing');
  });

  it('checks the fields before the terminal, and the terminal before the conflicts', async () => {
    app.terminal('demo-1');
    expectProblem(await start('demo-1', { effort: 'max', target: 'a'.repeat(64), promptCap: 3 }), 400, ['effort']);
    expect(app.port.inspect).not.toHaveBeenCalled();
    const body = app.startBody('demo-1', { target: 'a'.repeat(64) });
    app.reals.delete('demo-1');
    expect(expectProblem(await app.send('post', LIST, body), 404).message).toBe('Terminal not found');
  });

  /** Holds every terminal lookup until `count` requests are waiting in it, then lets them all go on. */
  function gate(count) {
    const real = app.port.inspect.getMockImplementation();
    const waiting = [];
    app.port.inspect.mockImplementation(async id => {
      await new Promise(resolve => {
        waiting.push(resolve);
        if (waiting.length === count) waiting.forEach(go => go());
      });
      return real(id);
    });
  }

  it('two Starts for one terminal at the same moment give one driver and one conflict', async () => {
    app.terminal('demo-1');
    gate(2);
    const responses = await Promise.all([start(), start()]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    expect(expectProblem(responses.find(response => response.status === 409), 409).message).toBe('This terminal is already driven');
    expect(rows().filter(row => row.state === 'driving')).toHaveLength(1);
  });

  it('two Starts for different terminals both succeed', async () => {
    app.terminal('demo-1');
    app.terminal('demo-2');
    gate(2);
    expect((await Promise.all([start('demo-1'), start('demo-2')])).map(response => response.status)).toEqual([201, 201]);
  });

  it.each([
    ['the terminal starts closing', 'This terminal is closing', () => app.closing.add('demo-1')],
    ['a workflow takes the terminal', 'A workflow owns this terminal', () => app.runs.push({ status: 'running', worktreeState: 'external', steps: [{ sessionId: 'demo-1', priorSessionIds: [] }] })],
    ['the agent is deleted', 'The saved agent changed. Choose it again', () => app.agentStore.remove(app.agent.id)],
    ['the limit is saved', 'The prompt limit changed. Review it again', () => app.settingsStore.save({ agentId: '', effort: null, promptCap: 9 })],
  ])('checks again at the commit: %s while the terminal is read', async (_name, message, change) => {
    const real = app.terminal('demo-1');
    app.port.inspect.mockImplementation(async () => { change(); return real; });
    expect(expectProblem(await start(), 409).message).toBe(message);
    expect(rows()).toEqual([]);
  });

  it('switches off once: a repeated Stop answers the first one', async () => {
    const { id } = app.seed('demo-1');
    app.prompts(id, 2);
    app.tick();
    const first = expectOk(await app.send('put', `${LIST}/${id}`, { state: 'stopped' }));
    expect(first).toMatchObject({ id, state: 'stopped', activity: null, stopReason: 'owner', message: null, promptsSent: 2, currentTerminal: true, stoppedAt: '2026-12-24T10:00:01.002Z' });
    expect(Object.keys(first)).toEqual(DRIVER_FIELDS);
    app.tick();
    expect(expectOk(await app.send('put', `${LIST}/${id}`, { state: 'stopped' }))).toEqual(first);
  });

  it('a Stop that comes second keeps the reason that won', async () => {
    const { id } = app.seed('demo-1');
    app.store.stop(id, { reason: 'end_state_reached', message: 'Found it', closing: { lastSeq: 0, reason: 'It is evidenced' } });
    expect(expectOk(await app.send('put', `${LIST}/${id}`, { state: 'stopped' }))).toMatchObject({ stopReason: 'end_state_reached', message: 'Found it' });
  });

  it('two Stops at the same moment agree', async () => {
    const { id } = app.seed('demo-1');
    const [one, two] = await Promise.all([1, 2].map(() => app.send('put', `${LIST}/${id}`, { state: 'stopped' })));
    expect(expectOk(one)).toEqual(expectOk(two));
    expect(app.logger.info.mock.calls.filter(([event]) => event === 'driver.stopped')).toHaveLength(1);
  });

  it('commits a Stop even when the terminal cannot be read for the answer', async () => {
    const { id } = app.seed('demo-1');
    app.port.identify.mockRejectedValueOnce(new TerminalUnavailableError());
    expectProblem(await app.send('put', `${LIST}/${id}`, { state: 'stopped' }), 503);
    expect(expectOk(await app.send('get', `${LIST}/${id}`)).stopReason).toBe('owner');
  });

  it('reports a Stop that left the driver on as a failure', async () => {
    const { id } = app.seed('demo-1');
    vi.spyOn(app.store, 'stop').mockReturnValueOnce({ applied: false, driver: app.store.get(id) });
    expectProblem(await app.send('put', `${LIST}/${id}`, { state: 'stopped' }), 500);
  });

  it('starts again after a stop as a new driver, and leaves the old one', async () => {
    const first = (await start()).body;
    app.stop(first.id);
    app.tick();
    const second = expectOk(await start(), 201);
    expect(second.id).not.toBe(first.id);
    expect(rows().map(row => row.state)).toEqual(['stopped', 'driving']);
  });

  it('says that a replaced, closed or remote terminal is not the current one', async () => {
    const { id } = app.seed('demo-1');
    const current = async () => expectOk(await app.send('get', `${LIST}/${id}`)).currentTerminal;
    const real = app.reals.get('demo-1');
    expect(await current()).toBe(true);
    app.reals.set('demo-1', { ...real, incarnationId: uuid(999) });
    expect(await current()).toBe(false);
    app.reals.set('demo-1', { ...real, host: 'devbox' });
    expect(await current()).toBe(false);
    app.reals.delete('demo-1');
    expect(await current()).toBe(false);
  });

  it('answers 404 for a driver nobody started', async () => {
    for (const [method, url, body] of [['get', `${LIST}/${uuid(7)}`], ['put', `${LIST}/${uuid(7)}`, { state: 'stopped' }], ['get', `${LIST}/${uuid(7)}/turns`]]) {
      expect(expectProblem(await app.send(method, url, body), 404).message).toBe('Driver not found');
    }
  });

  it('reads the defaults, saves others and returns what is stored', async () => {
    expect(expectOk(await app.send('get', SETTINGS))).toEqual({ agentId: '', effort: null, promptCap: 15 });
    const value = { agentId: app.agent.id, effort: 'xhigh', promptCap: 50 };
    expect(expectOk(await app.send('put', SETTINGS, value))).toEqual(value);
    expect(expectOk(await app.send('put', SETTINGS, value))).toEqual(value);
    expect(expectOk(await app.send('get', SETTINGS))).toEqual(value);
  });

  it('shows a stale default as it is and refuses to save it again', async () => {
    const value = { agentId: app.agent.id, effort: 'high', promptCap: 15 };
    await app.send('put', SETTINGS, value);
    app.agentStore.remove(app.agent.id);
    expect(expectOk(await app.send('get', SETTINGS))).toEqual(value);
    expectProblem(await app.send('put', SETTINGS, { ...value, promptCap: 16 }), 400, ['agentId']);
    expect(expectOk(await app.send('get', SETTINGS))).toEqual(value);
  });

  it('leaves a running driver alone when the defaults change', async () => {
    const { id } = (await start()).body;
    await app.send('put', SETTINGS, { agentId: '', effort: null, promptCap: 2 });
    expect((await app.send('get', `${LIST}/${id}`)).body.promptCap).toBe(15);
  });
});

describe('2.7 lists', () => {
  const list = async (query = '') => app.send('get', `${LIST}${query}`);
  const target = id => driverTarget(app.reals.get(id));

  it('gives an empty page with the totals of nothing', async () => {
    expect(expectOk(await list())).toEqual({ data: [], page: page(0, 20, 0) });
    expect(page(0, 20, 0).totalPages).toBe(0);
  });

  it('names the target of a live terminal even when it has no history', async () => {
    app.terminal('demo-1');
    const response = await list('?sessionId=demo-1&currentTerminal=true&size=1');
    expect(expectOk(response).data).toEqual([]);
    expect(response.headers['x-driver-target']).toBe(target('demo-1'));
    expect(expectOk(await app.send('post', LIST, app.startBody('demo-1', { target: response.headers['x-driver-target'] })), 201).sessionId).toBe('demo-1');
    expect((await list('?sessionId=demo-1&currentTerminal=true')).headers['x-driver-target']).toBe(target('demo-1'));
  });

  it('names no target without both filters, or for a terminal that is closed, remote or without its pane', async () => {
    const real = app.terminal('demo-1');
    app.seed('demo-1');
    for (const query of ['', '?sessionId=demo-1', '?currentTerminal=true', '?sessionId=demo-1&currentTerminal=false', '?sessionId=gone-1&currentTerminal=true']) {
      const response = await list(query);
      expectOk(response);
      expect(response.headers['x-driver-target'], query).toBeUndefined();
    }
    for (const over of [{ host: 'devbox' }, { paneId: null }]) {
      app.reals.set('demo-1', { ...real, ...over });
      const response = await list('?sessionId=demo-1&currentTerminal=true');
      expectOk(response);
      expect(response.headers['x-driver-target']).toBeUndefined();
    }
  });

  it('never shows the incarnation or the pane', async () => {
    const real = app.terminal('demo-1');
    const { id } = app.seed('demo-1');
    for (const url of [LIST, `${LIST}/${id}`, `${LIST}?sessionId=demo-1&currentTerminal=true`]) {
      const response = await app.send('get', url);
      expect(JSON.stringify([response.body, response.headers])).not.toContain(real.incarnationId);
      expect(JSON.stringify(response.body)).not.toMatch(/paneId|incarnation|discard/i);
    }
  });

  it('combines its filters before it counts and cuts pages', async () => {
    // Per terminal: an old incarnation, a stopped driver and, for half of them, an active one.
    for (const session of ['demo-1', 'demo-2', 'demo-3', 'demo-4']) {
      app.terminal(session);
      app.stop(app.seed(session, { incarnationId: uuid(900) }).id);
      app.tick();
      app.stop(app.seed(session).id);
      app.tick();
      if (session < 'demo-3') app.seed(session);
      app.tick();
    }
    app.reals.delete('demo-4');
    const count = async query => {
      const body = expectOk(await list(`${query}&size=2`));
      const all = [];
      for (let index = 0; index < body.page.totalPages; index += 1) all.push(...expectOk(await list(`${query}&size=2&page=${index}`)).data);
      expect(all).toHaveLength(body.page.totalElements);
      expect(new Set(all.map(item => item.id)).size).toBe(all.length);
      return all;
    };
    expect(await count('?')).toHaveLength(10);
    expect(await count('?state=driving')).toHaveLength(2);
    expect(await count('?state=stopped')).toHaveLength(8);
    const current = await count('?currentTerminal=true');
    expect(current).toHaveLength(5);
    expect(current.every(item => item.currentTerminal)).toBe(true);
    const replaced = await count('?currentTerminal=false');
    expect(replaced).toHaveLength(5);
    expect(replaced.some(item => item.currentTerminal)).toBe(false);
    expect(await count('?currentTerminal=true&state=stopped')).toHaveLength(3);
    const one = await count('?currentTerminal=true&state=stopped&sessionId=demo-2');
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ sessionId: 'demo-2', state: 'stopped', currentTerminal: true });
    expect(await count('?sessionId=demo-2')).toHaveLength(3);
    expect(await count('?sessionId=DEMO-2')).toHaveLength(0);
  });

  it('orders by time or terminal in either direction, with the ID settling ties the same way', async () => {
    // All start at the same millisecond, so only the ID separates them.
    for (let index = 0; index < 7; index += 1) app.seed(`demo-${index % 3 + 1}${index}`);
    const pages = async sort => {
      const all = [];
      for (let index = 0; index < 4; index += 1) all.push(...expectOk(await list(`?size=2&page=${index}${sort}`)).data);
      return all;
    };
    const ids = rows().map(row => row.id).sort();
    for (const sort of ['', '&sort=createdAt,desc', '&sort=createdAt,asc']) expect((await pages(sort)).map(item => item.id)).toEqual(ids);
    const sessions = rows().map(row => row.session_id).sort();
    expect((await pages('&sort=sessionId,asc')).map(item => item.sessionId)).toEqual(sessions);
    expect((await pages('&sort=sessionId,desc')).map(item => item.sessionId)).toEqual(sessions.reverse());
    app.tick();
    const newest = app.seed('demo-99');
    expect(expectOk(await list('?size=1')).data[0].id).toBe(newest.id);
    expect(expectOk(await list('?size=1&sort=createdAt,asc')).data[0].id).toBe(ids[0]);
  });

  it('gives an empty page with the true totals past the end', async () => {
    app.seed('demo-1');
    expect(expectOk(await list('?page=5&size=10'))).toEqual({ data: [], page: { currentPage: 5, size: 10, totalElements: 1, totalPages: 1, hasNextPage: false } });
    expect(expectOk(await list('?page=100000&size=100')).page.totalElements).toBe(1);
  });

  it('orders turns by number, not by text', async () => {
    const { id } = app.seed('demo-1');
    app.prompts(id, 11);
    const turns = async query => expectOk(await app.send('get', `${LIST}/${id}/turns${query}`));
    const first = await turns('');
    expect(first.data.map(turn => turn.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(first.page).toEqual(page(0, 20, 11));
    expect(first.data[1]).toEqual({ seq: 2, action: 'prompt', prompt: 'Question 2', message: null, reason: 'Evidence is missing', status: 'sent', createdAt: expect.any(String) });
    expect(Object.keys(first.data[0])).toEqual(['seq', 'action', 'prompt', 'message', 'reason', 'status', 'createdAt']);
    expect((await turns('?sort=seq,desc&size=3')).data.map(turn => turn.seq)).toEqual([11, 10, 9]);
    const paged = [];
    for (let index = 0; index < 3; index += 1) paged.push(...(await turns(`?size=5&page=${index}`)).data.map(turn => turn.seq));
    expect(paged).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(await turns('?page=9')).toEqual({ data: [], page: { ...page(9, 20, 11) } });
  });

  it('filters turns by action and status together', async () => {
    const { id } = app.seed('demo-1');
    app.prompts(id, 2);
    app.store.stop(id, { reason: 'needs_owner', message: 'Choose one', closing: { lastSeq: 2, reason: 'Only the owner can' } });
    const seqs = async query => { const body = expectOk(await app.send('get', `${LIST}/${id}/turns${query}`)); expect(body.page.totalElements).toBe(body.data.length); return body.data.map(turn => turn.seq); };
    expect(await seqs('?action=prompt')).toEqual([1, 2]);
    expect(await seqs('?action=ask_owner')).toEqual([3]);
    expect(await seqs('?status=applied')).toEqual([3]);
    expect(await seqs('?action=prompt&status=applied')).toEqual([]);
    expect(await seqs('?action=done')).toEqual([]);
    expect(expectOk(await app.send('get', `${LIST}/${id}/turns?action=ask_owner`)).data[0].prompt).toBeNull();
  });

  it('has an empty history before the first turn', async () => {
    const { id } = app.seed('demo-1');
    expect(expectOk(await app.send('get', `${LIST}/${id}/turns`))).toEqual({ data: [], page: page(0, 20, 0) });
  });

  const paging = [
    ['page=100001', ['page']], ['page=-1', ['page']], ['page=%2B1', ['page']], ['page=1.0', ['page']], ['page=1e2', ['page']], ['page=', ['page']], ['page=%201', ['page']], ['page=0x1', ['page']], ['page=%D9%A1', ['page']],
    ['size=0', ['size']], ['size=101', ['size']], ['size=1e1', ['size']], ['size=', ['size']], ['size=ten', ['size']], ['size=99999999999999999999', ['size']],
    ['page=1&page=1', ['page']], ['page[]=1', ['page[]']], ['page[gte]=1', ['page[gte]']], ['size=1&size=2&page=x', ['size', 'page']],
    ['sort=', ['sort']], ['sort=createdAt&sort=sessionId', ['sort']], ['search=x', ['search']], ['__proto__=1', ['__proto__']], ['constructor=1', ['constructor']], ['page', ['page']],
  ];
  it.each([...paging,
    ['sort=createdAt', ['sort']], ['sort=createdAt,up', ['sort']], ['sort=createdAt,DESC', ['sort']], ['sort=createdAt,desc,id', ['sort']], ['sort=id,asc', ['sort']], ['sort=-createdAt', ['sort']], ['sort=objective,asc', ['sort']],
    ['state=', ['state']], ['state=paused', ['state']], ['state=driving&state=stopped', ['state']], ['currentTerminal=1', ['currentTerminal']], ['currentTerminal=TRUE', ['currentTerminal']], ['currentTerminal=', ['currentTerminal']],
    ['sessionId=', ['sessionId']], ['sessionId=%20demo-1', ['sessionId']], [`sessionId=${'a'.repeat(257)}`, ['sessionId']], ['action=prompt', ['action']],
    ['page=x&size=x&sort=x&state=x&currentTerminal=x&more=x', ['page', 'size', 'sort', 'state', 'currentTerminal', 'more']],
  ])('refuses the drivers query %s', async (query, fields) => {
    expectProblem(await list(`?${query}`), 400, fields);
    expect(app.port.identify).not.toHaveBeenCalled();
  });

  it.each([...paging, ['sort=seq', ['sort']], ['sort=createdAt,asc', ['sort']], ['action=type', ['action']], ['action=', ['action']], ['status=lost', ['status']], ['state=driving', ['state']], ['seq=1', ['seq']]])('refuses the turns query %s', async (query, fields) => {
    const { id } = app.seed('demo-1');
    expectProblem(await app.send('get', `${LIST}/${id}/turns?${query}`), 400, fields);
  });

  it.each(['?size=1', '?size=100', '?page=0', '?page=100000', '?size=99', '?', '?page=1&size=2'])('accepts the bounds %s', async query => {
    expectOk(await list(query));
    const { id } = app.seed('demo-1');
    expectOk(await app.send('get', `${LIST}/${id}/turns${query}`));
  });

  it('looks the terminals of a page up once, and reads 1,000 drivers in four statements', async () => {
    const statements = [];
    const db = new Database(':memory:', { verbose: sql => statements.push(sql) });
    app.db.close();
    app = await driverApp({ db });
    db.transaction(() => {
      for (let index = 0; index < 1000; index += 1) {
        const { id } = app.seed(`demo-${index % 20}`);
        if (index % 100 === 0) app.prompts(id, 2);
        app.stop(id);
        app.tick(1);
      }
    })();
    for (const query of ['?size=100', '?size=100&currentTerminal=true', '?size=100&currentTerminal=false', '?size=100&page=3&sort=sessionId,asc']) {
      statements.length = 0;
      app.port.identify.mockClear();
      const body = expectOk(await list(query));
      expect(body.page.totalElements).toBe(query.includes('false') ? 0 : 1000);
      const reads = statements.filter(sql => /^\s*(SELECT|WITH)/i.test(sql) && sql.includes('terminal_driver'));
      expect(reads.length, query).toBeLessThanOrEqual(4);
      expect(app.port.identify).toHaveBeenCalledTimes(1);
      const [asked] = app.port.identify.mock.calls[0];
      expect(new Set(asked).size).toBe(asked.length);
      expect(asked.length).toBeLessThanOrEqual(20);
    }
  });

  it('includes a driver that starts while the terminals are looked up, with its own terminal looked up too', async () => {
    app.seed('demo-1');
    const real = app.port.identify.getMockImplementation();
    app.port.identify.mockImplementationOnce(async ids => { app.seed('demo-2'); return real(ids); });
    const body = expectOk(await list('?currentTerminal=false'));
    expect(body.page.totalElements).toBe(0);
    app.port.identify.mockImplementationOnce(async ids => { app.seed('demo-3'); return real(ids); });
    const all = expectOk(await list('?currentTerminal=true'));
    expect(all.data.map(item => item.sessionId).sort()).toEqual(['demo-1', 'demo-2', 'demo-3']);
    expect(all.page.totalElements).toBe(3);
  });

  it('looks up a terminal that joins an unfiltered page during the lookup', async () => {
    app.seed('demo-1');
    const real = app.port.identify.getMockImplementation();
    app.port.identify.mockImplementationOnce(async ids => { app.seed('demo-2'); return real(ids); });
    const body = expectOk(await list());
    expect(body.data.map(item => [item.sessionId, item.currentTerminal]).sort()).toEqual([['demo-1', true], ['demo-2', true]]);
    expect(app.port.identify.mock.calls).toEqual([[['demo-1']], [['demo-2']]]);
  });

  it('gives up when the drivers keep changing under the lookup', async () => {
    app.seed('demo-0');
    let next = 1;
    const real = app.port.identify.getMockImplementation();
    app.port.identify.mockImplementation(async ids => { app.seed(`demo-${next++}`); return real(ids); });
    expectProblem(await list('?currentTerminal=true'), 503);
    expect(app.port.identify.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

function askOwner(id, lastSeq = 0) {
  const message = 'Deploy?\n\nWhy it matters\nChanges production\n\nRecommendation\nWait for checks.';
  app.store.ask(id, { lastSeq, message, reason: 'Changes production' });
}

describe('Replies to an owner decision', () => {
  let id;
  const reply = body => app.send('post', `${LIST}/${id}/replies`, body);
  beforeEach(() => {
    ({ id } = app.seed('demo-1'));
    askOwner(id);
  });

  it('accepts a multiline answer once even when two notifications submit it together', async () => {
    const body = { seq: 1, answer: 'Do not deploy.\nRun the tests first.' };
    const responses = await Promise.all([reply(body), reply(body)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(expectOk(responses.find(r => r.status === 200))).toEqual({ driverId: id, seq: 1 });
    expectProblem(responses.find(r => r.status === 409), 409);
    expect(app.engine.reply).toHaveBeenCalledWith(id, 1, body.answer);
    expect(app.store.get(id).question).toBeNull();
    expect(JSON.stringify([app.logger.warn.mock.calls, app.logger.info.mock.calls])).not.toContain('Do not deploy.');
  });

  it('validates the full request before calling the engine', async () => {
    expectProblem(await app.send('post', `${LIST}/x/replies?page=1`, { seq: 0, extra: 1 }), 400, ['id', 'page', 'seq', 'answer', 'extra']);
    expectProblem(await reply({}), 400, ['seq', 'answer']);
    for (const value of [undefined, []]) expectProblem(await reply(value), 400, ['body']);
    for (const raw of ['null', '{', '""']) expectProblem(await app.send('post', `${LIST}/${id}/replies`, raw, { 'Content-Type': 'application/json' }), 400, ['body']);
    for (const value of [null, '', [], {}, false]) expectProblem(await reply({ seq: value, answer: value }), 400, ['seq', 'answer']);
    for (const seq of [-1, 1.1, '1', Number.MAX_SAFE_INTEGER + 1]) expectProblem(await reply({ seq, answer: 'Wait' }), 400, ['seq']);
    for (const answer of [1, ' ', ' Yes', 'Yes ', 'a\r\nb', 'x\x1b', 'x'.repeat(1001), 'password=zebra-crossing']) {
      const problem = expectProblem(await reply({ seq: 1, answer }), 400, ['answer']);
      expect(JSON.stringify([problem, app.logger.warn.mock.calls])).not.toContain('zebra-crossing');
    }
    expectProblem(await reply({ seq: 1, answer: 'x'.repeat(16385) }), 413);
    expect(app.engine.reply).not.toHaveBeenCalled();
  });

  it('treats valid but stale numbers as conflicts and preserves the open question', async () => {
    for (const seq of [2, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      expectProblem(await reply({ seq, answer: 'No' }), 409);
    }
    expect(app.store.get(id).question).not.toBeNull();
  });

  it('passes text unchanged without echoing text as markup or executing it as SQL', async () => {
    for (const answer of ['a', 'No', 'x'.repeat(999), 'x'.repeat(1000), '<img src=x onerror=alert(1)>', "x'; DROP TABLE terminal_drivers; --"]) {
      const seq = app.store.get(id).lastSeq;
      expect(expectOk(await reply({ seq, answer }))).toEqual({ driverId: id, seq });
      expect(app.engine.reply).toHaveBeenLastCalledWith(id, seq, answer);
      expect(app.store.replyFor(id, seq)).toBe(answer);
      askOwner(id, seq);
    }
  });

  it('rejects an unknown driver, unavailable engine and replaced, switched or missing terminal', async () => {
    const body = { seq: 1, answer: 'Wait' };
    expectProblem(await app.send('post', `${LIST}/${uuid(42)}/replies`, body), 404);
    app.engine.isRunning.mockReturnValueOnce(false);
    expectProblem(await reply(body), 503);
    const real = app.reals.get('demo-1');
    app.terminal('demo-1', { paneId: real.paneId, incarnationId: uuid(101) });
    expectProblem(await reply(body), 409);
    app.terminal('demo-1', { paneId: '%42', incarnationId: real.incarnationId });
    expectProblem(await reply(body), 409);
    app.reals.delete('demo-1');
    expectProblem(await reply(body), 409);
    expect(app.engine.reply).not.toHaveBeenCalled();
  });
});

describe('2.8 every route, every dimension', () => {
  const HOSTILE = ["demo-1'; DROP TABLE terminal_drivers; --", '<img src=x onerror=alert(1)>', '" OR 1=1 --', '{"$gt":""}'];

  it.each(ROUTES)('%s succeeds with its exact shape, a trace and no caching', async (name, method, url, body) => {
    const { id } = app.seed('demo-1');
    app.terminal('demo-9');
    if (name === 'POST driver reply') askOwner(id);
    const value = expectOk(await app.send(method, url(id), body?.()), { 'POST drivers': 201, 'POST driver chat': 202 }[name] ?? 200);
    const shape = { 'GET drivers': ['data', 'page'], 'GET driver chat': ['data', 'page'], 'POST driver chat': ['seq', 'question', 'status', 'answer', 'failure', 'createdAt', 'settledAt'], 'GET turns': ['data', 'page'], 'POST driver reply': ['driverId', 'seq'], 'GET settings': ['agentId', 'effort', 'promptCap'], 'PUT settings': ['agentId', 'effort', 'promptCap'] }[name] ?? DRIVER_FIELDS;
    expect(Object.keys(value)).toEqual(shape);
  });

  it.each(ROUTES.filter(([name]) => !['GET drivers', 'GET driver chat', 'GET turns'].includes(name)))('%s takes no query', async (_name, method, url, body) => {
    const { id } = app.seed('demo-1');
    app.terminal('demo-9');
    expectProblem(await app.send(method, `${url(id)}?page=0`, body?.()), 400, ['page']);
    expect(rows().map(row => row.state)).toEqual(['driving']);
  });

  it.each(ROUTES.filter(([, method]) => method === 'get'))('%s takes no body', async (_name, method, url) => {
    const { id } = app.seed('demo-1');
    expectProblem(await app.send(method, url(id), { a: 1 }), 400, ['body']);
  });

  it.each(ROUTES.filter(([name]) => name.includes('driver') && !name.includes('drivers') || name === 'GET turns'))('%s refuses an ID that is not one', async (_name, method, url, body) => {
    for (const id of ['x', '1', `${uuid(1)}0`, uuid(1).replace('-4000-', '-9000-'), 'null', encodeURIComponent(HOSTILE[0])]) expectProblem(await app.send(method, url(id), body?.()), 400, ['id']);
  });

  it('PUT driver collects the faults of its path, query and body', async () => {
    expectProblem(await app.send('put', `${LIST}/x?page=1`, { state: 'driving', more: 1 }), 400, ['id', 'page', 'state', 'more']);
  });

  it.each([{ state: 'driving' }, { state: null }, { state: '' }, { state: 'STOPPED' }, { state: ['stopped'] }, {}, { state: 'stopped', reason: 'owner' }])('PUT driver refuses %o and drives on', async body => {
    const { id } = app.seed('demo-1');
    expectProblem(await app.send('put', `${LIST}/${id}`, body), 400);
    expect(app.store.get(id).state).toBe('driving');
  });

  const text = length => 'a'.repeat(length);
  it.each([
    ['objective', text(1), 201], ['objective', text(2), 201], ['objective', text(1999), 201], ['objective', text(2000), 201], ['objective', text(2001), 400], ['objective', '', 400], ['objective', ' \n ', 400], ['objective', null, 400], ['objective', [], 400], ['objective', 'tab\tis fine', 201], ['objective', 'escape\u001b[2J', 400],
    ['promptCap', 0, 400], ['promptCap', 51, 400], ['promptCap', 1.5, 400], ['promptCap', '15', 400], ['promptCap', null, 400],
    ['agentRevision', 0, 400], ['agentRevision', '1', 400], ['agentRevision', null, 400],
    ['agentId', null, 400], ['agentId', '', 400], ['agentId', uuid(5), 400],
    ['effort', null, 201], ['effort', '', 400], ['effort', 'low', 201], ['effort', 'xhigh', 201], ['effort', 'max', 400], ['effort', [], 400],
    ['target', null, 400], ['target', '', 400], ['target', text(63), 400], ['target', text(65), 400],
    ['sessionId', null, 400], ['sessionId', '', 400], ['sessionId', text(257), 400], ['sessionId', text(256), 404], ['sessionId', text(255), 404],
  ])('POST drivers with %s = %j answers %i', async (field, value, status) => {
    const response = await start('demo-1', { [field]: value });
    if (status === 201) expectOk(response, 201);
    else expectProblem(response, status, status === 400 ? [field] : null);
    expect(rows()).toHaveLength(status === 201 ? 1 : 0);
  });

  it.each([1, 2, 49, 50])('POST drivers accepts the saved limit %i', async promptCap => {
    await app.send('put', SETTINGS, { agentId: '', effort: null, promptCap });
    expect(expectOk(await start('demo-1', { promptCap }), 201).promptCap).toBe(promptCap);
  });

  it('POST drivers reports every bad field together', async () => {
    expectProblem(await app.send('post', LIST, { sessionId: '', objective: '', agentId: '', effort: '', agentRevision: 0, promptCap: 0, target: '', more: 1 }), 400, ['sessionId', 'objective', 'agentId', 'effort', 'agentRevision', 'promptCap', 'target', 'more']);
    expectProblem(await app.send('post', LIST, {}), 400, ['sessionId', 'objective', 'agentId', 'effort', 'agentRevision', 'promptCap', 'target']);
  });

  it.each([
    [{ promptCap: 1 }, 200], [{ promptCap: 2 }, 200], [{ promptCap: 49 }, 200], [{ promptCap: 50 }, 200], [{ promptCap: 0 }, 400], [{ promptCap: 51 }, 400], [{ promptCap: '15' }, 400], [{ promptCap: null }, 400],
    [{ agentId: null }, 400], [{ agentId: 'x' }, 400], [{ agentId: uuid(5) }, 400], [{ effort: 'high' }, 400], [{ effort: '' }, 400], [{ effort: [] }, 400],
  ])('PUT settings with %o answers %i', async (over, status) => {
    const before = { agentId: '', effort: null, promptCap: 15 };
    const response = await app.send('put', SETTINGS, { ...before, ...over });
    if (status === 200) expect(expectOk(response)).toEqual({ ...before, ...over });
    else {
      expectProblem(response, 400, Object.keys(over));
      expect(app.settingsStore.get()).toEqual(before);
    }
  });

  it('PUT settings refuses missing and unknown fields', async () => {
    expectProblem(await app.send('put', SETTINGS, {}), 400, ['agentId', 'effort', 'promptCap']);
    expectProblem(await app.send('put', SETTINGS, { agentId: '', effort: null, promptCap: 15, fullPermissions: true }), 400, ['fullPermissions']);
  });

  it('PUT settings: two different saves at once leave one of them whole', async () => {
    const values = [{ agentId: '', effort: null, promptCap: 3 }, { agentId: app.agent.id, effort: 'low', promptCap: 4 }];
    const answers = await Promise.all(values.map(value => app.send('put', SETTINGS, value)));
    answers.forEach((answer, index) => expect(expectOk(answer)).toEqual(values[index]));
    expect(values).toContainEqual(app.settingsStore.get());
  });

  it.each(HOSTILE)('treats %s as text everywhere', async hostile => {
    app.terminal(hostile);
    const created = expectOk(await start(hostile, { objective: hostile }), 201);
    expect(created).toMatchObject({ sessionId: hostile, objective: hostile });
    const found = expectOk(await app.send('get', `${LIST}?sessionId=${encodeURIComponent(hostile)}`));
    expect(found.data.map(item => item.id)).toEqual([created.id]);
    expect(expectOk(await app.send('get', `${LIST}?sessionId=${encodeURIComponent(`${hostile}x`)}`)).data).toEqual([]);
    expectProblem(await app.send('get', `${LIST}?sort=${encodeURIComponent(hostile)}`), 400, ['sort']);
    expectProblem(await app.send('get', `${LIST}/${created.id}/turns?action=${encodeURIComponent(hostile)}`), 400, ['action']);
    expectProblem(await app.send('put', SETTINGS, { agentId: hostile, effort: null, promptCap: 15 }), 400, ['agentId']);
    expect(rows()).toHaveLength(1);
  });

  const lookups = ROUTES.filter(([name]) => ['GET drivers', 'POST drivers', 'GET driver', 'PUT driver', 'POST driver reply', 'POST driver chat'].includes(name));
  it.each(lookups)('%s answers 503 when the terminals cannot be read, or not in time', async (name, method, url, body) => {
    for (const failure of [() => Promise.reject(Object.assign(new Error('spawn tmux ENOENT /srv/private'), { code: 'ENOENT' })), () => new Promise(() => {})]) {
      const { id } = app.seed(`demo-${app.reals.size + 20}`);
      app.terminal('demo-9');
      app.port[name === 'POST drivers' ? 'inspect' : 'identify'].mockImplementationOnce(failure);
      const problem = expectProblem(await app.send(method, url(id), body?.()), 503);
      expect(JSON.stringify(problem)).not.toContain('private');
    }
    expect(app.store.sessions({ page: 0, size: 100, field: 'createdAt', direction: 'asc', filters: { sessionId: 'demo-9' } })).toEqual([]);
  });

  it.each(ROUTES)('%s answers 500 without the cause when its data is corrupt or the code is wrong', async (name, method, url, body) => {
    const { id } = app.seed('demo-1');
    app.terminal('demo-9');
    const value = body?.();
    app.db.pragma('ignore_check_constraints = ON');
    if (name.includes('settings')) app.db.prepare("INSERT INTO terminal_driver_settings VALUES (1, '{\"private\":1}')").run();
    else app.db.prepare("UPDATE terminal_drivers SET objective=' private '").run();
    if (name === 'PUT settings') vi.spyOn(app.settingsStore, 'save').mockImplementationOnce(() => app.settingsStore.get());
    if (name === 'POST drivers') app.port.inspect.mockResolvedValueOnce({ private: 1 });
    const problem = expectProblem(await app.send(method, url(id), value), 500);
    expect(problem.message).toBe('The request could not be completed');
    expect(JSON.stringify([problem, app.logger.error.mock.calls])).not.toContain('private');
    const [failure] = failures();
    if (name === 'POST drivers') expect(failure.fault).toBe('Error');
    else {
      expect(failure).toMatchObject({ fault: 'DriverRecordError' });
      const faults = app.logger.error.mock.calls.filter(([event]) => event === 'driver.storage_fault').map(([, data]) => data);
      expect(faults).toEqual([{ driverId: name.includes('settings') ? null : id, field: name.includes('settings') ? 'agentId' : 'objective', time: expect.any(String), traceId: problem.traceId }]);
    }
  });

  it('answers 503 while another process holds the database, and changes nothing', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-api-'));
    app.db.close();
    app = await driverApp({ db: new Database(path.join(folder, 'deck.db'), { timeout: 0 }) });
    const other = new Database(path.join(folder, 'deck.db'), { timeout: 0 });
    try {
      const { id } = app.seed('demo-1');
      other.exec('BEGIN EXCLUSIVE');
      for (const [method, url, body] of [['post', LIST, null], ['post', `${LIST}/${id}/replies`, { seq: 1, answer: 'Wait' }], ['post', `${LIST}/${id}/chat`, { question: 'Why?' }], ['get', `${LIST}/${id}/chat`], ['put', `${LIST}/${id}`, { state: 'stopped' }], ['put', SETTINGS, { agentId: '', effort: null, promptCap: 9 }], ['get', LIST], ['get', `${LIST}/${id}`], ['get', `${LIST}/${id}/turns`], ['get', SETTINGS]]) {
        app.terminal('demo-9');
        const response = await app.send(method, url, body === null ? app.startBody('demo-9') : body);
        expect(expectProblem(response, 503).message, `${method} ${url}`).toBe('Driver records are busy. Try again');
      }
      other.exec('ROLLBACK');
      expect(app.store.get(id).state).toBe('driving');
      expect(app.settingsStore.get().promptCap).toBe(15);
      expect(rows()).toHaveLength(1);
    } finally {
      other.close();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('is written down for the people who call it', () => {
    const document = fs.readFileSync(new URL('../../docs/steering/api-standards.md', import.meta.url), 'utf8');
    const section = document.slice(document.indexOf('## Terminal drivers'));
    expect(document).toContain('## Terminal drivers');
    for (const [name, method, , , route] of ROUTES) expect(section, name).toContain(`| ${method.toUpperCase()} \`${route}\` |`);
    for (const words of ['X-Driver-Target', 'X-Trace-Id', 'no-store', '16,384', ...DRIVER_FIELDS, 'hasNextPage', 'This terminal is already driven', 'The prompt limit changed. Review it again']) expect(section).toContain(words);
    for (const status of Object.keys(TITLES)) expect(section).toContain(status);
  });
});
