// Acceptance test for V2 of the next prompt suggestions: the owner's settings screen over the
// real server parts. Real here: AgentSettings with everything it renders, the toasts, the settings
// routes, their store, the generic config routes, the saved agents and a temporary SQLite file.
// Not real: the /api/pipelines/agents handler below is a small one over the real agent store,
// and the crew settings, agent reliability and eval qualifications get a fixed answer. The
// whole backend with its access checks is covered by server/__tests__/suggestion-settings-backend.test.js.
import React from 'react';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AgentSettings from '../AgentSettings';
import { ToastProvider } from '../../ToastContext';
import { describeAdvisor } from '../../../../../shared/prompt-advisor.mjs';
import { createAgentStore } from '../../../../../server/pipelines/agent-store.js';
import { createSuggestionSettingsStore } from '../../../../../server/prompt-suggestions/settings-store.js';
import { createPromptSuggestionsRouter } from '../../../../../server/routes/prompt-suggestions.js';
import { createConfigRouter } from '../../../../../server/routes/config.js';

const LABELS = {
  claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', agy: 'Antigravity',
  opencode: 'OpenCode', muse: 'Muse', kiro: 'Kiro', aider: 'Aider',
};
const PROVIDERS = Object.keys(LABELS);
const FIRST_USE = { claude: false, codex: true, cursor: true, agy: true, opencode: true, muse: true, kiro: true, aider: true };
const ALL_OFF = Object.fromEntries(PROVIDERS.map(provider => [provider, false]));
const SETTINGS_ROW = 'promptSuggestions.v1';
const SETTINGS_URL = '/api/prompt-suggestions/settings';
const LAUNCHER = '/srv/tools/launcher --profile small';

const realFetch = globalThis.fetch;
const silent = { log() {}, info() {}, warn() {}, error() {} };
const emptyPage = { data: [], page: { currentPage: 0, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false } };
const crewSettings = { enabled: false, revision: null, providers: [{ id: 'claude', efforts: ['high'] }], profiles: {}, example: {} };

let folder, backend, traffic, unexpected, onDirtyChange;

/** The small stand-in for the pipelines routes: what the agent list needs, over the real store. */
function agentRoutes(agents) {
  const router = express.Router();
  router.get('/api/pipelines/agents', (_req, res) => {
    const data = agents.list();
    res.json({ data, page: { currentPage: 0, size: 100, totalElements: data.length, totalPages: 1, hasNextPage: false } });
  });
  router.get('/api/pipelines/agents/:id', (req, res) => res.json(agents.get(req.params.id)));
  router.put('/api/pipelines/agents/:id', (req, res) => res.json(agents.update(req.params.id, req.body)));
  router.delete('/api/pipelines/agents/:id', (req, res) => { agents.remove(req.params.id); res.sendStatus(204); });
  router.get(['/api/pipelines/agent-reliability', '/api/evals/qualifications'], (_req, res) => res.json(emptyPage));
  router.get('/api/crew-settings', (_req, res) => res.json(crewSettings));
  router.get('/api/crew-settings/models', (_req, res) => res.json(emptyPage));
  return router;
}

/** Opens the database file and serves it, as a start of the backend does. */
async function boot() {
  const db = new Database(join(folder, 'codedeck.db'));
  db.exec('CREATE TABLE IF NOT EXISTS configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const agents = createAgentStore(db);
  const store = createSuggestionSettingsStore(db, { agentStore: agents });
  const app = express();
  app.use(createPromptSuggestionsRouter({ store, logger: silent }));
  app.use(express.json());
  app.use(createConfigRouter({ db }));
  app.use(agentRoutes(agents));
  app.use((req, res) => { unexpected.push(`${req.method} ${req.originalUrl}`); res.status(404).json({ error: 'not found' }); });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  backend = { db, agents, store, server, origin: `http://127.0.0.1:${server.address().port}` };
}
async function stop() {
  const { server, db } = backend;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
  db.close();
}

/** The browser's fetch. jsdom's AbortSignal is not the one Node's fetch takes, so an abort is raced with it. */
async function forward(url, { signal, ...options } = {}) {
  signal?.throwIfAborted();
  const aborted = new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
  const response = await Promise.race([realFetch(new URL(url, backend.origin), options), aborted]);
  const body = await response.clone().json().catch(() => null);
  traffic.push({ method: options.method ?? 'GET', url, status: response.status, body });
  return response;
}

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'suggestion-flow-'));
  traffic = [];
  unexpected = [];
  onDirtyChange = vi.fn();
  vi.stubGlobal('fetch', vi.fn(forward));
  vi.stubGlobal('confirm', vi.fn(() => true));
  await boot();
});
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await stop();
  rmSync(folder, { recursive: true, force: true });
  expect(unexpected).toEqual([]);
});

