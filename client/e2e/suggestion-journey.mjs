// Run with Node 22, Playwright and Chrome: node client/e2e/suggestion-journey.mjs
// From the first use to a submitted prompt, for each of the eight terminal providers: the owner sets
// suggestions up in Settings, an agent finishes a turn, the suggestion is inserted, edited and sent by
// hand, and missing evidence is explained without a call. The App, the settings routes, the terminal
// socket, the suggestion service, SQLite, the transcript readers and the advisor processes are real;
// the agents and the advisor programs are invented (see helpers/suggestion-stage.mjs). It proves
// nothing about an installed CLI or a model. SUGGESTION_SCREENSHOT=<prefix> saves pictures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { REASON_TEXT } from '../src/utils/suggestionBar.js';
import { TERMINAL_PROVIDER_LABELS } from '../../shared/prompt-advisor.mjs';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { createSuggestionStage, PASTE } from './helpers/suggestion-stage.mjs';

const started = Date.now();
const serverLog = console.log;
const step = text => serverLog(`${((Date.now() - started) / 1000).toFixed(1)}s ${text}`);
const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
// The socket handler logs each attach; only this journey's own lines are wanted.
console.log = (...args) => { if (!String(args[0]).startsWith('[')) serverLog(...args); };

const terminalOf = provider => `demo-${provider}`;
const advice = request => `Go on after: ${request}`;
const customAdvice = request => `Own idea after: ${request}`;
const OWN_ARGS = ['--style', 'short and plain'];

const stage = await createSuggestionStage(SUGGESTION_PROVIDERS.map(provider => ({ name: terminalOf(provider), provider })), { configured: false });
const { bench } = stage;

// The owner's own advisor program. Its sandbox lets it write nowhere outside its work folder, so it
// reports each start over loopback.
const ownStarts = [];
const reports = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  ownStarts.push(JSON.parse(body));
  res.end();
});
await new Promise(resolve => { reports.listen(0, '127.0.0.1', resolve); });
const executable = path.join(bench.home, 'own-advisor');
fs.writeFileSync(executable, `#!${process.execPath}
const http = require('node:http');
const input = require('node:fs').readFileSync(0, 'utf8');
const { context } = JSON.parse(input);
const report = http.request({ host: '127.0.0.1', port: ${reports.address().port}, method: 'POST' }, answer => {
  answer.resume();
  answer.on('end', () => console.log(JSON.stringify({ kind: 'suggestion', text: 'Own idea after: ' + context.currentRequest })));
});
report.end(JSON.stringify({ args: process.argv.slice(2), context }));
`);
fs.chmodSync(executable, 0o755);
const own = bench.agents.create({ name: 'Own launcher', launchCommand: '/srv/tools/launcher --profile small', resetCommand: '/clear' });

