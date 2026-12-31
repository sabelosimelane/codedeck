// Run with Node 22, Playwright and Chrome: node client/e2e/terminal-driver.mjs
// The real App against the real driver service (routes, rules, engine and SQLite in memory). The
// terminals, the deciding agent and every other route are invented here, no program is started for
// them, and the browser reaches nothing but this file. DRIVER_SCREENSHOT=<prefix> saves pictures.
import { firstUseSettings } from '../../shared/prompt-suggestions.mjs';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import express from 'express';
import { chromium } from 'playwright-core';
import request from 'supertest';
import { agentScreen } from '../../server/__tests__/helpers/driver-screens.js';
import { createAgentStore } from '../../server/pipelines/agent-store.js';
import { createTerminalDriverService, mountPrivateAccess } from '../../server/terminal-driver/service.js';
import { classifyTerminalExecution } from '../../server/terminal-execution-classifier.js';

const started = Date.now();
const SPEED = 10; // The engine's clock against the wall: its five second look takes half a second.
const OBJECTIVE = 'Find why the parser test fails, fix it, and stop when the test passes.';
const DISCLOSURE = 'The selected provider receives your objective, earlier prompts and reasons, and redacted terminal text. Prompts go directly to this agent. Switch off before taking over. Records stay on this instance after the tab closes.';
const incarnation = number => `${String(number).padStart(8, '0')}-0000-4000-8000-000000000000`;

async function until(what, check, ms = 12_000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}. Last: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
    await new Promise(resolve => { setTimeout(resolve, 50); });
  }
}

// --- Terminals that exist only here ---
const terminals = new Map();
const typed = []; // What the driver sent: ['literal', session ID, text] and ['enter', session ID].
function addTerminal(sessionId, project, over = {}) {
  terminals.set(sessionId, {
    sessionId, project, incarnationId: incarnation(terminals.size + 1), paneId: `%${terminals.size + 1}`, command: 'codex',
    transcript: ['• The parser test fails on line 12.'], draft: null, working: false, ...over,
  });
}
addTerminal('demo-1', 'demo');
addTerminal('demo-2', 'demo');
addTerminal('demo-3', 'demo', { command: 'zsh' });
addTerminal('other-1', 'other');
const byPane = paneId => [...terminals.values()].find(terminal => terminal.paneId === paneId);
const agentAnswers = (sessionId, text) => { const terminal = terminals.get(sessionId); terminal.transcript.push(`• ${text}`); terminal.working = false; };
const screenOf = terminal => (terminal.command === 'zsh' ? { rows: ['demo %'], cursorRow: 0, cursorColumn: 7 } : agentScreen('codex', terminal));
const execution = terminal => classifyTerminalExecution({
  paneCurrentCommand: terminal.command, paneDead: '0', snapshotText: screenOf(terminal).rows.join('\n'), subagentPanes: [], quietSeconds: 0,
});
const runtime = {
  async readDriverPane(sessionId) {
    const terminal = terminals.get(sessionId);
    if (terminal === undefined) return null;
    const { rows, cursorRow, cursorColumn, width = 80 } = screenOf(terminal);
    return {
      incarnationId: terminal.incarnationId, paneId: terminal.paneId, dead: false, foregroundCommand: terminal.command, inMode: false, inputDisabled: false, cursorRow, cursorColumn,
      historyOmitted: false, capture: `${rows.join('\n')}\n`, screenRows: rows.length, screenColumns: width, styledScreen: rows.join('\n'), execution: execution(terminal),
    };
  },
  identifyDriverPanes: async ids => new Map(ids.map(id => {
    const terminal = terminals.get(id);
    return [id, terminal === undefined ? null : { incarnationId: terminal.incarnationId, paneId: terminal.paneId }];
  })),
  async typeDriverLiteral(paneId, line) {
    const terminal = byPane(paneId);
    typed.push(['literal', terminal.sessionId, line]);
    terminal.draft = (terminal.draft ?? '') + line;
    terminal.afterType?.();
  },
  async pressDriverEnter(paneId) {
    const terminal = byPane(paneId);
    typed.push(['enter', terminal.sessionId]);
    terminal.transcript.push(`• Asked: ${terminal.draft}`);
    terminal.draft = null;
    terminal.working = true;
  },
};

// --- The deciding agent: each question waits here until the journey answers it ---
const questions = [];
const client = {
  decide: (_settings, text, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { code: 'decision_cli', reason: 'stopped' })));
    questions.push({ text, answer: decision => resolve(typeof decision === 'string' ? decision : JSON.stringify(decision)) });
  }),
};
const nextQuestion = async () => { await until('a question to the driver agent', () => questions.length > 0); return questions.shift(); };

