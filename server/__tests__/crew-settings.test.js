/** The crew's settings through CodeDeck's API (Crew spec §5.3), with the real crew program on a home of its own. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import supertest from 'supertest';
import { createCrewSettings } from '../crew-settings.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';

const URL_ = '/api/crew-settings';
const profile = (limits = {}) => ({
  staffing: 'fixed',
  members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 1 }],
  reporter: 'builder', skipPermissions: true,
  limits: { active: 2, total: 3, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null, ...limits },
});

let user, file, service, api;
const store = value => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
const over = one => supertest(express().use(createCrewSettingsRouter({ service: one })));
beforeEach(() => {
  user = mkdtempSync(path.join(os.tmpdir(), 'crew-settings-'));
  mkdirSync(path.join(user, '.codedeck-crew'));
  file = path.join(user, '.codedeck-crew', 'profiles.json');
  // No CLI of the machine's owner is found or asked.
  service = createCrewSettings({ env: { HOME: user, PATH: '/usr/bin:/bin' } });
  api = over(service);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(user, { recursive: true, force: true });
});

const expectProblem = (response, status) => {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toMatch(/application\/problem\+json/);
  expect(response.body).toMatchObject({ status, traceId: response.headers['x-trace-id'], path: URL_ });
};

describe('GET and PUT /api/crew-settings', () => {
  it('reads what the crew has, and a change reaches the file a crew reads', async () => {
    store({ version: 1, profiles: { small: profile() } });
    const read = await api.get(URL_).expect(200);
    expect(read.body).toMatchObject({ enabled: true, profiles: { small: profile() } });
    expect(read.body.providers.map(one => one.id)).toContain('codex');

    const saved = await api.put(URL_).send({ enabled: false, profiles: { small: profile({ active: 1, total: 1 }) }, revision: read.body.revision }).expect(200);
    expect(saved.body.revision).not.toBe(read.body.revision);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, enabled: false, profiles: { small: profile({ active: 1, total: 1 }) } });
  });

  it('starts from the example where there is no crew yet', async () => {
    const { body } = await api.get(URL_).expect(200);
    expect(body).toMatchObject({ profiles: {}, revision: null });
    expect(Object.keys(body.example)).toHaveLength(1);
  });

  it('names every field the crew refuses, and changes nothing', async () => {
    store({ version: 1, profiles: { small: profile() } });
    const { body } = await api.get(URL_);
    const before = readFileSync(file, 'utf8');
    const refused = await api.put(URL_).send({ enabled: true, profiles: { small: profile({ active: 9, minutes: 1 }) }, revision: body.revision });
    expectProblem(refused, 400);
    expect(refused.body.errors.map(one => one.field)).toEqual(expect.arrayContaining(['profiles.small.limits.active', 'profiles.small.limits.minutes']));
    expect(refused.body.errors.every(one => one.message !== '')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it.each(['enabled', 'profiles', 'revision'])('refuses a body without %s', async (field) => {
    store({ version: 1, profiles: { small: profile() } });
    const { body: { revision } } = await api.get(URL_);
    const body = { enabled: true, profiles: { small: profile() }, revision };
    delete body[field];
    const refused = await api.put(URL_).send(body);
    expectProblem(refused, 400);
    expect(refused.body.errors.map(one => one.field)).toContain(field);
  });

  it('answers 409 for a change made meanwhile, and for a file that cannot be read', async () => {
    store({ version: 1, profiles: { small: profile() } });
    const late = await api.put(URL_).send({ enabled: true, profiles: { small: profile() }, revision: 'a'.repeat(64) });
    expectProblem(late, 409);
    expect(late.body.message).toMatch(/changed/);
    store('{');
    const broken = await api.get(URL_);
    expectProblem(broken, 409);
    expect(broken.body.message).toMatch(/not JSON/);
  });

  it('answers 400 for a body that is not JSON, 405 for another method and 404 below it', async () => {
    expectProblem(await api.put(URL_).set('Content-Type', 'application/json').send('{'), 400);
    const deleted = await api.delete(URL_);
    expectProblem(deleted, 405);
    expect(deleted.headers.allow).toBe('GET, PUT');
    expect((await api.head(URL_)).status).toBe(405);
    expect((await api.get(`${URL_}/more`)).status).toBe(404);
  });

  it('pages the models each CLI offers, and says why one offers none', async () => {
    mkdirSync(path.join(user, '.codex'));
    writeFileSync(path.join(user, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-new', visibility: 'list' }] }));
    const { body } = await api.get(`${URL_}/models`).expect(200);
    expect(body.data).toEqual([
      { id: 'claude', models: expect.arrayContaining(['opus']), problem: null },
      { id: 'codex', models: ['gpt-new'], problem: null },
      { id: 'opencode', models: [], problem: expect.stringMatching(/not installed/) },
    ]);
    expect(body.page).toEqual({ currentPage: 0, size: 20, totalElements: 3, totalPages: 1, hasNextPage: false });
    expect((await api.get(`${URL_}/models?size=1&page=1&sort=id,desc`)).body.data.map(one => one.id)).toEqual(['codex']);

    const refused = await api.get(`${URL_}/models?size=0`);
    expect(refused.status).toBe(400);
    expect(refused.body.errors).toEqual([{ field: 'size', message: expect.any(String) }]);
    const posted = await api.post(`${URL_}/models`);
    expect([posted.status, posted.headers.allow]).toEqual([405, 'GET']);
    expect((await api.head(`${URL_}/models`)).status).toBe(405);
  });

  it('answers 500 when the program lists models it cannot vouch for', async () => {
    const program = path.join(user, 'program.mjs');
    for (const answer of [{}, [], [{ id: 'codex', models: [''], problem: null }], [{ id: 'codex', models: [], problem: null }]]) {
      writeFileSync(program, `console.log(${JSON.stringify(JSON.stringify(answer))});`);
      expect((await over(createCrewSettings({ program })).get(`${URL_}/models`)).status).toBe(500);
      expect(console.error.mock.calls.at(-1)[0]).toMatch(/invalid models/);
    }
  });

  it('answers 500 without the reason when the program does not work or answers nonsense', async () => {
    const program = path.join(user, 'program.mjs');
    for (const [source, reason] of [
      ["process.stderr.write('no such thing'); process.exit(1);", /no such thing/],
      ["console.log('{\"enabled\":\"yes\"}');", /invalid enabled/],
    ]) {
      writeFileSync(program, source);
      const failed = await over(createCrewSettings({ program })).get(URL_);
      expectProblem(failed, 500);
      expect(failed.body.message).toBe('The crew settings could not be read or saved');
      expect(console.error.mock.calls.at(-1)[0]).toMatch(reason);
    }
  });

  it('needs a service', () => {
    expect(() => createCrewSettingsRouter({ service: { read() {}, save() {} } })).toThrow(/models\(\)/);
  });
});

describe('starting a run with an agent that launches a crew', () => {
  const launch = 'node /srv/app/crew/bin/codedeck-crew.mjs run --profile small';
  const refusal = (launchCommand, host = 'local') => service.refusalToStart({ launchCommand, host });

  it('is refused while crews are off, and only then', async () => {
    store({ version: 1, profiles: { small: profile() } });
    expect(await refusal(launch)).toBeNull();
    store({ version: 1, enabled: false, profiles: { small: profile() } });
    expect(await refusal(launch)).toMatch(/switched off.*Settings → Agents/);
    expect(await refusal('codedeck-crew run --profile small')).toMatch(/switched off/);
  });

  it('does not ask for any other agent, nor for a run on another host', async () => {
    store('{');
    expect(await refusal('codex --model gpt-5')).toBeNull();
    expect(await refusal('node /srv/app/crew/bin/codedeck-crew.mjs board')).toBeNull();
    expect(await refusal(launch, 'ops')).toBeNull();
    // Unreadable settings are not taken for "on".
    await expect(refusal(launch)).rejects.toThrow(/not JSON/);
  });

  it('checks what it is given', async () => {
    await expect(refusal(undefined)).rejects.toThrow(/launchCommand/);
    await expect(refusal(launch, '')).rejects.toThrow(/host/);
  });
});