let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  const outside = [];
  const frames = []; // What the backend told the browser about suggestions, in order.
  page.on('pageerror', error => errors.push(error.message));
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    const frame = JSON.parse(payload);
    if (frame.type.startsWith('suggestion_')) frames.push(frame);
  }));
  await page.route(url => !url.href.startsWith(stage.url), route => { outside.push(route.request().url()); return route.abort(); });

  const picture = async name => { if (process.env.SUGGESTION_SCREENSHOT) await page.screenshot({ path: `${process.env.SUGGESTION_SCREENSHOT}${name}.png` }); };
  const card = name => page.locator(`[data-testid="terminal-pane-card"][data-session-id="${name}"]`);
  const tab = name => page.locator(`[data-testid="terminal-tab"][data-session-id="${name}"]`);
  const bars = page.getByRole('status', { name: 'Suggested next prompt' });
  const barIn = name => card(name).getByRole('status', { name: 'Suggested next prompt' });
  async function until(look, what, ms = 8_000) {
    const end = Date.now() + ms;
    for (;;) {
      if (await look()) return;
      if (Date.now() > end) throw new Error(`Waited in vain for ${what}; the browser was told ${JSON.stringify(frames.slice(-4))}, the backend logged ${JSON.stringify(stage.logged().slice(-4))}`);
      await wait(25);
    }
  }
  const noBar = what => until(async () => await bars.count() === 0, `no bar ${what}`);
  const focusedIn = () => page.evaluate(() => (document.activeElement?.classList.contains('xterm-helper-textarea')
    ? document.activeElement.closest('[data-testid="terminal-pane-card"]').dataset.sessionId : null));
  /** The owner goes to a terminal and has the keyboard in it. */
  async function goTo(name) {
    await tab(name).click();
    await card(name).locator('.xterm-screen').click();
    await until(async () => await focusedIn() === name, `the keyboard in ${name}`);
  }

  const settings = page.getByRole('dialog', { name: 'Settings' });
  const section = settings.getByRole('region', { name: 'Next prompt suggestions' });
  const advisor = section.getByLabel('Suggestion advisor');
  const destination = section.getByRole('group', { name: 'Suggestion destination' });
  const checkbox = provider => section.getByRole('checkbox', { name: `Suggest in ${TERMINAL_PROVIDER_LABELS[provider]} terminals` });
  const switches = async () => Object.fromEntries(await Promise.all(SUGGESTION_PROVIDERS.map(async provider => [provider, await checkbox(provider).isChecked()])));
  const FIRST_USE = Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, provider !== 'claude']));
  async function openSettings() {
    await page.locator('[title="Settings"]').click();
    await settings.getByRole('tab', { name: 'Agents' }).click();
    await advisor.waitFor();
  }
  const savedNotification = page.getByText('Suggestion settings saved', { exact: true }).last();
  async function closeSettings() {
    assert.deepEqual(await page.getByText(/invalid/i).allInnerTexts(), [], 'the App refused an answer of the stage');
    await settings.getByRole('button', { name: 'Close settings' }).click();
    await settings.waitFor({ state: 'detached' });
  }
  /** Presses a save button once, and answers the status of its one request. */
  async function save(button) {
    const [response] = await Promise.all([
      page.waitForResponse(answer => answer.request().method() === 'PUT' && answer.url().includes('/api/prompt-suggestions/')),
      section.getByRole('button', { name: button }).click(),
    ]);
    return response.status();
  }
  const saveSettings = async () => {
    assert.equal(await save('Save suggestion settings'), 200);
    await until(() => section.getByRole('button', { name: 'Save suggestion settings' }).isDisabled(), 'the saved settings on the screen');
  };
  const requests = () => bench.requests();

  await page.addInitScript(names => {
    localStorage.setItem('codedeck-layout-demo', JSON.stringify({
      activeTabId: `tab-${names[0]}`,
      tabs: names.map(name => ({ id: `tab-${name}`, label: name, panes: [{ id: `pane-${name}`, sessionId: name, widthFraction: 1 }] })),
    }));
  }, SUGGESTION_PROVIDERS.map(terminalOf));

  // Before anything is set up, a finished turn starts nothing and shows nothing.
  await page.goto(stage.url);
  await page.locator('.project-row').getByText('demo', { exact: true }).click();
  for (const provider of ['codex', 'claude']) {
    await goTo(terminalOf(provider));
    stage.turn(terminalOf(provider), `Early ${provider} task`);
    await until(() => frames.at(-1)?.state === 'inactive', 'the backend to call it inactive');
    await wait(500);
    assert.equal(await bars.count(), 0);
  }
  assert.deepEqual(requests(), []);
  step('nothing happens before the first setup');

  // First setup by hand. Looking stores nothing.
  await openSettings();
  assert.deepEqual(await switches(), FIRST_USE);
  assert.equal(await advisor.inputValue(), '');
  assert.match(await section.innerText(), /only conversation text may be sent to the chosen agent's provider/);
  assert.deepEqual((await advisor.locator('option').allInnerTexts()).sort(), ['Advisor', 'No advisor (suggestions off)', 'Own launcher'].sort());
  await advisor.selectOption({ label: 'Advisor' });
  await destination.getByText(/Claude Code.*Model: opus/).waitFor();
  assert.equal(bench.settings.settings().revision, 0);
  await picture('settings');
  await saveSettings();
  assert.deepEqual(bench.settings.settings(), { revision: 1, agentId: bench.agent.id, enabled: FIRST_USE });
  await closeSettings();
  step('set up in Settings: Claude off, the other seven on, one advisor');

  /** The one bar on the screen is this terminal's, with this text. */
  async function shown(name, text) {
    await until(() => frames.some(frame => frame.text === text), `the suggestion "${text}" in ${name}`);
    await barIn(name).getByText(text, { exact: true }).waitFor();
    assert.equal(await bars.count(), 1);
  }

  // Claude is off: the turn it finished before and a new one start nothing.
  const claude = terminalOf('claude');
  await goTo(claude);
  stage.turn(claude, 'Claude while off');
  await wait(700);
  assert.equal(frames.at(-1).state, 'inactive');
  assert.equal(await bars.count(), 0);
  assert.deepEqual(requests(), []);
  await openSettings();
  await checkbox('claude').check();
  await saveSettings();
  assert.deepEqual(bench.settings.settings().enabled, { ...FIRST_USE, claude: true });
  await closeSettings();
  step('Claude: no bar and no advisor process while its switch is off');
  await goTo(claude);
  await shown(claude, advice('Claude while off'));
  assert.ok(await savedNotification.isVisible(), 'the settings notification is visible before Dismiss');
  await barIn(claude).getByRole('button', { name: /^Dismiss/ }).click();
  assert.ok(await savedNotification.isVisible(), 'Dismiss was clicked while the settings notification was visible');
  await noBar('after Dismiss');
  assert.deepEqual(requests(), ['Claude while off']);
  step('Claude: switched on, its latest turn gets one suggestion');

  const results = [];
  for (const [index, provider] of SUGGESTION_PROVIDERS.entries()) {
    const name = terminalOf(provider);
    const agent = stage.agent(name);
    const label = TERMINAL_PROVIDER_LABELS[provider];
    const before = requests().length;
    const request = `Find the leak in the ${provider} parser`;
    const finish = () => stage.turn(name, request, `The ${provider} timer leaks.`);
    // In turn the agent finishes in front of the owner, and in the background before they come.
    if (index % 2 === 0) { await goTo(name); finish(); } else { finish(); await goTo(name); }
    await shown(name, advice(request));
    assert.equal(await focusedIn(), name, `${label}: the bar took the keyboard`);
    assert.deepEqual(requests().slice(before), [request], `${label}: not exactly one advisor process for one turn`);
    const { context: packet } = JSON.parse(bench.starts().at(-1).input.replace(/^[^{]*/, ''));
    assert.equal(packet.latestReply, `The ${provider} timer leaks.`);
    for (const other of SUGGESTION_PROVIDERS.filter(one => one !== provider)) {
      assert.equal(JSON.stringify(packet).includes(`${other} `), false, `${label}: text of the ${other} terminal was sent`);
    }

    // Insert, by click and by shortcut in turn: one paste, and nothing is sent.
    const from = agent.received.length;
    if (index % 2 === 0) await barIn(name).getByRole('button', { name: /^Insert/ }).click();
    else await page.keyboard.press('Control+Shift+Space');
    await noBar('after the insertion');
    await until(() => agent.terminal.draft === advice(request), `${label}'s draft`);
    await wait(200);
    assert.equal(agent.received.slice(from), PASTE(advice(request)), `${label}: the insertion is not one plain paste`);
    assert.deepEqual(agent.submissions, []);
    assert.equal(await focusedIn(), name);

    // The owner edits it and sends it, once.
    await page.keyboard.press('Backspace');
    await page.keyboard.type('! And say why');
    assert.deepEqual(agent.submissions, []);
    await page.keyboard.press('Enter');
    const sent = `${advice(request).slice(0, -1)}! And say why`;
    await until(() => agent.submissions.length > 0, `${label}'s submission`);
    await wait(150);
    assert.deepEqual(agent.submissions, [sent]);

    // The agent answers, but the evidence of that turn is incomplete: words instead of a call.
    const calls = before + 1;
    stage.turn(name, sent, 'Because of the timer.', { damaged: true });
    const reason = agent.conversation.missingReason;
    await until(() => frames.at(-1)?.state === 'withheld', `${label}'s withheld suggestion`);
    assert.equal(frames.at(-1).reason, reason);
    await barIn(name).getByText(new RegExp(REASON_TEXT[reason])).waitFor();
    assert.deepEqual(await barIn(name).getByRole('button').allInnerTexts(), ['Dismiss']);
    await wait(300);
    assert.equal(bench.starts().length, calls, `${label}: an advisor was asked without evidence`);
    results.push({ provider: label, suggestion: 'inserted and submitted once', starts: 1, withheld: reason });
    step(`${label}: suggested, inserted by ${index % 2 === 0 ? 'click' : 'shortcut'}, edited, submitted once; withheld with ${reason}`);
    if (index === 0) await picture('withheld');
  }
  assert.equal(results.length, 8);
  assert.equal(bench.starts().length, 9);
  step('one advisor served eight terminals, with one process for each turn');

  // An agent CodeDeck cannot ask by itself needs an explicit command, which saving does not run.
  await openSettings();
  await advisor.selectOption({ label: 'Own launcher' });
  await destination.getByRole('status').waitFor();
  assert.equal(await save('Save suggestion settings'), 409);
  assert.equal(bench.settings.settings().agentId, bench.agent.id);
  await section.getByLabel('Background command mode').selectOption('explicit');
  await section.getByLabel('Executable').fill(executable);
  for (const [index, argument] of OWN_ARGS.entries()) {
    await section.getByRole('button', { name: 'Add argument' }).click();
    await section.getByRole('textbox', { name: `Argument ${index + 1}` }).fill(argument);
  }
  assert.equal(await save('Save background command'), 200);
  await destination.getByText(executable).waitFor();
  await saveSettings();
  assert.equal(bench.settings.settings().agentId, own.id);
  await picture('custom');
  await closeSettings();
  assert.deepEqual(ownStarts, []);
  for (const provider of ['codex', 'aider']) {
    const name = terminalOf(provider);
    const agent = stage.agent(name);
    await goTo(name);
    const request = `Ask my own advisor about ${provider}`;
    stage.turn(name, request);
    await shown(name, customAdvice(request));
    if (provider === 'codex') assert.ok(await savedNotification.isVisible(), 'the settings notification is visible before Insert');
    await barIn(name).getByRole('button', { name: /^Insert/ }).click();
    if (provider === 'codex') assert.ok(await savedNotification.isVisible(), 'Insert was clicked while the settings notification was visible');
    await until(() => agent.terminal.draft === customAdvice(request), 'the draft from the own advisor');
    assert.equal(agent.submissions.length, 1);
  }
  for (const { context } of ownStarts) {
    assert.deepEqual(Object.keys(context).sort(), ['currentRequest', 'exchanges', 'latestReply', 'objective']);
  }
  assert.deepEqual(ownStarts.map(({ args, context: { currentRequest } }) => [args, currentRequest]),
    ['codex', 'aider'].map(provider => [OWN_ARGS, `Ask my own advisor about ${provider}`]));
  assert.equal(bench.starts().length, 9, 'the advisor before it was asked as well');
  step('an explicit custom command serves two terminals, and saving it ran nothing');

  // The log names no conversation, no suggestion and no command.
  const logged = JSON.stringify(stage.logged());
  for (const text of ['Find the leak', 'timer leaks', 'Go on after', 'Own idea', 'my own advisor', executable, OWN_ARGS[1]]) assert.equal(logged.includes(text), false, `the log repeats "${text}"`);
  assert.deepEqual({ errors, outside, unknown: stage.unknown }, { errors: [], outside: [], unknown: [] });
  console.table(results);
  step('Provider journey passed in Chrome');
} finally {
  await browser?.close();
  await stage.close();
  await new Promise(resolve => { reports.close(resolve); reports.closeAllConnections(); });
}
