/** `GET /api/crew-settings/starters`: who started the runs of a profile and how each did. Runs and agents are invented. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateStarterPage } from '../../shared/crew-starters.mjs';
import { createCrewSettings } from '../crew-settings.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';

const BASE = '/api/crew-settings';
const URL_ = `${BASE}/starters`;
const at = '2026-01-05T09:00:00.000Z';
const W = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const EFFORTS = ['low', 'medium', 'high'];
const agent = (name, more = {}) => ({ name, provider: 'claude', model: `model-${name}`, effort: 'medium', efforts: EFFORTS, startedWith: ['medium'], waiting: true, ...more });
const started = (n, by, more = {}) => ({ workflowRunId: W(n), at, rotation: 1, agent: by, agentMs: 60_000, ...more });
const reply = (more = {}) => ({ asOf: at, profile: 'trial', rotation: 1, agents: [agent('ash'), agent('birch')], runs: [], ...more });
const steps = [
  { kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build what is asked.' },
  { kind: 'node', name: 'Verify', role: 'Tester', prompt: 'Check what was built.' },
];

let runs;
let notes;
beforeEach(() => {
  runs = new Map();
  notes = createNoteStore(new Database(':memory:'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** A run of this CodeDeck, checked once more than it was sent back. */
function checked(n, sentBack, status = 'complete') {
  runs.set(W(n), { id: W(n), purpose: 'work', status, definition: { steps } });
  for (let attempt = 1; attempt <= sentBack + 1; attempt += 1) {
    const content = attempt <= sentBack ? `REPAIR ${attempt} form.empty | src/form.js:3 | expected a message, got none` : 'All checks passed.';
    notes.add({ runId: W(n), stepIndex: 1, stepName: 'Verify', attempt, pass: attempt, status: 'written', summary: 'checked', content });
  }
}
const pipelineRunStore = { get: id => runs.get(id) ?? null };
const over = (service, stores = { pipelineRunStore, noteStore: notes }) => supertest(express().use(createCrewSettingsRouter({ service, ...stores })));
/** The route over a crew program that gives this answer. */
function bridge(answer, stores) {
  const execFile = vi.fn((_file, args, _options, callback) => {
    const value = typeof answer === 'function' ? answer(JSON.parse(args[2])) : answer;
    if (value instanceof Error) callback(value, '', 'private detail');
    else callback(value.refused ? new Error('exit 1') : null, JSON.stringify(value), '');
    return { stdin: { on() {}, end() {} } };
  });
  return { api: over(createCrewSettings({ execFile }), stores), execFile };
}
function expectProblem(response, status) {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toMatch(/application\/problem\+json/);
  expect(response.body).toMatchObject({ type: 'about:blank', status, path: URL_, traceId: response.headers['x-trace-id'], timestamp: expect.any(String), detail: expect.any(String) });
}

describe('the answer', () => {
  it('puts what the independent check found beside who started the run', async () => {
    checked(1, 2);
    checked(2, 0);
    const { api, execFile } = bridge(reply({ runs: [started(1, 'ash'), started(2, 'birch', { agentMs: 30_000 }), started(3, 'birch')] }));
    const { body, headers } = await api.get(URL_).query({ profile: 'trial' }).expect(200);
    expect(headers['cache-control']).toContain('no-store');
    expect(execFile.mock.calls.map(call => call[1].slice(1))).toEqual([['starters', '{"profile":"trial","rotations":10}']]);
    const row = more => ({ provider: 'claude', effort: 'medium', waiting: true, advice: null, nextEffort: null, ...more });
    expect(body).toEqual({
      asOf: at, profile: 'trial', rotation: 1,
      data: [
        row({ name: 'ash', model: 'model-ash', started: 1, sentBack: [2], completed: 1, agentMs: 60_000, othersAverage: 0 }),
        row({ name: 'birch', model: 'model-birch', started: 2, sentBack: [0], completed: 1, agentMs: 30_000, othersAverage: 2 }),
      ],
      page: { currentPage: 0, size: 20, totalElements: 2, totalPages: 1, hasNextPage: false },
    });
    expect(validateStarterPage(body)).toEqual(body);
  });

  it('says which agent falls behind, on the page that lists it', async () => {
    const list = [];
    for (let n = 1; n <= 10; n += 1) {
      checked(n, n <= 5 ? 4 : 1);
      list.push(started(n, n <= 5 ? 'ash' : 'birch'));
    }
    const { api } = bridge(reply({ runs: list }));
    const { body } = await api.get(URL_).query({ profile: 'trial' }).expect(200);
    expect(body.data.map(one => [one.name, one.advice, one.nextEffort])).toEqual([['ash', 'raise_effort', 'high'], ['birch', null, null]]);
  });

  it('is paged and sorted by name, and the same each time it is asked', async () => {
    const { api } = bridge(reply({ agents: [agent('cedar'), agent('ash'), agent('birch')] }));
    const names = async query => (await api.get(URL_).query({ profile: 'trial', ...query }).expect(200)).body.data.map(one => one.name);
    expect(await names({})).toEqual(['ash', 'birch', 'cedar']);
    expect(await names({ size: 1, page: 1, sort: 'name,desc' })).toEqual(['birch']);
    expect(await names({ page: 9, size: 100 })).toEqual([]);
    const all = await Promise.all(Array.from({ length: 5 }, () => api.get(URL_).query({ profile: 'trial' })));
    expect(new Set(all.map(one => JSON.stringify(one.body))).size).toBe(1);
    expect(new Set(all.map(one => one.headers['x-trace-id'])).size).toBe(5);
  });
});

