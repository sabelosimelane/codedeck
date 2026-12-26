import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backgroundKey, firstUseSettings, settingsKey } from '../../shared/prompt-suggestions.mjs';
import { backendWorld } from './helpers/backend.js';

const world = vi.hoisted(() => ({ runtime: null, client: null }));
vi.mock('../terminal-runtime.js', async importOriginal => {
  const real = await importOriginal();
  return { ...real, createTerminalRuntime: (...args) => world.runtime(real.createTerminalRuntime(...args)) };
});
vi.mock('../cli-naming-client.js', async importOriginal => ({
  ...(await importOriginal()),
  createCliNamingClient: () => world.client,
}));

const SETTINGS = '/api/prompt-suggestions/settings';
const OWNER = { Origin: 'http://localhost:43000' };
const PRIVATE_ARG = '--test-private-argument';

describe('prompt suggestion settings mounted in the real backend', () => {
  let deck;
  beforeEach(() => { deck = backendWorld(world); });
  afterEach(async () => { await deck.close(); });

  it('saves both resources, reloads after restart and keeps generic config clients compatible', async () => {
    await deck.boot();
    const initial = await deck.send('get', SETTINGS, undefined, OWNER);
    expect(initial.status).toBe(200);
    expect(initial.body).toStrictEqual(firstUseSettings());

    const agent = deck.agent();
    const backgroundPath = `/api/prompt-suggestions/agents/${agent.id}/background`;
    const background = {
      agentId: agent.id, agentRevision: agent.revision, revision: 0,
      mode: 'explicit', executable: process.execPath, args: [PRIVATE_ARG],
    };
    const savedBackground = await deck.send('put', backgroundPath, background, OWNER);
    expect(savedBackground.status).toBe(200);
    expect(savedBackground.body).toStrictEqual({ ...background, revision: 1 });

    const settings = { ...initial.body, agentId: agent.id };
    const savedSettings = await deck.send('put', SETTINGS, settings, OWNER);
    expect(savedSettings.status).toBe(200);
    expect(savedSettings.body).toStrictEqual({ ...settings, revision: 1 });

    await deck.end();
    await deck.boot();

    for (const [url, expected] of [[SETTINGS, savedSettings.body], [backgroundPath, savedBackground.body]]) {
      const response = await deck.send('get', url, undefined, OWNER);
      expect(response.status).toBe(200);
      expect(response.body).toStrictEqual(expected);
    }

    for (const key of [settingsKey, backgroundKey(agent.id)]) {
      for (const method of ['get', 'put', 'delete']) {
        const response = await deck.send(method, `/api/config/${key}`, method === 'put' ? { value: 'replaced' } : undefined);
        expect(response.status).toBe(403);
        expect(response.body).not.toHaveProperty('value');
        expect(response.text).not.toContain(PRIVATE_ARG);
      }
    }

    const value = { accents: ['é', true], zoom: 1 };
    const ordinary = await deck.send('put', '/api/config/appearance', { value });
    expect(ordinary.status).toBe(200);
    expect(ordinary.body).toStrictEqual({ key: 'appearance', value });
    expect((await deck.send('get', '/api/config/appearance')).text).toBe(ordinary.text);

    const list = await deck.send('get', '/api/config');
    expect(list.status).toBe(200);
    expect(list.body).toStrictEqual({
      projects: [{ name: 'demo', path: `${deck.home}/demo` }],
      appearance: value,
    });
    expect((await deck.send('delete', '/api/config/appearance')).body).toStrictEqual({ ok: true });
    expect((await deck.send('get', '/api/config/appearance')).status).toBe(404);
    expect((await deck.send('get', SETTINGS, undefined, OWNER)).body).toStrictEqual(savedSettings.body);
    expect((await deck.send('get', backgroundPath, undefined, OWNER)).body).toStrictEqual(savedBackground.body);
  });

  it('denies a foreign origin and delegates malformed JSON to the suggestion router', async () => {
    await deck.boot();
    const denied = await deck.send('put', SETTINGS, firstUseSettings(), { Origin: 'https://foreign.example' });
    expect(denied.status).toBe(403);
    expect(denied.headers['content-type']).toContain('application/problem+json');
    expect(denied.body.traceId).toEqual(expect.any(String));

    const malformed = await deck.send('put', '/API/Prompt-Suggestions/Settings', `{"args":["${PRIVATE_ARG}"`, {
      ...OWNER, 'Content-Type': 'application/json',
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers['content-type']).toContain('application/problem+json');
    expect(malformed.body).toMatchObject({
      type: 'about:blank', status: 400, path: '/API/Prompt-Suggestions/Settings',
      errors: expect.arrayContaining([expect.objectContaining({ field: 'body' })]),
      traceId: expect.any(String),
    });
    expect(malformed.headers['x-trace-id']).toBe(malformed.body.traceId);
    expect(malformed.text).not.toContain(PRIVATE_ARG);
    expect(JSON.stringify(deck.output)).not.toContain(PRIVATE_ARG);
    expect((await deck.send('get', SETTINGS, undefined, OWNER)).body).toStrictEqual(firstUseSettings());
  });

  it('starts with a damaged reserved row and contains the failure to the dedicated GET', async () => {
    deck.db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run(settingsKey, PRIVATE_ARG);
    await deck.boot();
    const response = await deck.send('get', SETTINGS, undefined, OWNER);
    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.text).not.toContain(PRIVATE_ARG);
    expect(JSON.stringify(deck.output)).not.toContain(PRIVATE_ARG);
    const list = await deck.send('get', '/api/config');
    expect(list.status).toBe(200);
    expect(Object.keys(list.body)).toStrictEqual(['projects']);
  });
});
