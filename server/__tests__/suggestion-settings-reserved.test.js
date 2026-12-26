import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isReservedConfigKey } from '../prompt-suggestions/reserved-config.js';
import { createConfigRouter } from '../routes/config.js';
import { loopbackTestServer } from './helpers/loopback-test-server.js';

const NAMESPACES = ['promptSuggestions', 'promptAdvisor', 'promptLastTurn'];
const KEY_FORMS = NAMESPACES.flatMap(namespace => [
  [namespace, namespace],
  [`${namespace}.v1.example`, `${namespace}.v1.example`],
  [`${namespace}.v1.example`, `%70${namespace.slice(1)}%2Ev1%2Eexample`],
]);

describe('reserved configuration namespace', () => {
  it.each(NAMESPACES)('reserves %s and its dotted keys only', namespace => {
    expect(isReservedConfigKey(namespace)).toBe(true);
    expect(isReservedConfigKey(`${namespace}.`)).toBe(true);
    expect(isReservedConfigKey(`${namespace}.v1.example`)).toBe(true);
    expect(isReservedConfigKey(`${namespace}Archive.v1`)).toBe(false);
    expect(isReservedConfigKey(`other.${namespace}.v1`)).toBe(false);
  });

  it('requires a string key', () => {
    expect(() => isReservedConfigKey(null)).toThrow(/key.*string/i);
  });
});

describe('generic config router', () => {
  let db;
  let client;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const app = express();
    app.use(createConfigRouter({ db }));
    client = request(await loopbackTestServer(app));
  });
  afterEach(() => { db?.close(); });

  it.each(KEY_FORMS)('protects %s using URL key %s', async (key, urlKey) => {
    const original = 'reserved secret value';
    const candidate = 'attempted replacement secret';
    const path = `/api/config/${urlKey}`;
    db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run(key, JSON.stringify(original));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [method, body] of [['get'], ['put', { value: candidate }], ['delete']]) {
        const pending = client[method](`${path}?value=unlogged-query`);
        const response = await (body ? pending.send(body) : pending);
        expect(response.status).toBe(403);
        expect(response.headers['content-type']).toContain('application/problem+json');
        expect(response.body).toMatchObject({
          type: 'about:blank', title: 'Forbidden', status: 403,
          error: expect.any(String), message: expect.any(String), path,
          traceId: expect.any(String), timestamp: expect.any(String),
        });
        expect(response.headers['x-trace-id']).toBe(response.body.traceId);
        expect(JSON.stringify(warn.mock.calls.at(-1))).toContain(response.body.traceId);
        expect(response.body).not.toHaveProperty('value');
        expect(response.text).not.toMatch(/reserved secret|replacement secret|unlogged-query/);
        expect(db.prepare('SELECT value FROM configs WHERE key = ?').get(key)?.value).toBe(JSON.stringify(original));
      }
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/reserved secret|replacement secret|unlogged-query/);
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a reserved PUT before parsing its body', async () => {
    const response = await client.put('/api/config/promptSuggestions.v1')
      .set('Content-Type', 'application/json').send('{"value":');
    expect(response.status).toBe(403);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(db.prepare('SELECT count(*) AS count FROM configs').get().count).toBe(0);
  });

  it('omits all reserved rows before parsing and preserves the legacy config map', async () => {
    const insert = db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)');
    for (const namespace of NAMESPACES) {
      insert.run(namespace, 'malformed reserve');
      insert.run(`${namespace}.v1`, JSON.stringify('unexposed value'));
    }
    insert.run('promptAdvisorArchive.v1', JSON.stringify(['released']));
    insert.run('nullSetting', 'null');

    const list = await client.get('/api/config');
    expect(list.status).toBe(200);
    expect(list.text).toBe('{"promptAdvisorArchive.v1":["released"],"nullSetting":null}');

    expect((await client.get('/api/config/nullSetting')).text).toBe('{"error":"key not found"}');
    const missingValue = await client.put('/api/config/editorCommand').send({});
    expect(missingValue.status).toBe(400);
    expect(missingValue.text).toBe('{"error":"value required"}');

    const ordinary = await client.put('/api/config/editorCommand').send({ value: 'editor' });
    expect(ordinary.status).toBe(200);
    expect(ordinary.text).toBe('{"key":"editorCommand","value":"editor"}');
    expect((await client.get('/api/config/editorCommand')).text).toBe(ordinary.text);
    expect((await client.delete('/api/config/editorCommand')).text).toBe('{"ok":true}');
    expect((await client.get('/api/config/editorCommand')).status).toBe(404);
  });
});
