import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backgroundKey, firstUseSettings, settingsKey, SUGGESTION_PROVIDERS,
} from '../../shared/prompt-suggestions.mjs';
import { createAgentStore } from '../pipelines/agent-store.js';
import {
  createSuggestionSettingsStore, SuggestionRecordError, SuggestionSettingsError,
} from '../prompt-suggestions/settings-store.js';

// Advisor recognition has its own contract suite. Control only its setup result here.
const { describeAdvisor } = vi.hoisted(() => ({ describeAdvisor: vi.fn() }));
vi.mock('../../shared/prompt-advisor.mjs', () => ({ describeAdvisor }));

const unknownId = '00000000-0000-4000-8000-000000000001';
const allOff = Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, false]));
const agentBody = { name: 'Advisor', launchCommand: 'custom-tool --interactive', resetCommand: '/clear' };
const omitted = Symbol('omitted');
const invalidFields = (field, ...values) => values.map(value => [field, value]);

let directory;
let filename;
let connections;
let db;
let agents;
let agent;
let store;

function connect(path = ':memory:') {
  const connection = new Database(path, { timeout: 5 });
  connections.push(connection);
  return connection;
}

function fileDirectory() {
  directory ??= mkdtempSync(join(process.cwd(), '.suggestion-settings-test-'));
  return directory;
}

function initDatabase(path) {
  const connection = connect(path);
  connection.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return connection;
}

function useFileDatabase() {
  filename = join(fileDirectory(), 'settings.sqlite');
  db = initDatabase(filename);
  agents = createAgentStore(db);
  agent = agents.create(agentBody);
  store = createSuggestionSettingsStore(db, { agentStore: agents });
}

beforeEach(() => {
  directory = undefined;
  connections = [];
  db = initDatabase();
  agents = createAgentStore(db);
  agent = agents.create(agentBody);
  store = createSuggestionSettingsStore(db, { agentStore: agents });
  describeAdvisor.mockReset().mockReturnValue({ setup: null });
});

