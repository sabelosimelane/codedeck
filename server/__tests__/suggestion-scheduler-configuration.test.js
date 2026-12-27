import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backgroundKey, settingsKey } from '../../shared/prompt-suggestions.mjs';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createSuggestionConfiguration, sameConfiguration } from '../prompt-suggestions/configuration.js';
import { createSuggestionSettingsStore, SuggestionRecordError } from '../prompt-suggestions/settings-store.js';

let directory;
let db;
let agentStore;
let settingsStore;
let configuration;
let agent;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'suggestion-configuration-'));
  db = new Database(join(directory, 'settings.db'));
  db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  agentStore = createAgentStore(db);
  settingsStore = createSuggestionSettingsStore(db, { agentStore });
  configuration = createSuggestionConfiguration({ settingsStore, agentStore });
  agent = agentStore.create({ name: 'Advisor', launchCommand: 'command claude', resetCommand: '/clear' });
});
afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

const save = (over = {}) => settingsStore.saveSettings({ ...settingsStore.settings(), agentId: agent.id, ...over });
const edit = over => {
  const { name, launchCommand, resetCommand, revision } = agentStore.get(agent.id);
  return agentStore.update(agent.id, { name, launchCommand, resetCommand, revision, ...over });
};
const put = (key, value) => db.prepare('INSERT OR REPLACE INTO configs (key, value) VALUES (?, ?)').run(key, value);
const failure = () => {
  try { configuration.current(); } catch (error) { return error; }
  throw new Error('expected a failure');
};

describe('the current configuration', () => {
  it('is none before an advisor was chosen, and none after it was cleared', () => {
    expect(configuration.current()).toBeNull();
    save();
    expect(configuration.current()).not.toBeNull();
    save({ agentId: null });
    expect(configuration.current()).toBeNull();
  });

  it('names the agent, its three revisions and the eight switches, and cannot be changed', () => {
    const { enabled } = save();
    const current = configuration.current();
    expect(current).toEqual({ agentId: agent.id, agentRevision: 1, backgroundRevision: 0, settingsRevision: 1, enabled });
    expect(Object.isFrozen(current)).toBe(true);
    expect(Object.isFrozen(current.enabled)).toBe(true);
  });

  it('is the same as long as nothing was saved', () => {
    save();
    expect(sameConfiguration(configuration.current(), configuration.current())).toBe(true);
  });

  it.each([
    ['another command of the agent', () => edit({ launchCommand: 'command claude --model opus' }), { agentRevision: 2 }],
    ['another name of the agent', () => edit({ name: 'Renamed' }), { agentRevision: 2 }],
    ['a switch', () => save({ enabled: { ...settingsStore.settings().enabled, codex: false } }), { settingsRevision: 2 }],
    ['the same settings saved again', () => save(), { settingsRevision: 2 }],
    ['a background command', () => {
      const executable = join(directory, 'advisor');
      writeFileSync(executable, '#!/bin/sh\n');
      chmodSync(executable, 0o755);
      settingsStore.saveBackground(agent.id, { ...settingsStore.background(agent.id), mode: 'explicit', executable, args: [] });
    }, { backgroundRevision: 1 }],
    ['another advisor', () => {
      agent = agentStore.create({ name: 'Second', launchCommand: 'command codex', resetCommand: '/clear' });
      save();
    }, { settingsRevision: 2 }],
  ])('is another one after a change of %s', (_name, change, expected) => {
    save();
    const before = configuration.current();
    change();
    const after = configuration.current();
    expect(after).toMatchObject({ agentId: agent.id, ...expected });
    expect(sameConfiguration(before, after)).toBe(false);
    expect(sameConfiguration(after, before)).toBe(false);
  });

  it('is none once the agent was removed, also when another takes its name', () => {
    save();
    agentStore.remove(agent.id);
    expect(configuration.current()).toBeNull();
    agentStore.create({ name: 'Advisor', launchCommand: 'command claude', resetCommand: '/clear' });
    expect(configuration.current()).toBeNull();
  });

  it.each([
    ['settings that are not JSON', () => put(settingsKey, '{'), settingsKey, ['value']],
    ['settings with a bad switch', () => put(settingsKey, JSON.stringify({ ...settingsStore.settings(), enabled: { ...settingsStore.settings().enabled, kiro: 'on' } })), settingsKey, ['enabled.kiro']],
    ['a damaged background command', () => put(backgroundKey(agent.id), '{}'), () => backgroundKey(agent.id), null],
    ['a damaged agent revision', () => db.prepare('UPDATE pipeline_agents SET revision = 0').run(), () => `pipeline_agents.${agent.id}`, ['revision']],
    ['a damaged agent command', () => db.prepare("UPDATE pipeline_agents SET launch_command = ''").run(), () => `pipeline_agents.${agent.id}`, ['launch_command']],
  ])('refuses %s as a damaged record', (_name, damage, key, fields) => {
    save();
    damage();
    const error = failure();
    expect(error).toBeInstanceOf(SuggestionRecordError);
    expect(error.key).toBe(typeof key === 'function' ? key() : key);
    if (fields) expect(error.fields).toEqual(fields);
  });

  it('does not take a storage failure for a damaged record', () => {
    save();
    db.exec('DROP TABLE pipeline_agents');
    expect(failure()).not.toBeInstanceOf(SuggestionRecordError);
  });

  it('requires the stores it reads', () => {
    expect(() => createSuggestionConfiguration({ agentStore })).toThrow('settingsStore');
    expect(() => createSuggestionConfiguration({ settingsStore })).toThrow('agentStore');
  });
});

describe('comparing configurations', () => {
  const revisions = { agentId: '11111111-1111-4111-8111-111111111111', agentRevision: 2, backgroundRevision: 0, settingsRevision: 3 };

  it('compares with the revisions an advisor answers with, which have no switches', () => {
    expect(sameConfiguration({ ...revisions, enabled: {} }, { ...revisions })).toBe(true);
  });

  it.each([
    ['agentId', '22222222-2222-4222-8222-222222222222'], ['agentRevision', 3], ['backgroundRevision', 1], ['settingsRevision', 4],
  ])('sees another %s', (field, value) => {
    expect(sameConfiguration(revisions, { ...revisions, [field]: value })).toBe(false);
  });

  it('is never the same as none', () => {
    expect(sameConfiguration(null, revisions)).toBe(false);
    expect(sameConfiguration(revisions, null)).toBe(false);
    expect(sameConfiguration(null, null)).toBe(false);
  });

  it.each([
    ['agentId', undefined], ['agentId', 'secret-agent'], ['agentRevision', 0], ['backgroundRevision', -1], ['settingsRevision', undefined],
  ])('refuses %s as %j', (field, value) => {
    const bad = { ...revisions, [field]: value };
    expect(() => sameConfiguration(bad, bad)).toThrow(field);
    expect(() => sameConfiguration(revisions, bad)).toThrow(field);
    expect(() => sameConfiguration(null, bad)).toThrow(field);
  });
  it('refuses what is not a configuration', () => {
    expect(() => sameConfiguration(undefined, revisions)).toThrow('configuration');
  });
});