const agent = (name, launchCommand) => backend.agents.create({ name, launchCommand, resetCommand: '/clear' });
const saved = () => {
  const row = backend.db.prepare('SELECT value FROM configs WHERE key = ?').get(SETTINGS_ROW);
  return row === undefined ? null : JSON.parse(row.value);
};
/** Settings as an earlier visit left them. */
const store = (agentId, enabled = FIRST_USE) => backend.store.saveSettings({ revision: saved()?.revision ?? 0, agentId, enabled });

const section = () => within(screen.getByRole('region', { name: 'Next prompt suggestions' }));
const advisor = () => section().getByLabelText('Suggestion advisor');
const destination = () => section().getByRole('group', { name: 'Suggestion destination' }).textContent;
const checkbox = provider => section().getByRole('checkbox', { name: `Suggest in ${LABELS[provider]} terminals` });
const switches = () => Object.fromEntries(PROVIDERS.map(provider => [provider, checkbox(provider).checked]));
const press = name => fireEvent.click(section().getByRole('button', { name }));
const fill = (label, value) => fireEvent.change(section().getByLabelText(label), { target: { value } });
const alerts = () => section().getAllByRole('alert').map(element => element.textContent).join(' ');

async function open() {
  const view = render(<ToastProvider><AgentSettings active onDirtyChange={onDirtyChange} /></ToastProvider>);
  await waitFor(() => advisor());
  return view;
}
/** Presses a save button once and returns the server's answer to that one PUT. */
async function save(button, url = SETTINGS_URL) {
  const puts = () => traffic.filter(entry => entry.method === 'PUT' && entry.url === url);
  const before = puts().length;
  press(button);
  await waitFor(() => expect(puts()).toHaveLength(before + 1));
  return puts().at(-1);
}
async function saveSettings() {
  const answer = await save('Save suggestion settings');
  expect(answer.status).toBe(200);
  await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
}
const saveBackground = id => save('Save background command', `/api/prompt-suggestions/agents/${id}/background`);