describe('a refusal', () => {
  it.each([
    ['profile', ''], ['profile', 'profile='], ['profile', 'profile=Trial'], ['profile', 'profile=trial&profile=night'], ['profile', 'profile[name]=trial'],
    ['profile', `profile=${'a'.repeat(33)}`], ['profile', 'profile=..%2F..%2Fsettings'], ['profile', 'profile=%3Cscript%3E'], ['profile', "profile='%20OR%201=1"], ['profile', 'profile=trial%00'],
    ['page', 'profile=trial&page=-1'], ['page', 'profile=trial&page=100001'], ['size', 'profile=trial&size=0'], ['size', 'profile=trial&size=101'],
    ['sort', 'profile=trial&sort=started,desc'], ['sort', 'profile=trial&sort=name'], ['extra', 'profile=trial&extra=1'],
  ])('names the field %s and asks the program nothing: %s', async (field, query) => {
    const { api, execFile } = bridge(reply());
    const refused = await api.get(`${URL_}?${query}`);
    expectProblem(refused, 400);
    expect(refused.body.errors).toEqual([{ field, message: expect.stringMatching(/\S/) }]);
    expect(JSON.stringify(refused.body)).not.toMatch(/script|OR 1|settings\.\./);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('is 404 for a profile that is not saved', async () => {
    const { api } = bridge({ refused: 'unknown', problems: ['There is no crew profile night.'] });
    const refused = await api.get(URL_).query({ profile: 'night' });
    expectProblem(refused, 404);
    expect(refused.body.message).toBe('There is no crew profile night.');
  });

  it.each(['post', 'put', 'patch', 'delete', 'head'])('is 405 for %s', async (method) => {
    const { api, execFile } = bridge(reply());
    const refused = await api[method](`${URL_}?profile=trial`);
    expect([refused.status, refused.headers.allow]).toEqual([405, 'GET']);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', new Error('private detail')], ['answers about another profile', reply({ profile: 'night' })], ['leaves a field out', reply({ agents: [{ name: 'ash' }] })],
  ])('is 500 without the reason when the program %s', async (_what, answer) => {
    const { api } = bridge(answer);
    const failed = await api.get(URL_).query({ profile: 'trial' });
    expectProblem(failed, 500);
    expect(JSON.stringify(failed.body)).not.toMatch(/private detail|agents\[0\]/);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('names the run whose evidence cannot be read, instead of judging without it', async () => {
    checked(1, 0);
    notes.add({ runId: W(1), stepIndex: 1, stepName: 'Verify', attempt: 2, pass: 2, status: 'written', summary: 'checked', content: 'REPAIR 2 what is this' });
    const { api } = bridge(reply({ runs: [started(1, 'ash')] }));
    const failed = await api.get(URL_).query({ profile: 'trial' });
    expectProblem(failed, 500);
    expect(failed.body.message).toBe(`Invalid verifier evidence in run ${W(1)}, step 2, attempt 2.`);
  });

  it('is 500 when the router was given no runs or notes to read', async () => {
    for (const stores of [{}, { pipelineRunStore }, { noteStore: notes }]) {
      const { api } = bridge(reply({ runs: [started(1, 'ash')] }), stores);
      expectProblem(await api.get(URL_).query({ profile: 'trial' }), 500);
      expect(console.error.mock.calls.at(-1)[0]).toMatch(/run store and note store are required/);
    }
  });
});

describe('with the real crew program', () => {
  let user;
  beforeEach(() => {
    user = mkdtempSync(path.join(os.tmpdir(), 'crew-starters-'));
    mkdirSync(path.join(user, '.codedeck-crew'));
  });
  afterEach(() => rmSync(user, { recursive: true, force: true }));

  it('reads the saved profile and what the program recorded', async () => {
    const api = over(createCrewSettings({ env: { HOME: user, PATH: '/usr/bin:/bin' } }));
    const member = (name, provider, model) => ({ name, provider, model, effort: 'medium', count: 1 });
    const profile = {
      staffing: 'self', members: [member('ash', 'claude', 'opus'), member('birch', 'codex', 'gpt-6-sol')], reporter: 'ash', skipPermissions: true,
      limits: { active: 2, total: 3, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null },
    };
    expectProblem(await api.get(URL_).query({ profile: 'trial' }), 404);
    await api.put(BASE).send({ enabled: true, profiles: { trial: profile }, revision: null }).expect(200);
    const before = await api.get(URL_).query({ profile: 'trial' }).expect(200);
    expect(before.body.data).toMatchObject([{ name: 'ash', waiting: true, started: 0, sentBack: [], othersAverage: null }, { name: 'birch', waiting: true, started: 0 }]);

    checked(1, 3, 'stopped');
    const crew = new Database(path.join(user, '.codedeck-crew', 'crew.db'));
    crew.pragma('foreign_keys = OFF');
    const { name, provider, model, effort } = profile.members[1];
    const started = { version: 1, workflowRunId: W(1), rotation: 1, reason: 'turn', agent: { name, provider, model, effort } };
    crew.prepare("INSERT INTO events (run_id, at, actor, kind, subject, detail) VALUES (?, ?, 'service', 'starter', 'trial', ?)").run(W(7), at, JSON.stringify(started));
    crew.close();
    const { body } = await api.get(URL_).query({ profile: 'trial' }).expect(200);
    expect(body).toMatchObject({ rotation: 1, data: [
      { name: 'ash', waiting: true, started: 0, sentBack: [], othersAverage: 3 },
      { name: 'birch', waiting: false, started: 1, sentBack: [3], completed: 0, agentMs: 0, advice: null },
    ] });
  });
});
