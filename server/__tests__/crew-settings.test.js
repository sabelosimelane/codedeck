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
  it('imports once and shares database updates between CLI invocations', async () => {
    store({ version: 1, profiles: { small: profile() } });
    const read = await api.get(URL_).expect(200);
    expect(read.body).toMatchObject({ enabled: true, profiles: { small: profile() } });
    expect(read.body.providers.map(one => one.id)).toContain('codex');

    const saved = await api.put(URL_).send({ enabled: false, profiles: { small: profile({ active: 1, total: 1 }) }, revision: read.body.revision }).expect(200);
    expect(saved.body.revision).not.toBe(read.body.revision);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, profiles: { small: profile() } });
    store('{');
    expect((await api.get(URL_).expect(200)).body).toEqual(saved.body);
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

  it('answers 409 for a change made meanwhile', async () => {
    store({ version: 1, profiles: { small: profile() } });
    const late = await api.put(URL_).send({ enabled: true, profiles: { small: profile() }, revision: 'a'.repeat(64) });
    expectProblem(late, 409);
    expect(late.body.message).toMatch(/changed/);
  });

  it('refuses an invalid initial import', async () => {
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
      { id: 'agy', models: [], problem: expect.stringMatching(/not installed/) },
      { id: 'claude', models: expect.arrayContaining(['opus']), problem: null },
      { id: 'codex', models: ['gpt-new'], problem: null },
      { id: 'cursor', models: [], problem: expect.stringMatching(/not installed/) },
      { id: 'grok', models: [], problem: expect.stringMatching(/not installed/) },
      { id: 'opencode', models: [], problem: expect.stringMatching(/not installed/) },
    ]);
    expect(body.page).toEqual({ currentPage: 0, size: 20, totalElements: 6, totalPages: 1, hasNextPage: false });
    expect((await api.get(`${URL_}/models?size=1&page=1&sort=id,desc`)).body.data.map(one => one.id)).toEqual(['grok']);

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

describe('selecting the Develop agent', () => {
  const single = { launchCommand: 'command claude --model sonnet' };
  const crew = { launchCommand: 'command node "/app dir/codedeck-crew.mjs" run --profile trial' };
  const enabled = { version: 1, enabled: true, profiles: { solo: profile(), trial: profile() } };
  const choose = (agents, host = 'local') => service.developAgent({ host, agents });

  it('chooses the one saved launcher by command, independently of profile and agent order', async () => {
    store(enabled);
    const board = { launchCommand: 'codedeck-crew board' };
    expect(await choose([single, board, crew])).toEqual({ launchCommand: crew.launchCommand + ' --auto-checks' });
    expect(crew.launchCommand).not.toContain('--auto-checks');
    const quoted = { launchCommand: "codedeck-crew run --profile 'trial'" };
    expect(await choose([quoted, single])).toEqual({ launchCommand: quoted.launchCommand + ' --auto-checks' });
  });

  it('launches the profile chosen for one run in place of the saved one', async () => {
    store(enabled);
    const chosen = profile => service.developAgent({ host: 'local', agents: [single, crew], profile });
    expect(await chosen('solo')).toEqual({ launchCommand: 'command node "/app dir/codedeck-crew.mjs" run --profile solo --auto-checks' });
    expect(crew.launchCommand).toMatch(/--profile trial$/);
    // The saved command may name a profile that is gone: the chosen one is what runs.
    expect((await service.developAgent({ host: 'local', agents: [{ launchCommand: 'codedeck-crew run --profile gone' }], profile: 'solo' })).launchCommand)
      .toBe('codedeck-crew run --profile solo --auto-checks');
    await expect(chosen('missing')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/missing.*Settings → Agents/) });
    for (const wrong of [null, '', 'a b', '$(x)']) await expect(chosen(wrong)).rejects.toThrow(/profile/);
  });

  it('never drops a chosen profile silently where crews do not run', async () => {
    store({ ...enabled, enabled: false });
    for (const host of ['local', 'remote']) {
      await expect(service.developAgent({ host, agents: [crew], profile: 'solo' })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/solo/) });
    }
  });

  it('leaves normal assignments alone when unconfigured, off or on another host', async () => {
    expect(await choose([single])).toBeNull();
    store({ ...enabled, enabled: false });
    expect(await choose([single, crew])).toBeNull();
  });

  it('reports invalid settings wherever development is assigned', async () => {
    store('{');
    await expect(choose([single], 'remote')).rejects.toMatchObject({ status: 409 });
    await expect(choose([single])).rejects.toMatchObject({ status: 409 });
  });

  it('refuses enabled mode without a unique saved launcher', async () => {
    store(enabled);
    for (const agents of [[single], [crew, { launchCommand: 'codedeck-crew run --profile solo' }]]) {
      await expect(choose(agents)).rejects.toMatchObject({
        name: 'CrewSettingsError', status: 409, message: expect.stringMatching(/one .*Settings → Agents/i),
      });
    }
  });

  it.each(['', ' --profile missing', ' --profile trial --profile solo', ' --brief file --profile trial', ' --profile "trial\''])(
    'requires a single interactive profile that exists, given run%s', async suffix => {
      store(enabled);
      await expect(choose([{ launchCommand: 'codedeck-crew run' + suffix }])).rejects.toMatchObject({
        name: 'CrewSettingsError', status: 409, message: expect.stringMatching(/--profile .*Settings → Agents/i),
      });
    },
  );

  it.each([
    [null, /selection/], [{ host: ' ', agents: [] }, /host/], [{ host: 'local' }, /agents/],
    [{ host: 'local', agents: [null] }, /agents\[0\]/],
    [{ host: 'local', agents: [{ launchCommand: ' ' }] }, /agents\[0\].launchCommand/],
  ])('rejects invalid selection input %#', async (input, message) => {
    await expect(service.developAgent(input)).rejects.toThrow(message);
  });
});