describe('Settings → Agents → Next prompt suggestions, over the real server parts', () => {
  it('starts with Claude off, the other seven on and no advisor, and stores nothing by looking', async () => {
    const all = [agent('Fast helper', 'command claude --model haiku'), agent('Editor helper', 'command agent'), agent('Own launcher', LAUNCHER)];
    await open();
    expect(switches()).toEqual(FIRST_USE);
    expect(advisor().value).toBe('');
    const options = [...advisor().options];
    expect(options[0].textContent).toBe('No advisor (suggestions off)');
    expect(options.slice(1).map(option => option.value).sort()).toEqual(all.map(one => one.id).sort());
    expect(options.filter(option => option.disabled)).toEqual([]);
    for (const { id } of all) {
      fill('Suggestion advisor', id);
      expect(advisor().value).toBe(id);
    }
    expect(saved()).toBeNull();
    expect(traffic.filter(entry => entry.method !== 'GET')).toEqual([]);
  });

  it('saves an advisor, shows it again after a reload, and changes it without touching the switches', async () => {
    const claude = agent('Fast helper', 'command claude --model haiku');
    const codex = agent('Second helper', 'command codex');
    const view = await open();
    fill('Suggestion advisor', claude.id);
    await waitFor(() => expect(destination()).toMatch(/Fast helper.*Claude Code.*haiku/));
    expect(screen.getByRole('region', { name: 'Next prompt suggestions' }).textContent)
      .toMatch(/only conversation text may be sent to the chosen agent's provider/is);
    fireEvent.click(checkbox('kiro'));
    expect(saved()).toBeNull();
    await saveSettings();
    const enabled = { ...FIRST_USE, kiro: false };
    expect(saved()).toEqual({ revision: 1, agentId: claude.id, enabled });
    // The toast is outside the section and says that it worked.
    expect(screen.getByText(/saved/i, { selector: 'div[style*="fixed"] span' })).toBeTruthy();

    view.unmount();
    await open();
    expect(advisor().value).toBe(claude.id);
    expect(switches()).toEqual(enabled);

    fill('Suggestion advisor', codex.id);
    await waitFor(() => expect(destination()).toMatch(/Second helper.*Codex.*CLI default/));
    expect(switches()).toEqual(enabled);
    await saveSettings();
    expect(saved()).toEqual({ revision: 2, agentId: codex.id, enabled });
  });

  it('changes one switch at a time', async () => {
    store(agent('Fast helper', 'command claude').id);
    await open();
    for (const provider of PROVIDERS) {
      const before = saved();
      fireEvent.click(checkbox(provider));
      await saveSettings();
      expect(saved()).toEqual({
        ...before, revision: before.revision + 1, enabled: { ...before.enabled, [provider]: !before.enabled[provider] },
      });
      expect(switches()).toEqual(saved().enabled);
    }
  });

  it('asks for a background command of a custom agent, never runs it, and wants a review after a rename', async () => {
    const custom = agent('Own launcher', LAUNCHER);
    const marker = join(folder, 'was-run');
    const executable = join(folder, 'advisor');
    writeFileSync(executable, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(executable, 0o755);
    await open();
    fill('Suggestion advisor', custom.id);
    const refused = await save('Save suggestion settings');
    expect(refused.status).toBe(409);
    await waitFor(() => expect(alerts()).toContain(refused.body.message));
    expect(destination()).toContain('Own launcher');
    // The reason is on the screen by itself, not only as the answer to a save.
    expect(destination()).toContain(refused.body.message);
    expect(saved()).toBeNull();
    expect(advisor().value).toBe(custom.id);

    fill('Background command mode', 'explicit');
    fill('Executable', executable);
    press('Add argument');
    fill('Argument 1', '--style');
    press('Add argument');
    fill('Argument 2', 'short and plain');
    expect((await saveBackground(custom.id)).status).toBe(200);
    expect(backend.store.background(custom.id)).toEqual({
      agentId: custom.id, agentRevision: 1, revision: 1, mode: 'explicit', executable, args: ['--style', 'short and plain'],
    });
    await waitFor(() => expect(destination()).toContain(executable));
    expect(destination()).not.toContain(refused.body.message);
    await saveSettings();
    expect(saved()).toEqual({ revision: 1, agentId: custom.id, enabled: FIRST_USE });
    expect(backend.agents.get(custom.id)).toEqual(custom);

    // The generic config routes neither show the command nor overwrite it.
    const row = `promptAdvisor.v1.${custom.id}`;
    const list = await realFetch(`${backend.origin}/api/config`).then(response => response.text());
    expect(list).toBe('{}');
    for (const key of [row, SETTINGS_ROW]) {
      const address = `${backend.origin}/api/config/${key}`;
      const answers = await Promise.all([
        realFetch(address), realFetch(address, { method: 'DELETE' }),
        realFetch(address, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"value":{}}' }),
      ]);
      expect(answers.map(response => response.status)).toEqual([403, 403, 403]);
      for (const answer of answers) expect(await answer.text()).not.toContain(executable);
    }

    fireEvent.click(screen.getByRole('button', { name: 'Edit agent Own launcher' }));
    fireEvent.change(screen.getByLabelText('Agent name'), { target: { value: 'Renamed launcher' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
    await waitFor(() => expect(destination()).toMatch(/Renamed launcher.*review/is));
    expect(advisor().value).toBe(custom.id);
    expect(advisor().selectedOptions[0].textContent).toContain('Renamed launcher');
    expect(saved()).toEqual({ revision: 1, agentId: custom.id, enabled: FIRST_USE });

    expect((await saveBackground(custom.id)).status).toBe(200);
    await waitFor(() => expect(destination()).not.toMatch(/review/i));
    expect(backend.store.background(custom.id)).toMatchObject({ agentRevision: 2, revision: 2, args: ['--style', 'short and plain'] });
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps the draft when the settings were saved elsewhere, and loads those when asked', async () => {
    const first = agent('Fast helper', 'command claude');
    const second = agent('Second helper', 'command codex');
    store(first.id);
    await open();
    fireEvent.click(checkbox('cursor'));
    const elsewhere = store(second.id, { ...FIRST_USE, aider: false });
    const refused = await save('Save suggestion settings');
    expect(refused.status).toBe(409);
    await waitFor(() => expect(alerts()).toContain(refused.body.message));
    expect(saved()).toEqual(elsewhere);
    expect([advisor().value, switches()]).toEqual([first.id, { ...FIRST_USE, cursor: false }]);

    // Offered once the screen has read again and found that it is a conflict.
    await waitFor(() => expect(section().getByRole('button', { name: 'Load saved settings' }).disabled).toBe(false));
    press('Load saved settings');
    await waitFor(() => expect(advisor().value).toBe(second.id));
    expect(switches()).toEqual(elsewhere.enabled);
    expect(section().queryByRole('alert')).toBeNull();
    fireEvent.click(checkbox('muse'));
    await saveSettings();
    expect(saved()).toEqual({ revision: 3, agentId: second.id, enabled: { ...elsewhere.enabled, muse: false } });
  });

  it('keeps every switch off after the backend started again', async () => {
    const { id } = agent('Fast helper', 'command claude');
    store(id);
    const view = await open();
    for (const provider of PROVIDERS) if (checkbox(provider).checked) fireEvent.click(checkbox(provider));
    await saveSettings();
    view.unmount();
    await stop();
    await boot();
    expect(saved()).toEqual({ revision: 2, agentId: id, enabled: ALL_OFF });
    await open();
    expect(switches()).toEqual(ALL_OFF);
    expect(advisor().value).toBe(id);
  });

  it('shows a deleted advisor as unavailable until the owner clears it', async () => {
    const removed = agent('Fast helper', 'command claude');
    agent('Second helper', 'command codex');
    store(removed.id);
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Delete agent Fast helper' }));
    await waitFor(() => expect(advisor().selectedOptions[0].textContent).toBe('Unavailable agent'));
    expect(saved()).toEqual({ revision: 1, agentId: removed.id, enabled: FIRST_USE });
    expect(destination()).toContain(describeAdvisor({ agent: null, background: null }).setup.message);
    // A new agent of the same name is another agent.
    agent('Fast helper', 'command claude');
    cleanup();
    await open();
    expect(advisor().selectedOptions[0].textContent).toBe('Unavailable agent');

    fill('Suggestion advisor', '');
    await saveSettings();
    expect(saved()).toEqual({ revision: 2, agentId: null, enabled: FIRST_USE });
    expect([...advisor().options].map(option => option.textContent)).not.toContain('Unavailable agent');
  });

  it('shows an error for a damaged row instead of the first-use settings', async () => {
    const { id } = agent('Fast helper', 'command claude');
    const good = store(id, { ...FIRST_USE, codex: false });
    const write = backend.db.prepare('UPDATE configs SET value = ? WHERE key = ?');
    const damaged = JSON.stringify({ ...good, enabled: { ...good.enabled, kiro: 'yes' } });
    write.run(damaged, SETTINGS_ROW);
    render(<ToastProvider><AgentSettings active onDirtyChange={onDirtyChange} /></ToastProvider>);
    await waitFor(() => expect(alerts()).toMatch(/\w/));
    expect(traffic.filter(entry => entry.url === SETTINGS_URL).at(-1).status).toBe(500);
    expect(section().queryAllByRole('checkbox')).toEqual([]);
    expect(section().queryByRole('button', { name: 'Save suggestion settings' })).toBeNull();
    expect(backend.db.prepare('SELECT value FROM configs WHERE key = ?').get(SETTINGS_ROW).value).toBe(damaged);

    write.run(JSON.stringify(good), SETTINGS_ROW);
    press('Retry');
    await waitFor(() => expect(switches()).toEqual(good.enabled));
    expect(advisor().value).toBe(id);
  });
});
