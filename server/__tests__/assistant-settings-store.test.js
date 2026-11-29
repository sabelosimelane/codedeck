import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createAssistantSettingsStore } from '../assistant/assistant-settings-store.js';
import { buildLaunchCommand } from '../../shared/agent-presets.mjs';

const dbs = [];
afterEach(() => dbs.splice(0).forEach(db => db.close()));
const commands = Object.fromEntries(['claude', 'codex', 'agy', 'muse', 'opencode', 'cursor'].map(provider => [provider, buildLaunchCommand({ provider, model: '', effort: '', skipPermissions: false }).command]));
const agents = { get: id => commands[id] ? { id, name: id, launchCommand: commands[id] } : id === 'custom' ? { id, name: id, launchCommand: 'my-agent' } : null };
function setup() { const db = new Database(':memory:'); dbs.push(db); return { db, store: createAssistantSettingsStore(db, { agentStore: agents }) }; }

describe('assistant settings store', () => {
  it('returns defaults without writing a row', () => {
    const { db, store } = setup();
    expect(store.settings()).toEqual({ agentId: '', effort: null, fullPermissions: false });
    expect(db.prepare('SELECT count(*) AS count FROM assistant_settings').get().count).toBe(0);
  });
  it('round trips a choice and can restore defaults', () => {
    const { db, store } = setup();
    expect(store.saveSettings({ agentId: 'codex', effort: 'ultra', fullPermissions: true })).toEqual({ agentId: 'codex', effort: 'ultra', fullPermissions: true });
    expect(store.settings()).toEqual({ agentId: 'codex', effort: 'ultra', fullPermissions: true });
    store.saveSettings({ agentId: '', effort: null, fullPermissions: false });
    expect(store.settings()).toEqual({ agentId: '', effort: null, fullPermissions: false });
    expect(db.prepare('SELECT count(*) AS count FROM assistant_settings').get().count).toBe(0);
  });
  it.each([['agentId', null], ['agentId', 'missing'], ['agentId', 'cursor'], ['agentId', 'custom'], ['effort', 'extreme'], ['effort', undefined], ['fullPermissions', undefined], ['fullPermissions', 'yes'], ['fullPermissions', null]])('rejects invalid %s on save', (field, value) => {
    const { store } = setup();
    expect(() => store.saveSettings({ agentId: 'claude', effort: 'high', fullPermissions: false, [field]: value })).toThrow(field);
  });
  it.each([['agentId', 'other'], ['effort', 'extreme']])('rejects a corrupt persisted %s', (field, value) => {
    const { db, store } = setup();
    db.prepare('INSERT INTO assistant_settings VALUES (1, ?)').run(JSON.stringify({ agentId: 'claude', effort: 'high', fullPermissions: false, [field]: value }));
    expect(() => store.settings()).toThrow(field);
  });
  it('rejects full permissions without an agent', () => {
    const { store } = setup();
    expect(() => store.saveSettings({ agentId: '', effort: null, fullPermissions: true })).toThrow('fullPermissions');
  });
  it('migrates a row saved before full permissions to fullPermissions false, once, on open', () => {
    const db = new Database(':memory:'); dbs.push(db);
    db.exec('CREATE TABLE assistant_settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)');
    db.prepare('INSERT INTO assistant_settings VALUES (1, ?)').run(JSON.stringify({ agentId: 'claude', effort: 'high' }));
    const store = createAssistantSettingsStore(db, { agentStore: agents });
    expect(JSON.parse(db.prepare('SELECT value FROM assistant_settings WHERE id=1').get().value)).toEqual({ agentId: 'claude', effort: 'high', fullPermissions: false });
    expect(store.settings()).toEqual({ agentId: 'claude', effort: 'high', fullPermissions: false });
  });
  it('rejects a persisted row missing fullPermissions after the migration ran', () => {
    const { db, store } = setup();
    db.prepare('INSERT INTO assistant_settings VALUES (1, ?)').run(JSON.stringify({ agentId: 'claude', effort: 'high' }));
    expect(() => store.settings()).toThrow('fullPermissions');
  });
  it('rejects old rows and Muse effort', () => {
    const { db, store } = setup();
    expect(() => store.saveSettings({ agentId: 'muse', effort: 'high', fullPermissions: false })).toThrow('effort');
    db.prepare('INSERT INTO assistant_settings VALUES (1, ?)').run(JSON.stringify({ model: 'default', effort: null, fullPermissions: false }));
    expect(() => store.settings()).toThrow('agentId');
  });
});