afterEach(() => {
  for (const connection of connections) if (connection.open) connection.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

function putRaw(key, raw) {
  db.prepare('INSERT OR REPLACE INTO configs (key, value) VALUES (?, ?)').run(key, raw);
}

function explicit(overrides = {}) {
  return {
    agentId: agent.id, agentRevision: agent.revision, revision: 0,
    mode: 'explicit', executable: '/test/missing-advisor', args: ['--output', 'json'],
    ...overrides,
  };
}

function damage(object, field, value) {
  const [parent, child] = field.split('.');
  const container = child ? object[parent] : object;
  const key = child ?? parent;
  if (value === omitted) delete container[key];
  else container[key] = value;
  return object;
}

function expectDamaged(read, key, field) {
  expect(read).toThrow(SuggestionRecordError);
  expect(read).toThrow(expect.objectContaining({ key, fields: [field] }));
}

function expectRefusal(operation, status, fields) {
  expect(operation).toThrow(SuggestionSettingsError);
  expect(operation).toThrow(expect.objectContaining({
    status,
    ...(fields && { errors: fields.map(field => expect.objectContaining({ field, message: expect.any(String) })) }),
  }));
}

describe('stored suggestion settings', () => {
  it('returns the exact first-use record only when the row is absent', () => {
    expect(store.settings()).toEqual({
      revision: 0, agentId: null,
      enabled: { claude: false, codex: true, cursor: true, agy: true, opencode: true, muse: true, kiro: true, aider: true },
    });
    putRaw(settingsKey, '{bad-json-content-must-stay-private');
    expectDamaged(store.settings, settingsKey, 'value');
    try {
      store.settings();
    } catch (error) {
      expect(error.message).not.toContain('bad-json-content');
    }
    expectRefusal(() => store.saveSettings({}), 400, ['revision', 'agentId', 'enabled']);
  });

  it.each([
    ...invalidFields('revision', omitted, null, '1', -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1),
    ...invalidFields('agentId', omitted, 4, '', 'not-a-uuid'),
    ...invalidFields('enabled', omitted, null, [], false),
    ...SUGGESTION_PROVIDERS.flatMap(provider => invalidFields('enabled.' + provider, omitted, null, 0, 'true')),
    ['unexpected', true], ['enabled.unexpected', true],
  ])('rejects malformed stored settings field %s (%s)', (field, value) => {
    putRaw(settingsKey, JSON.stringify(damage({ ...firstUseSettings(), revision: 1 }, field, value)));
    expectDamaged(store.settings, settingsKey, field);
  });

  it('preserves all off and the selected identity across rename, removal, and restart', () => {
    useFileDatabase();
    const original = store.saveSettings({ revision: 0, agentId: agent.id, enabled: allOff });
    agents.update(agent.id, { ...agentBody, name: 'Renamed', revision: agent.revision });
    expect(store.settings()).toEqual(original);
    agents.remove(agent.id);
    const replacement = agents.create(agentBody);
    expect(replacement.id).not.toBe(agent.id);

    db.close();
    db = connect(filename);
    store = createSuggestionSettingsStore(db, { agentStore: createAgentStore(db) });
    expect(store.settings()).toEqual(original);
    expect(store.saveSettings(original)).toEqual({ ...original, revision: 2 });
    expectRefusal(() => store.saveSettings({
      ...original, revision: 2, enabled: firstUseSettings().enabled,
    }), 404);
    expect(store.saveSettings({ ...original, revision: 2, agentId: null, enabled: firstUseSettings().enabled }))
      .toEqual({ revision: 3, agentId: null, enabled: firstUseSettings().enabled });
  });

  it('requires setup on advisor changes or a newly enabled switch and allows stale advisors to be disabled', () => {
    const customSetup = { code: 'custom_command', message: 'Set a background command.' };
    describeAdvisor.mockReturnValue({ setup: customSetup });
    const activated = { ...firstUseSettings(), agentId: agent.id };
    expect(() => store.saveSettings(activated)).toThrow(customSetup.message);
    expectRefusal(() => store.saveSettings(activated), 409);
    expect(store.settings()).toEqual(firstUseSettings());

    const off = store.saveSettings({ ...activated, enabled: allOff });
    expectRefusal(() => store.saveSettings({ ...activated, revision: off.revision }), 409);
    describeAdvisor.mockReturnValue({ setup: null });
    const enabled = store.saveSettings({ ...activated, revision: off.revision });
    expect(describeAdvisor).toHaveBeenLastCalledWith({
      agent, background: { ...explicit(), mode: 'auto', executable: null, args: [] },
    });

    const nextAgent = agents.create({ ...agentBody, name: 'Replacement' });
    const replacement = store.saveSettings({ ...enabled, agentId: nextAgent.id });
    expect(replacement.enabled).toEqual(enabled.enabled);

    const staleSetup = { code: 'review_required', message: 'Review the background command.' };
    describeAdvisor.mockClear().mockReturnValue({ setup: staleSetup });
    expect(store.saveSettings({ ...replacement, enabled: allOff }).enabled).toEqual(allOff);
    expect(describeAdvisor).not.toHaveBeenCalled();
  });

  it('uses the merged advisor rules for custom setup, explicit activation, and review after rename', async () => {
    const advisor = await vi.importActual('../../shared/prompt-advisor.mjs');
    describeAdvisor.mockImplementation(advisor.describeAdvisor);
    const activated = { ...firstUseSettings(), agentId: agent.id };
    expect(() => store.saveSettings(activated)).toThrow('Set a background command for this custom agent.');

    store = createSuggestionSettingsStore(db, { agentStore: agents, checkExecutable: () => null });
    const configured = store.saveBackground(agent.id, explicit());
    const enabled = store.saveSettings(activated);
    expect(enabled).toEqual({ ...activated, revision: 1 });
    agents.update(agent.id, { ...agentBody, name: 'Renamed', revision: agent.revision });
    expect(store.background(agent.id)).toEqual(configured);

    const off = store.saveSettings({ ...enabled, enabled: allOff });
    const reenable = { ...activated, revision: off.revision };
    expect(() => store.saveSettings(reenable)).toThrow('This agent changed. Review and save its background command.');
    expect(store.settings()).toEqual(off);
    store.saveBackground(agent.id, { ...configured, agentRevision: agent.revision + 1 });
    expect(store.saveSettings(reenable)).toEqual({ ...activated, revision: 3 });
  });

  it('validates all body fields before lookup, lookup before revision, and revision before setup', () => {
    const bad = { revision: null, agentId: 'wrong', enabled: { ...allOff, claude: null, codex: 'yes' } };
    expectRefusal(() => store.saveSettings(bad), 400, ['revision', 'agentId', 'enabled.claude', 'enabled.codex']);
    expectRefusal(() => store.saveSettings({ ...firstUseSettings(), revision: 1, agentId: unknownId }), 404);
    expectRefusal(() => store.saveSettings({ ...firstUseSettings(), revision: 1, agentId: agent.id }), 409);
    expect(describeAdvisor).not.toHaveBeenCalled();
  });

  it('guards the revision bound without changing the stored row', () => {
    const current = { ...firstUseSettings(), revision: Number.MAX_SAFE_INTEGER };
    putRaw(settingsKey, JSON.stringify(current));
    expectDamaged(() => store.saveSettings(current), settingsKey, 'revision');
    expect(store.settings()).toEqual(current);
  });
});

describe('stored agent background settings', () => {
  it('defaults for an existing agent and rejects invalid or missing identities', () => {
    expect(store.background(agent.id)).toEqual({ ...explicit(), mode: 'auto', executable: null, args: [] });
    expectRefusal(() => store.background('bad-id'), 400, ['agentId']);
    expectRefusal(() => store.background(unknownId), 404);
    expectRefusal(() => store.saveBackground(unknownId, explicit({ agentId: unknownId })), 404);
  });

  it('rejects an unsafe revision from the saved agent before returning or writing a background record', () => {
    db.prepare('UPDATE pipeline_agents SET revision = ? WHERE id = ?')
      .run(Number.MAX_SAFE_INTEGER + 1, agent.id);
    const key = 'pipeline_agents.' + agent.id;
    expectDamaged(() => store.background(agent.id), key, 'revision');
    expectDamaged(() => store.saveBackground(agent.id, explicit()), key, 'revision');
    expectDamaged(() => store.saveSettings({ ...firstUseSettings(), agentId: agent.id }), key, 'revision');
  });

  it.each([
    ...invalidFields('agentId', omitted, null, 42, 'invalid', unknownId),
    ...invalidFields('agentRevision', omitted, null, '1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1),
    ...invalidFields('revision', omitted, null, '1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1),
    ...invalidFields('mode', omitted, null, 1, 'manual'),
    ...invalidFields('executable', omitted, null, 1, 'relative', '/' + 'x'.repeat(1024), '/bad\npath'),
    ...invalidFields('args', omitted, null, {}, Array(33).fill('arg')),
    ...[null, 123, '', 'x'.repeat(513), '--token=synthetic-value', 'two\nlines'].map(value => ['args.0', value]),
    ['unexpected', true],
  ])('rejects malformed stored background field %s (%s)', (field, value) => {
    const key = backgroundKey(agent.id);
    putRaw(key, JSON.stringify(damage(explicit({ revision: 1 }), field, value)));
    expectDamaged(() => store.background(agent.id), key, field);
  });

  it('rejects malformed JSON and invalid values in auto mode', () => {
    const key = backgroundKey(agent.id);
    putRaw(key, 'invalid');
    expectDamaged(() => store.background(agent.id), key, 'value');
    const auto = { ...explicit({ revision: 1 }), mode: 'auto', args: [] };
    putRaw(key, JSON.stringify(auto));
    expectDamaged(() => store.background(agent.id), key, 'executable');
    putRaw(key, JSON.stringify({ ...auto, executable: null, args: ['unexpected'] }));
    expectDamaged(() => store.background(agent.id), key, 'args');
  });

  it('reports body fields together and checks both revisions before filesystem access', () => {
    const checkExecutable = vi.fn().mockReturnValue(null);
    store = createSuggestionSettingsStore(db, { agentStore: agents, checkExecutable });
    expectRefusal(() => store.saveBackground(agent.id, explicit({
      agentId: unknownId, agentRevision: null, revision: -1, executable: 'relative', args: null,
    })), 400, ['agentId', 'agentRevision', 'revision', 'executable', 'args']);
    expectRefusal(() => store.saveBackground('invalid', explicit()), 400, ['agentId']);
    expectRefusal(() => store.saveBackground(agent.id, explicit({ agentRevision: 2 })), 409);
    expectRefusal(() => store.saveBackground(agent.id, explicit({ revision: 1 })), 409);
    expect(checkExecutable).not.toHaveBeenCalled();
  });

  it('requires an executable regular file on write, never runs it, and leaves the interactive row intact', () => {
    const executable = join(fileDirectory(), 'advisor');
    const marker = join(directory, 'ran');
    const readAgent = db.prepare('SELECT * FROM pipeline_agents WHERE id = ?');
    const originalAgentRow = readAgent.get(agent.id);
    const background = explicit({ executable });
    const save = () => store.saveBackground(agent.id, background);
    expectRefusal(save, 400, ['executable']);
    expectRefusal(() => store.saveBackground(agent.id, explicit({ executable: directory })), 400, ['executable']);
    writeFileSync(executable, '#!/bin/sh\ntouch "$1"\n', { mode: 0o600 });
    expectRefusal(save, 400, ['executable']);
    chmodSync(executable, 0o700);
    background.args = [marker];
    expect(save()).toEqual({ ...background, revision: 1 });
    expect(existsSync(marker)).toBe(false);
    expect(readAgent.get(agent.id)).toEqual(originalAgentRow);
    chmodSync(executable, 0o600);
    expect(store.background(agent.id)).toEqual({ ...background, revision: 1 });
  });

  it('reopens edited commands, reports stale agent revisions, and never attaches them to a replacement', () => {
    useFileDatabase();
    store = createSuggestionSettingsStore(db, { agentStore: agents, checkExecutable: () => null });
    const saved = store.saveBackground(agent.id, explicit());
    const edited = store.saveBackground(agent.id, {
      ...saved, executable: '/updated/tool', args: ['space here', '--json'],
    });
    agents.update(agent.id, { ...agentBody, name: 'Renamed', revision: agent.revision });
    db.close();
    db = connect(filename);
    agents = createAgentStore(db);
    store = createSuggestionSettingsStore(db, { agentStore: agents });
    expect(store.background(agent.id)).toEqual(edited);
    expectRefusal(() => store.saveBackground(agent.id, edited), 409);
    agents.remove(agent.id);
    expectRefusal(() => store.background(agent.id), 404);
    const replacement = agents.create(agentBody);
    expect(store.background(replacement.id)).toEqual({
      agentId: replacement.id, agentRevision: 1,
      revision: 0, mode: 'auto', executable: null, args: [],
    });
  });

  it('guards the revision bound without changing the stored row', () => {
    const current = explicit({ revision: Number.MAX_SAFE_INTEGER });
    const key = backgroundKey(agent.id);
    putRaw(key, JSON.stringify(current));
    expectDamaged(() => store.saveBackground(agent.id, current), key, 'revision');
    expect(store.background(agent.id)).toEqual(current);
  });
});

it('uses an immediate write transaction and rejects competing saves from a second SQLite connection', () => {
  useFileDatabase();
  const secondDb = connect(filename);
  const secondStore = createSuggestionSettingsStore(secondDb, { agentStore: createAgentStore(secondDb) });
  const settings = secondStore.settings();
  const background = secondStore.background(agent.id);
  const firstStore = createSuggestionSettingsStore(db, {
    agentStore: agents,
    checkExecutable: () => {
      // The first connection has already acquired the write reservation when it checks the file.
      expect(() => secondStore.saveSettings(settings)).toThrow(expect.objectContaining({ code: 'SQLITE_BUSY' }));
      return null;
    },
  });
  expect(firstStore.saveSettings(settings).revision).toBe(1);
  expectRefusal(() => secondStore.saveSettings(settings), 409);
  expect(firstStore.saveBackground(agent.id, explicit()).revision).toBe(1);
  expectRefusal(() => secondStore.saveBackground(agent.id, background), 409);
  expect(secondStore.settings().revision).toBe(1);
  expect(secondStore.background(agent.id).revision).toBe(1);
});