// --- The backend: the real driver service, and fixed answers for the rest of the App ---
const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
const agentStore = createAgentStore(db);
const agent = agentStore.create({ name: 'Reviewer', launchCommand: 'command codex --model gpt-6-sol', resetCommand: '/clear' });
agentStore.create({ name: 'Custom', launchCommand: './my-agent', resetCommand: '/clear' });
const faults = [];
const logger = { info() {}, warn() {}, error: (event, fields) => faults.push([event, fields]) };
const app = express();
const { http } = mountPrivateAccess(app, { access: { owner: 'owner@example.test', serveOrigin: 'https://deck.example.test' }, logger });
const service = createTerminalDriverService({
  db, http, logger, runtime, client, agentStore, runStore: { list: () => [] }, hostOf: () => 'local', onReleased() {},
  clock: { now: () => performance.now() * SPEED, setTimeout: (call, ms) => setTimeout(call, ms / SPEED), clearTimeout: timer => clearTimeout(timer) },
});
app.use(service.router);
service.start();
const stored = async (path) => (await request(app).get(path).set('Host', 'localhost:43001')).body;

const rows = data => ({ data, page: { currentPage: 0, size: 100, totalElements: data.length, totalPages: data.length ? 1 : 0, hasNextPage: false } });
const openedAt = new Date(started).toISOString();
const fixed = {
  '/api/projects': () => ['demo', 'other'].map(name => ({ name, path: `/srv/${name}`, repositories: [] })),
  '/api/sessions': () => [...terminals.values()].map(terminal => ({
    sessionId: terminal.sessionId, cwd: `/srv/${terminal.project}`, alive: true, host: 'local', worktreePath: null, startedAt: openedAt, lastOutputAt: openedAt,
    finished: false, statusMuted: false, ...service.projectStatus(terminal.sessionId)(terminal.incarnationId, execution(terminal)),
  })),
  '/api/pipelines/agents': () => rows(agentStore.list()),
  '/api/health': () => ({ terminalCreationAllowed: true }),
  '/api/config': () => ({}),
  '/api/system/resources': () => ({ cpu: { usage_percent: 9 }, memory: { usage_percent: 20 }, disk: { usage_percent: 30 } }),
  '/api/hosts': () => [],
  '/api/session-naming/titles': () => rows([{ sessionId: 'demo-2', title: 'Release notes' }]),
  '/api/prompt-suggestions/settings': firstUseSettings,
  '/api/session-naming/settings': () => ({ agentId: '', effort: null }),
  '/api/assistant/settings': () => ({ agentId: '', effort: null, fullPermissions: false }),
  '/api/pipelines/settings': () => ({
    setupAgentId: null, setupEffort: null, defaultBaseBranch: null, revision: 1,
    timeouts: { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 },
  }),
};
// What the rest of the App lists, all of it empty.
for (const path of [
  'tasks', 'terminal-waiting', 'agent-sessions', 'assistant/activity', 'evals/batches', 'evals/cases', 'pipelines/runs', 'pipelines/roles', 'pipelines/workflows', 'pipelines/builtin-workflows',
  'pipelines/templates', 'pipelines/step-presets', 'pipelines/teams', 'pipelines/improvements/performance',
]) fixed[`/api/${path}`] = () => rows([]);

// --- Nothing here may start a program: from now on every attempt fails and is remembered ---
const spawned = [];
function forbidPrograms() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const real = Object.fromEntries(names.map(name => [name, childProcess[name]]));
  for (const name of names) childProcess[name] = (...args) => { spawned.push([name, args[0]]); throw new Error(`The fixture must not start ${args[0]}`); };
  syncBuiltinESMExports();
  return () => { Object.assign(childProcess, real); syncBuiltinESMExports(); };
}

