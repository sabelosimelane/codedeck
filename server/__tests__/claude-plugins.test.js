import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudePlugins } from '../pipelines/claude-plugins.js';

// Every file here is invented: the reader is given its paths and never looks at the real ~/.claude.
let dir;
let installedPath;
let settingsPath;
const install = { scope: 'user', installPath: '/srv/app/plugins/notes', version: '1.0.0', gitCommitSha: 'f'.repeat(40) };
const writeInstalled = value => writeFileSync(installedPath, typeof value === 'string' ? value : JSON.stringify(value));
const writeSettings = value => writeFileSync(settingsPath, typeof value === 'string' ? value : JSON.stringify(value));
const plugins = () => createClaudePlugins({ installedPath, settingsPath });

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'claude-plugins-'));
  mkdirSync(path.join(dir, 'plugins'));
  installedPath = path.join(dir, 'plugins', 'installed_plugins.json');
  settingsPath = path.join(dir, 'settings.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('createClaudePlugins', () => {
  it.each([
    [{ settingsPath: '/srv/app/settings.json' }, 'installedPath'],
    [{ installedPath: '', settingsPath: '/srv/app/settings.json' }, 'installedPath'],
    [{ installedPath: 'plugins/installed_plugins.json', settingsPath: '/srv/app/settings.json' }, 'installedPath'],
    [{ installedPath: '/srv/app/installed_plugins.json' }, 'settingsPath'],
    [{ installedPath: '/srv/app/installed_plugins.json', settingsPath: 7 }, 'settingsPath'],
  ])('refuses to be created with %j', (options, field) => {
    expect(() => createClaudePlugins(options)).toThrow(`claude plugins: ${field} must be an absolute path`);
  });

  it('lists each installed plugin with whether the owner has it on', () => {
    writeInstalled({ version: 2, plugins: {
      'notes@example-market': [install],
      'browser.tools@example_market-2': [install, { ...install, scope: 'project' }],
      'spell-check@example-market': [install],
    } });
    writeSettings({ enabledPlugins: { 'notes@example-market': true, 'browser.tools@example_market-2': false, 'elsewhere@example-synced': true } });
    expect(plugins().list()).toEqual([
      { id: 'notes@example-market', enabled: true, switchable: true },
      { id: 'browser.tools@example_market-2', enabled: false, switchable: true },
      // Installed, but the owner's settings do not say: what Claude Code does then is not ours to guess.
      { id: 'spell-check@example-market', enabled: null, switchable: true },
    ]);
  });

  it('gives away nothing else of either file', () => {
    writeInstalled({ version: 2, plugins: { 'notes@example-market': [install] } });
    writeSettings({ env: { EXAMPLE_TOKEN: 'not-for-anyone' }, enabledPlugins: { 'notes@example-market': true } });
    const text = JSON.stringify(plugins().list());
    expect(text).not.toContain('/srv/app');
    expect(text).not.toContain('f'.repeat(40));
    expect(text).not.toContain('not-for-anyone');
  });

  it('lists a plugin whose name a launch command cannot carry as one that cannot be switched', () => {
    writeInstalled({ version: 2, plugins: { 'notes plus@example-market': [install], "it's@example-market": [install] } });
    expect(plugins().list()).toEqual([
      { id: 'notes plus@example-market', enabled: null, switchable: false },
      { id: "it's@example-market", enabled: null, switchable: false },
    ]);
  });

  it('has no plugins where Claude Code has installed none', () => {
    expect(plugins().list()).toEqual([]);
    writeInstalled({ version: 2, plugins: {} });
    expect(plugins().list()).toEqual([]);
  });

  it('does not know whether a plugin is on without a settings file or its enabledPlugins', () => {
    writeInstalled({ version: 2, plugins: { 'notes@example-market': [install] } });
    expect(plugins().list()).toEqual([{ id: 'notes@example-market', enabled: null, switchable: true }]);
    writeSettings({ model: 'example' });
    expect(plugins().list()).toEqual([{ id: 'notes@example-market', enabled: null, switchable: true }]);
  });

  it.each([
    ['{ "version": 2, "plugins": { "secret-thing', /installed_plugins\.json is not valid JSON$/],
    ['[]', /installed_plugins\.json must hold an object$/],
    ['null', /installed_plugins\.json must hold an object$/],
    [{ plugins: {} }, /installed_plugins\.json version must be 2, got undefined$/],
    [{ version: 3, plugins: {} }, /installed_plugins\.json version must be 2, got 3$/],
    [{ version: 2 }, /installed_plugins\.json plugins must be an object$/],
    [{ version: 2, plugins: [] }, /installed_plugins\.json plugins must be an object$/],
    [{ version: 2, plugins: { 'notes@example-market': [] } }, /installed_plugins\.json plugin notes@example-market must list at least one installation$/],
    [{ version: 2, plugins: { 'notes@example-market': { scope: 'user' } } }, /plugin notes@example-market must list at least one installation$/],
    [{ version: 2, plugins: { 'notes@example-market': ['user'] } }, /plugin notes@example-market must list at least one installation$/],
  ])('fails loudly on an installed-plugins file of %j', (content, message) => {
    writeInstalled(content);
    expect(() => plugins().list()).toThrow(message);
  });

  it.each([
    ['{ "env": { "EXAMPLE_TOKEN": "not-for-anyone"', /settings\.json is not valid JSON$/],
    ['"text"', /settings\.json must hold an object$/],
    [{ enabledPlugins: [] }, /settings\.json enabledPlugins must be an object$/],
    [{ enabledPlugins: null }, /settings\.json enabledPlugins must be an object$/],
    [{ enabledPlugins: { 'notes@example-market': 'yes' } }, /settings\.json enabledPlugins notes@example-market must be true or false$/],
    [{ enabledPlugins: { 'notes@example-market': null } }, /settings\.json enabledPlugins notes@example-market must be true or false$/],
  ])('fails loudly on a settings file of %j', (content, message) => {
    writeInstalled({ version: 2, plugins: { 'notes@example-market': [install] } });
    writeSettings(content);
    expect(() => plugins().list()).toThrow(message);
  });

  // The settings file can hold tokens: nothing of it may reach a message, not even through the parser's own.
  it('never quotes a file it could not read in the failure', () => {
    writeInstalled({ version: 2, plugins: { 'notes@example-market': [install] } });
    writeSettings('{ "env": { "EXAMPLE_TOKEN": "not-for-anyone" }, }');
    let failure;
    try { plugins().list(); } catch (error) { failure = error; }
    expect(failure.name).toBe('ClaudePluginsError');
    expect(`${failure.message} ${failure.stack} ${String(failure.cause ?? '')}`).not.toContain('not-for-anyone');
  });

  it('says when a file is there but cannot be read', () => {
    mkdirSync(installedPath);
    expect(() => plugins().list()).toThrow(/installed_plugins\.json could not be read \(EISDIR\)$/);
  });

  it('reads the files again each time', () => {
    writeInstalled({ version: 2, plugins: { 'notes@example-market': [install] } });
    const service = plugins();
    expect(service.list()).toHaveLength(1);
    writeInstalled({ version: 2, plugins: { 'notes@example-market': [install], 'spell-check@example-market': [install] } });
    expect(service.list()).toHaveLength(2);
  });
});