describe('the project for a Develop crew', () => {
  it('recognizes native tests without any per-project settings and does not execute them at preview', async () => {
    writeFileSync(path.join(user, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    await expect(service.checkDevelopRoot(user)).resolves.toBeUndefined();
  });

  it('accepts a locked uv project at preview without requiring uv on the preview PATH', async () => {
    writeFileSync(path.join(user, 'pyproject.toml'), [
      '[project]', 'name = "demo"', 'version = "0.1.0"',
      '[dependency-groups]', 'dev = ["pytest==9.2.0", "ruff"]',
      '[tool.pytest.ini_options]', 'testpaths = ["tests"]',
    ].join('\n'));
    writeFileSync(path.join(user, 'uv.lock'), 'version = 1\n');
    await expect(service.checkDevelopRoot(user)).resolves.toBeUndefined();
  });

  it('flags missing checks even if a legacy file supplies commands', async () => {
    writeFileSync(path.join(user, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: ['true'] } }));
    await expect(service.checkDevelopRoot(user)).rejects.toMatchObject({
      name: 'CrewSettingsError', status: 409, message: expect.stringMatching(/check|test/i),
    });
  });

  it.each([{}, { ready: false }, { ready: 'yes' }, null])('rejects malformed check acknowledgement %#', async reply => {
    const program = path.join(user, 'program.mjs');
    writeFileSync(program, `console.log(${JSON.stringify(JSON.stringify(reply))});`);
    await expect(createCrewSettings({ program }).checkDevelopRoot(user)).rejects.toThrow(/ready/);
  });

  it.each([null, '', 'relative'])('rejects invalid roots %#', async root => {
    await expect(service.checkDevelopRoot(root)).rejects.toThrow(/root.*absolute/);
  });
});

describe('starting a run with an agent that launches a crew', () => {
  const launch = 'node /srv/app/crew/bin/codedeck-crew.mjs run --profile small';
  const refusal = (launchCommand, host = 'local') => service.refusalToStart({ launchCommand, host });

  it('recognizes run commands for assigned steps without reading current settings', () => {
    store('{');
    expect(service.isCrewLaunch(launch)).toBe(true);
    expect(service.isCrewLaunch('codedeck-crew run --profile trial')).toBe(true);
    expect(service.isCrewLaunch('codedeck-crew board')).toBe(false);
    expect(service.isCrewLaunch('claude --model sonnet')).toBe(false);
    for (const invalid of [null, ' ']) expect(() => service.isCrewLaunch(invalid)).toThrow(/launchCommand/);
  });

  it('is refused while crews are off, and only then', async () => {
    store({ version: 1, profiles: { small: profile() } });
    expect(await refusal(launch)).toBeNull();
    await service.save({ enabled: false, profiles: { small: profile() }, revision: (await service.read()).revision });
    expect(await refusal(launch)).toMatch(/switched off.*Settings → Agents/);
    expect(await refusal('codedeck-crew run --profile small')).toMatch(/switched off/);
  });

  it('checks the switch on all hosts and ignores unrelated agents', async () => {
    store('{');
    expect(await refusal('codex --model gpt-5')).toBeNull();
    expect(await refusal('node /srv/app/crew/bin/codedeck-crew.mjs board')).toBeNull();
    await expect(refusal(launch, 'ops')).rejects.toThrow(/not JSON/);
    // Unreadable settings are not taken for "on".
    await expect(refusal(launch)).rejects.toThrow(/not JSON/);
  });

  it('checks what it is given', async () => {
    await expect(refusal(undefined)).rejects.toThrow(/launchCommand/);
    await expect(refusal(launch, '')).rejects.toThrow(/host/);
  });
});