const bundle = await build({
  stdin: {
    contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import './src/styles/global.css';
      import { PerformanceProvider } from './src/components/pipelines/PerformanceSignals';
      import App from './src/App';
      createRoot(document.getElementById('root')).render(<PerformanceProvider><App /></PerformanceProvider>);`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'jsx',
  },
  bundle: true, outfile: 'test.js', write: false, jsx: 'automatic', loader: { '.svg': 'dataurl', '.png': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{"PROD":true,"DEV":false}' },
});
const assets = new Map(bundle.outputFiles.map(file => [`/${file.path.split('/').at(-1)}`, file.text]));

const browser = await chromium.launch({ channel: 'chrome', headless: true });
let allowPrograms = () => {};
try {
  allowPrograms = forbidPrograms();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6_000);
  const errors = [];
  const unknown = [];
  const outside = [];
  const keys = []; // What the owner's keyboard sent to a terminal: [session ID, text].
  const requests = []; // Driver requests: [method, path and query].
  let failDriverList = false;
  page.on('pageerror', error => errors.push(error.message));

  await page.routeWebSocket('**/*', socket => {
    const url = new URL(socket.url());
    if (url.hostname !== 'codedeck.test' || url.pathname !== '/ws/terminal') { outside.push(socket.url()); return; }
    const sessionId = url.searchParams.get('sessionId');
    const attachmentId = `viewer-${sessionId}`;
    const size = { cols: Number(url.searchParams.get('cols')), rows: Number(url.searchParams.get('rows')) };
    const send = message => socket.send(JSON.stringify(message));
    socket.onMessage(raw => {
      const message = JSON.parse(raw);
      if (message.type === 'resume') send({ type: 'replay', chunks: [], overflow: false, missedCount: 0 });
      if (message.type === 'claim_control') send({ type: 'control_state', requestId: message.requestId, controllerId: attachmentId, controlRevision: 1, cols: message.cols, rows: message.rows });
      if (message.type === 'input') { keys.push([sessionId, message.data]); service.ownerInput(sessionId, message.data); }
    });
    send({
      type: 'session', protocol: 2, attachmentId, controllerId: null, controlRevision: 0, ...size, sessionId, existing: true,
      incarnationId: terminals.get(sessionId).incarnationId, historyGuaranteed: true, lastSeq: 0,
    });
    send({ type: 'snapshot', data: `Terminal ${sessionId}\r\n`, lastSeq: 0, historyGuaranteed: true });
    send({ type: 'attachment_ready' });
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.hostname !== 'codedeck.test') { outside.push(url.href); return route.abort(); }
    if (url.pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/test.css"><div id="root"></div><script src="/test.js"></script>' });
    }
    if (assets.has(url.pathname)) return route.fulfill({ contentType: url.pathname.endsWith('css') ? 'text/css' : 'text/javascript', body: assets.get(url.pathname) });
    if (url.pathname.startsWith('/api/terminal-driver')) {
      requests.push([method, url.pathname + url.search]);
      if (failDriverList && url.searchParams.get('state') === 'driving') return route.abort('connectionrefused');
      const pending = request(app)[method.toLowerCase()](url.pathname + url.search).set('Host', 'localhost:43001');
      const preference = route.request().headers()['x-driver-question-seq'];
      if (preference !== undefined) pending.set('X-Driver-Question-Seq', preference);
      const answer = await (route.request().postData() === null ? pending : pending.set('Content-Type', 'application/json').send(route.request().postData()));
      const { 'content-length': _length, 'transfer-encoding': _encoding, connection: _connection, ...headers } = answer.headers;
      return route.fulfill({ status: answer.status, headers, body: answer.text });
    }
    if (url.pathname === '/favicon.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    if (method === 'GET' && fixed[url.pathname]) return route.fulfill({ json: fixed[url.pathname]() });
    if (url.pathname.startsWith('/api/config/')) return route.fulfill({ json: {} });
    unknown.push(`${method} ${url.pathname}`);
    return route.fulfill({ status: 404, json: { error: 'Not in this fixture' } });
  });

  const picture = async name => { if (process.env.DRIVER_SCREENSHOT) await page.screenshot({ path: `${process.env.DRIVER_SCREENSHOT}${name}.png` }); };
  const driver = sessionId => page.locator(`[data-testid="terminal-pane-card"][data-session-id="${sessionId}"] .driver-button`);
  const tab = sessionId => page.locator(`[data-testid="terminal-tab"][data-session-id="${sessionId}"]`);
  const startDialog = page.getByRole('dialog', { name: 'Drive this terminal' });
  const panel = page.getByRole('dialog', { name: /^Driver —/ });
  const state = panel.getByTestId('driver-state');
  const toast = text => page.getByText(text, { exact: true });
  const openProject = name => page.locator('.project-row').getByText(name, { exact: true }).click();
  const focused = expression => page.evaluate(expression);
  const focusedPane = () => focused(() => document.activeElement?.closest('[data-testid="terminal-pane-card"]')?.dataset.sessionId ?? null);
  const step = text => console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${text}`);

  // Two panes side by side, a shell in a second tab, and one terminal in another project.
  await page.addInitScript(() => {
    if (localStorage.getItem('codedeck-layout-demo') !== null) return;
    localStorage.setItem('codedeck-layout-demo', JSON.stringify({ activeTabId: 't1', tabs: [
      { id: 't1', label: 'demo-1', panes: [{ id: 'p1', sessionId: 'demo-1', widthFraction: 0.5 }, { id: 'p2', sessionId: 'demo-2', widthFraction: 0.5 }] },
      { id: 't2', label: 'demo-3', panes: [{ id: 'p3', sessionId: 'demo-3', widthFraction: 1 }] },
    ] }));
  });
  await page.goto('https://codedeck.test/');
  await openProject('demo');
  await driver('demo-1').waitFor();
  assert.equal(await driver('demo-2').getAttribute('aria-label'), 'Driver for demo-2');

  // Settings: refuse a bad limit, revert, save.
  await page.locator('[title="Settings"]').click();
  const defaultAgent = page.getByRole('combobox', { name: 'Default driver agent' });
  await until('the settings to load', () => defaultAgent.isEnabled());
  assert.deepEqual(await defaultAgent.locator('option').allTextContents(), ['No default agent', 'Reviewer — Codex · gpt-6-sol']);
  const limit = page.getByRole('spinbutton', { name: 'Prompt limit' });
  await limit.fill('51');
  await page.getByText('Use a whole number 1–50').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Revert', exact: true }).click();
  assert.equal(await limit.inputValue(), '15');
  await defaultAgent.selectOption(agent.id);
  await page.getByRole('combobox', { name: 'Default driver effort' }).selectOption('high');
  await limit.fill('3');
  await limit.scrollIntoViewIfNeeded();
  await picture('settings');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await toast('Driver settings saved').waitFor();
  assert.deepEqual(await stored('/api/terminal-driver-settings'), { agentId: agent.id, effort: 'high', promptCap: 3 });
  await page.getByRole('button', { name: 'Close settings' }).click();
  await defaultAgent.waitFor({ state: 'hidden' });
  step('settings: refused, reverted and saved');

  // Keyboard only: open, stay inside, leave with Escape, and the terminal has the keyboard again.
  await driver('demo-1').focus();
  await page.keyboard.press('Enter');
  await startDialog.waitFor();
  await startDialog.getByText('Stops after 3 prompts.').waitFor();
  await startDialog.getByText(DISCLOSURE).waitFor();
  assert.equal(await focused(() => document.activeElement.getAttribute('aria-label')), 'Objective');
  for (let press = 0; press < 12; press += 1) {
    await page.keyboard.press(press < 8 ? 'Tab' : 'Shift+Tab');
    assert.equal(await focused(() => document.activeElement.closest('[role="dialog"]') !== null), true, 'Tab left the dialog');
  }
  await page.keyboard.press('Escape');
  await startDialog.waitFor({ state: 'hidden' });
  await until('the focus to return to the terminal', async () => await focusedPane() === 'demo-1');
  await page.keyboard.type('z');
  await until('the key to reach the terminal', () => keys.some(([id, data]) => id === 'demo-1' && data === 'z'));
  const keysBefore = keys.length;

  await driver('demo-1').focus();
  await page.keyboard.press('Enter');
  await startDialog.getByText('Stops after 3 prompts.').waitFor();
  await page.keyboard.type(OBJECTIVE);
  await startDialog.getByText(`${OBJECTIVE.length} / 2,000`).waitFor();
  await picture('start');
  await until('the keyboard to reach Start', async () => {
    if (await focused(() => document.activeElement.textContent) === 'Start driver') return true;
    await page.keyboard.press('Tab');
    return false;
  });
  await page.keyboard.press('Enter');
  await toast('Driver on').waitFor();
  await until('the count', async () => await driver('demo-1').textContent() === '0/3');
  assert.equal(await driver('demo-1').getAttribute('aria-label'), 'Driver for demo-1: on, 0 of 3 prompts');
  await tab('demo-1').getByTestId('terminal-tab-driver').waitFor();
  assert.equal(await tab('demo-3').getByTestId('terminal-tab-driver').count(), 0);
  assert.equal(await driver('demo-2').textContent(), '');
  // The sidebar says so too: on the terminal's row, and on its project.
  const sidebarMark = sessionId => page.getByTestId(`sidebar-session-driver-${sessionId}`);
  assert.equal(await sidebarMark('demo-1').getAttribute('title'), 'Driver on: 0 of 3 prompts');
  assert.equal(await sidebarMark('demo-2').count(), 0);
  assert.equal(await page.getByTestId('project-driving-demo').getAttribute('title'), 'Driver on in 1 terminal');
  assert.equal(await page.getByTestId('project-driving-other').count(), 0);
  await picture('sidebar');
  assert.equal(keys.length, keysBefore, 'keys typed in the dialog reached a terminal');
  step('started with the keyboard, in one of two panes');

  // One turn: the question holds the objective, the answer goes to that pane alone, the count follows.
  const first = await nextQuestion();
  assert.ok(first.text.includes(OBJECTIVE));
  await driver('demo-1').click();
  await until('the deciding state', async () => await state.textContent() === 'Driving: deciding');
  first.answer({ action: 'prompt', prompt: 'What does line 12 expect?', reason: 'The cause is not known yet' });
  await until('the wait for the agent', async () => await state.textContent() === 'Driving: waiting for the agent' && await panel.getByRole('listitem').count() === 1);
  await panel.getByText('1 of 3 prompts').waitFor();
  await until('the count in the sidebar', async () => await sidebarMark('demo-1').textContent() === '1/3');
  assert.deepEqual(typed, [['literal', 'demo-1', 'What does line 12 expect?'], ['enter', 'demo-1']]);
  step('first prompt sent');

  // Ask the driver about the session while its agent works: answered from the record and the screen, and nothing is typed.
  const ask = panel.getByRole('textbox', { name: 'Ask the driver' });
  const keysBeforeChat = keys.length;
  await panel.getByRole('radio', { name: 'Chat' }).click();
  await ask.click();
  await page.keyboard.type('Are we going in the right direction?');
  await page.keyboard.press('Enter');
  const chat = await nextQuestion();
  for (const part of [OBJECTIVE, 'What does line 12 expect?', 'Are we going in the right direction?', 'The parser test fails on line 12.']) assert.ok(chat.text.includes(part), `the chat was not told: ${part}`);
  await panel.getByText('Reviewer is looking at the session…').waitFor();
  assert.equal(await ask.isDisabled(), true, 'a second question could be typed before the answer');
  assert.equal(await panel.getByRole('button', { name: 'Asking…' }).isDisabled(), true);
  await picture('chat-waiting');
  assert.equal(await state.textContent(), 'Driving: waiting for the agent');
  chat.answer('Yes, so far. The cause is **not proven** yet.\n\n- Turn 1 asked what line 12 expects, and the answer is still open.\n- Nothing on the screen shows a passing test.');
  await panel.getByText('not proven').waitFor();
  await until('the chat to settle', () => panel.evaluate(element => element.closest('.ui-overlay').getAnimations({ subtree: true }).every(animation => animation.playState !== 'running')));
  await picture('chat');
  assert.equal(await ask.inputValue(), '');
  assert.equal(await ask.evaluate(element => element === document.activeElement), true, 'the question did not get the focus back');
  assert.equal(keys.length, keysBeforeChat, 'the chat reached a terminal');
  assert.equal(typed.length, 2);
  await panel.getByRole('radio', { name: 'Record' }).click();
  assert.equal(await panel.getByRole('listitem').count(), 1);
  step('asked the driver about the session');

  // Switch off while the agent decides: its late answer is typed nowhere.
  agentAnswers('demo-1', 'It expects a comma.');
  const late = await nextQuestion();
  assert.ok(late.text.includes('What does line 12 expect?'));
  await until('the second decision', async () => await state.textContent() === 'Driving: deciding');
  await picture('panel');
  await panel.getByRole('button', { name: 'Switch off' }).click();
  await until('the stop', async () => await state.textContent() === 'Stopped: Switched off');
  await toast('Driver off').waitFor();
  late.answer({ action: 'prompt', prompt: 'Too late', reason: 'It came after the stop' });
  await until('the count to go', async () => await driver('demo-1').textContent() === '');
  assert.equal(typed.length, 2);
  assert.equal(await tab('demo-1').getByTestId('terminal-tab-driver').count(), 0);
  assert.equal(await sidebarMark('demo-1').count(), 0);
  assert.equal(await page.getByTestId('project-driving-demo').count(), 0);
  step('switched off during a decision');

  // Drive again from the record, to the end state, from another project.
  await panel.getByRole('button', { name: 'Drive again' }).click();
  await startDialog.getByText('Stops after 3 prompts.').waitFor();
  assert.equal(await startDialog.getByRole('textbox', { name: 'Objective' }).inputValue(), OBJECTIVE);
  assert.equal(await startDialog.getByRole('combobox', { name: 'Driver agent' }).inputValue(), agent.id);
  await startDialog.getByRole('button', { name: 'Start driver' }).click();
  await until('the new count', async () => await driver('demo-1').textContent() === '0/3');
  const second = await nextQuestion();
  await until('the page to know the driver', () => requests.filter(([, path]) => path.includes('state=driving')).length > 0);
  await openProject('other');
  await driver('other-1').waitFor();
  second.answer({ action: 'done', message: 'The test passes.', reason: 'The run is green' });
  await toast('Driver finished: demo-1').waitFor();
  assert.equal(await page.getByText(/^Driver (needs you|stopped)/).count(), 0);
  assert.equal(typed.length, 2);
  step('driven again, and finished while another project was open');

  // A cold page: the stopped record opens, and nothing old is announced.
  await page.reload();
  await openProject('demo');
  await driver('demo-1').click();
  await panel.waitFor();
  assert.equal(await state.textContent(), 'Stopped: End state reached');
  assert.equal(await panel.getByTestId('driver-message').textContent(), 'The test passes.');
  await picture('closed');
  assert.equal(await page.getByText(/^Driver (finished|needs you|stopped|off)/).count(), 0);
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'hidden' });

  // The same name, another terminal: nothing of the old one is offered.
  terminals.get('demo-1').incarnationId = incarnation(91);
  await driver('demo-1').click();
  await startDialog.waitFor();
  assert.equal(await startDialog.getByRole('textbox', { name: 'Objective' }).inputValue(), '');
  await startDialog.getByRole('button', { name: 'Cancel' }).click();
  step('cold history, then a reused name');

  // A maximized pane, and a driver that needs its owner.
  await page.getByRole('button', { name: 'Maximize terminal demo-2' }).click();
  await driver('demo-2').click();
  await startDialog.getByText('Stops after 3 prompts.').waitFor();
  await startDialog.getByRole('textbox', { name: 'Objective' }).fill('Prepare the deploy');
  await startDialog.getByRole('button', { name: 'Start driver' }).click();
  await until('the count in the maximized pane', async () => await driver('demo-2').textContent() === '0/3');
  const third = await nextQuestion();

  // Polling fails for a while: the page says so, keeps what it knew, and recovers.
  failDriverList = true;
  await page.getByText('Driver status may be out of date: Server unreachable').waitFor({ state: 'attached' });
  assert.equal(await driver('demo-2').textContent(), '0/3');
  failDriverList = false;
  await page.getByText(/^Driver status may be out of date/).waitFor({ state: 'detached' });
  third.answer({ action: 'ask_owner', message: 'Approve the deploy?', reason: 'Version 4 will replace the live release.', recommendation: 'Wait for the final health check before deploying.' });
  await toast('Driver needs you: Release notes').waitFor();
  const alert = page.getByRole('alert').filter({ hasText: 'Driver needs you: Release notes' });
  assert.match(await alert.textContent(), /Approve the deploy\?[\s\S]*Why it matters[\s\S]*replace the live release[\s\S]*Recommendation[\s\S]*Wait for the final health check/);
  await picture('decision-alert');
  const beforeOpening = keys.length;
  await alert.getByRole('button', { name: 'Open terminal' }).click();
  await alert.waitFor({ state: 'detached' });
  assert.equal(await toast('This terminal is no longer available in the workspace.').count(), 0);
  assert.equal(keys.length, beforeOpening, 'opening a question sent input');
  await until('the pane to say so', async () => await driver('demo-2').textContent() === 'Needs you');
  assert.equal(await driver('demo-2').getAttribute('aria-label'), 'Driver for demo-2: needs you, 0 of 3 prompts');
  await driver('demo-2').click();
  await panel.getByRole('button', { name: 'Answer in terminal' }).waitFor();
  assert.equal(await state.textContent(), 'Needs you');
  assert.ok(await panel.getByText('Wait for the final health check before deploying.').isVisible());
  assert.equal(await panel.getByTestId('driver-message').textContent(), 'Approve the deploy?');
  assert.equal(await panel.getByRole('button', { name: 'Switch off' }).count(), 1);
  // Above the maximized pane, not only somewhere in the page.
  await until('the panel to be on top', () => panel.evaluate(element => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2)) && element.getAnimations({ subtree: true }).every(({ playState }) => playState !== 'running');
  }));
  await picture('blocked-panel');
  await panel.getByRole('button', { name: 'Answer in terminal' }).click();
  await panel.waitFor({ state: 'hidden' });
  assert.equal(keys.length, beforeOpening, 'reviewing an approval sent input');
  await page.getByRole('button', { name: 'Restore terminal demo-2' }).click();

  // It stays on and amber everywhere, long after the toast, so that its terminal can be found.
  const colour = locator => locator.evaluate(element => getComputedStyle(element).color);
  const theme = name => focused(`(() => { const probe = document.body.appendChild(document.createElement('i')); probe.style.color = 'var(--${name})'; const { color } = getComputedStyle(probe); probe.remove(); return color; })()`);
  const amber = await theme('warning');
  assert.notEqual(amber, await theme('accent'));
  await page.getByText('Driver needs you: Release notes', { exact: true }).waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(await sidebarMark('demo-2').textContent(), '!');
  const projectMark = page.getByTestId('project-driving-demo');
  for (const mark of [driver('demo-2'), tab('demo-1').getByTestId('terminal-tab-driver'), sidebarMark('demo-2'), projectMark]) assert.equal(await colour(mark), amber);
  assert.equal(await projectMark.getAttribute('title'), 'Driver needs your decision');
  await picture('blocked');
  await openProject('other');
  await driver('other-1').waitFor();
  assert.deepEqual([await projectMark.getAttribute('title'), await colour(projectMark)], ['Driver needs your decision', amber]);
  await picture('blocked-from-another-project');
  await openProject('demo');
  assert.equal(questions.length, 0, 'a blocked driver asked its agent');
  step('maximized pane, failed polls and a driver that stays on, blocked');

  // Its agent works by itself for a while. Nobody answered, so the question stands.
  terminals.get('demo-2').working = true;
  await new Promise(resolve => { setTimeout(resolve, 1_500); });
  terminals.get('demo-2').working = false;
  assert.equal(await driver('demo-2').textContent(), 'Needs you');

  // The owner answers in the terminal, and the driver goes on.
  await page.locator('[data-testid="terminal-pane-card"][data-session-id="demo-2"] .xterm-helper-textarea').focus();
  await page.keyboard.type('Yes');
  await page.keyboard.press('Enter');
  await until('the answer to reach the terminal', () => keys.filter(([id]) => id === 'demo-2').map(([, data]) => data).join('').endsWith('Yes\r'));
  terminals.get('demo-2').working = true;
  await until('the driver to go on', async () => await driver('demo-2').textContent() === '0/3');
  assert.equal(await sidebarMark('demo-2').getAttribute('title'), 'Driver on: 0 of 3 prompts');
  // The text changes at once, the colour fades.
  await until('the amber to go', async () => await colour(driver('demo-2')) !== amber);
  agentAnswers('demo-2', 'Deployed version 4.');
  const fourth = await nextQuestion();
  assert.ok(fourth.text.includes('Approve the deploy?') && fourth.text.includes('Deployed version 4.'));
  await driver('demo-2').click();
  await panel.getByText('Asked you').waitFor();
  await page.keyboard.press('Escape');
  await openProject('other');
  await driver('other-1').waitFor();
  fourth.answer({ action: 'ask_owner', message: 'Publish the release notes?', reason: 'Customers will receive them.', recommendation: 'Keep them local until reviewed.' });
  const composer = alert.getByRole('textbox', { name: 'Your reply' });
  await composer.waitFor();
  const beforeReply = keys.length;
  await composer.fill('No, keep them local.');
  await picture('reply');
  await alert.getByRole('button', { name: 'Send reply' }).click();
  await toast('Reply sent to driver').waitFor();
  await alert.waitFor({ state: 'detached' });
  const fifth = await nextQuestion();
  const packet = JSON.parse(fifth.text.split('\n').at(-1));
  assert.equal(packet.turns[0].ownerReply, undefined);
  assert.equal(packet.turns[1].ownerReply, 'No, keep them local.');
  assert.equal(packet.promptsLeft, 3);
  assert.equal(keys.length, beforeReply, 'a reply to the driver leaked to a terminal');
  assert.ok(await driver('other-1').isVisible());
  await openProject('demo');
  await driver('demo-2').click();
  fifth.answer({ action: 'done', message: 'Version 4 is deployed. Notes stayed local.', reason: 'The terminal shows it' });
  await until('the end', async () => await state.textContent() === 'Stopped: End state reached');
  assert.equal(await panel.getByRole('listitem').count(), 3);
  await picture('answered');
  await page.keyboard.press('Escape');
  step('answered in the terminal and then from another project’s notification, went on and finished');

  // A change above the new draft stops Enter. Reviewing it must only return focus.
  await driver('demo-2').click();
  await panel.getByRole('button', { name: 'Drive again' }).click();
  await startDialog.getByText('Stops after 3 prompts.').waitFor();
  await startDialog.getByRole('textbox', { name: 'Objective' }).fill('Check the release notes.');
  await startDialog.getByRole('button', { name: 'Start driver' }).click();
  const review = await nextQuestion();
  const proposed = 'Compare the release notes with the latest build.';
  terminals.get('demo-2').afterType = () => agentAnswers('demo-2', 'A new build is available.');
  review.answer({ action: 'prompt', prompt: proposed, reason: 'The release notes need checking' });
  await until('a draft that needs review', async () => await driver('demo-2').textContent() === 'Delivery issue');
  await toast('Driver delivery issue: Release notes').waitFor();
  assert.equal(await toast('Driver needs you: Release notes').count(), 0);
  const keysBeforeReview = keys.length;
  await openProject('other');
  await driver('other-1').waitFor();
  const issue = page.getByRole('alert').filter({ hasText: 'Driver delivery issue: Release notes' });
  await issue.getByRole('button', { name: 'Open terminal' }).click();
  await driver('demo-2').waitFor({ state: 'visible' });
  assert.equal(await driver('demo-2').textContent(), 'Delivery issue');
  await driver('demo-2').click();
  await panel.waitFor();
  const draft = panel.getByRole('region', { name: 'Prompt from turn 1' });
  assert.ok(await draft.getByText(proposed, { exact: true }).isVisible(), 'Missing the prompt to review');
  assert.ok(await panel.getByText(/press Enter once/i).isVisible(), 'Missing guidance for the unsent prompt');
  assert.match(await panel.getByTestId('driver-message').textContent(), /text above the input changed/);
  await until('the review panel to settle', () => panel.evaluate(element => element.closest('.ui-overlay').getAnimations({ subtree: true }).every(animation => animation.playState !== 'running')));
  await picture('review-prompt');
  await panel.getByRole('button', { name: 'Review in terminal' }).click();
  await panel.waitFor({ state: 'hidden' });
  await until('review to focus the right pane', async () => await focusedPane() === 'demo-2');
  assert.equal(keys.length, keysBeforeReview, 'review sent terminal input');
  assert.equal(terminals.get('demo-2').draft, proposed);
  assert.equal(await driver('demo-2').textContent(), 'Delivery issue');
  step('reviewed a draft in its own terminal without sending it');

  // A shell is refused, and what was written stays.
  await tab('demo-3').click();
  await driver('demo-3').click();
  await startDialog.getByText('Stops after 3 prompts.').waitFor();
  await startDialog.getByRole('textbox', { name: 'Objective' }).fill('Drive a shell');
  const posts = requests.filter(([method]) => method === 'POST').length;
  await startDialog.getByRole('button', { name: 'Start driver' }).click();
  await startDialog.getByRole('alert').waitFor();
  const refusal = await startDialog.getByRole('alert').textContent();
  assert.match(refusal, /agent/i);
  assert.equal(await startDialog.getByRole('textbox', { name: 'Objective' }).inputValue(), 'Drive a shell');
  assert.equal(requests.filter(([method]) => method === 'POST').length, posts + 1, 'a refused Start was sent again');
  step(`a shell is refused: ${refusal}`);

  // For good measure, over everything that happened.
  const { data: drivers } = await stored('/api/terminal-drivers?size=100');
  assert.deepEqual(drivers.map(row => [row.sessionId, row.stopReason, row.promptsSent]), [['demo-2', null, 1], ['demo-2', 'end_state_reached', 0], ['demo-1', 'end_state_reached', 0], ['demo-1', 'owner', 1]]);
  assert.deepEqual(typed, [['literal', 'demo-1', 'What does line 12 expect?'], ['enter', 'demo-1'], ['literal', 'demo-2', proposed]]);
  assert.deepEqual({ errors, outside, unknown, spawned, faults, unanswered: questions.length }, { errors: [], outside: [], unknown: [], spawned: [], faults: [], unanswered: 0 });
  console.log(`Terminal driver journey passed in Chrome in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} finally {
  allowPrograms();
  await browser.close();
  await service.close();
  db.close();
}
