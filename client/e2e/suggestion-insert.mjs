// Run with Node 22, Playwright and Chrome: node client/e2e/suggestion-insert.mjs
// A suggestion from the advisor to the agent's input, in the real App and a real browser, over the
// real terminal socket and suggestion service (see helpers/suggestion-stage.mjs for what is invented).
// The browser reaches nothing but the stage. SUGGESTION_SCREENSHOT=<prefix> saves pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createSuggestionStage, PASTE } from './helpers/suggestion-stage.mjs';

const started = Date.now();
const step = text => console.log(`${((Date.now() - started) / 1000).toFixed(1)}s ${text}`);
const serverLog = console.log;
const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
// The socket handler logs each attach; only this journey's own lines are wanted.
console.log = (...args) => { if (!String(args[0]).startsWith('[')) serverLog(...args); };

const advice = request => `Go on after: ${request}`;
const LEFT = 'demo-1';
const RIGHT = 'demo-2';
const stage = await createSuggestionStage([LEFT, RIGHT]);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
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
  const bars = page.getByRole('status', { name: 'Suggested next prompt' });
  const barIn = name => card(name).getByRole('status', { name: 'Suggested next prompt' });
  const insert = barIn(LEFT).getByRole('button', { name: /^Insert/ });
  const dismiss = barIn(LEFT).getByRole('button', { name: /^Dismiss/ });
  const left = stage.agent(LEFT);
  const right = stage.agent(RIGHT);
  const focusedIn = () => page.evaluate(() => (document.activeElement?.classList.contains('xterm-helper-textarea')
    ? document.activeElement.closest('[data-testid="terminal-pane-card"]').dataset.sessionId : document.activeElement?.tagName ?? null));
  const noBar = what => until(async () => await bars.count() === 0, `no bar ${what}`);
  async function until(look, what, ms = 8_000) {
    const end = Date.now() + ms;
    for (;;) {
      if (await look()) return;
      if (Date.now() > end) throw new Error(`Waited in vain for ${what}; the browser was told ${JSON.stringify(frames.slice(-4))}, the backend logged ${JSON.stringify(stage.logged().slice(-4))}`);
      await wait(25);
    }
  }

  let turns = 0;
  /** A finished turn of the agent, and its suggestion on the screen. */
  async function suggested(request = `Task ${turns + 1}`, name = LEFT) {
    turns += 1;
    stage.turn(name, request);
    await until(() => frames.some(({ text }) => text === advice(request)), `the backend's suggestion for "${request}"`);
    await barIn(name).getByText(advice(request), { exact: true }).waitFor();
    return advice(request);
  }
  /** What the agent in the left pane read while `act` ran and a while after it. */
  async function readDuring(act, settled = 150) {
    const from = left.received.length;
    await act();
    await wait(settled);
    return left.received.slice(from);
  }

  await page.addInitScript(([first, second]) => {
    localStorage.setItem('codedeck-layout-demo', JSON.stringify({ activeTabId: 't1', tabs: [
      { id: 't1', label: first, panes: [{ id: 'p1', sessionId: first, widthFraction: 0.5 }, { id: 'p2', sessionId: second, widthFraction: 0.5 }] },
    ] }));
    // Every time a terminal loses the keyboard is remembered.
    window.focusLosses = [];
    document.addEventListener('focusout', event => {
      if (event.target.classList.contains('xterm-helper-textarea')) window.focusLosses.push(event.relatedTarget?.outerHTML.slice(0, 80) ?? null);
    }, true);
  }, [LEFT, RIGHT]);
  const losses = () => page.evaluate(() => window.focusLosses.splice(0));

  await page.goto(stage.url);
  await page.locator('.project-row').getByText('demo', { exact: true }).click();
  await card(LEFT).locator('.xterm-screen').click();
  await until(async () => await focusedIn() === LEFT, 'the keyboard in the left terminal');
  await until(() => frames.some(({ state }) => state === 'waiting'), 'the backend to look at the left terminal');
  assert.equal(await bars.count(), 0);
  await losses();

  // The bar comes below the active terminal, takes its own room and leaves the keyboard alone.
  const first = await suggested();
  assert.equal(await bars.count(), 1);
  const layout = await card(LEFT).evaluate(element => {
    const box = node => { const { top, bottom, left: from, right: to } = node.getBoundingClientRect(); return { top, bottom, from, to }; };
    return { card: box(element), screen: box(element.querySelector('.xterm-screen')), bar: box(element.querySelector('.suggestion-bar')) };
  });
  assert.ok(layout.bar.top >= layout.screen.bottom - 0.5, `the bar covers the terminal: ${JSON.stringify(layout)}`);
  assert.ok(layout.bar.bottom <= layout.card.bottom + 1 && layout.bar.from >= layout.card.from - 1 && layout.bar.to <= layout.card.to + 1, `the bar leaves its pane: ${JSON.stringify(layout)}`);
  assert.equal(await focusedIn(), LEFT);
  // The room it takes makes the terminal smaller and the agent draw itself again. Half a second is
  // ten seconds of the scheduler: the suggestion has to outlive that.
  await wait(500);
  assert.ok(left.sizes.length > 0);
  assert.equal(await barIn(LEFT).getByText(first, { exact: true }).count(), 1, `the bar's own resize ended the suggestion: ${JSON.stringify(frames.slice(-4))}`);
  await picture('visible-dark');
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    window.dispatchEvent(new CustomEvent('codedeck-theme-change', { detail: 'light' }));
  });
  await wait(300);
  await picture('visible-light');
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    window.dispatchEvent(new CustomEvent('codedeck-theme-change', { detail: 'dark' }));
  });
  step('the bar is below the active terminal, and the keyboard stayed there');

  // Insert by click: the exact text once, as a paste, and nothing is submitted.
  assert.equal(await readDuring(async () => { await insert.click(); await noBar('after Insert'); }), PASTE(first));
  assert.equal(left.terminal.draft, first);
  assert.deepEqual(left.submissions, []);
  assert.equal(await focusedIn(), LEFT);
  assert.deepEqual(await losses(), [], 'the terminal lost the keyboard while the bar came, was clicked and went');
  // It can be edited, and one Enter sends it once.
  await page.keyboard.press('Backspace');
  await page.keyboard.type('! And say why');
  assert.deepEqual(left.submissions, []);
  await page.keyboard.press('Enter');
  await until(() => left.submissions.length > 0, 'the submission');
  await wait(150);
  assert.deepEqual(left.submissions, [`${first.slice(0, -1)}! And say why`]);
  step('inserted by click, edited, and submitted once by the owner');

  // Insert by the shortcut, held down until long after the bar is gone.
  const second = await suggested();
  assert.equal(await readDuring(async () => {
    await page.keyboard.down('Control');
    await page.keyboard.down('Shift');
    await page.keyboard.down('Space');
    for (let repeat = 0; repeat < 10; repeat += 1) { await page.keyboard.down('Space'); await wait(30); }
    await noBar('after the shortcut');
    await page.keyboard.up('Space');
    await page.keyboard.up('Shift');
    await page.keyboard.up('Control');
  }), PASTE(second));
  assert.equal(left.submissions.length, 1);
  assert.deepEqual(await losses(), []);
  step('inserted once by a held shortcut');

  // With no suggestion on the screen the shortcut inserts nothing.
  assert.equal((await readDuring(() => page.keyboard.press('Control+Shift+Space'))).includes(second), false);

  // Every other key belongs to the agent, also while the bar is there: Tab and → accept Claude's own hint.
  for (const [key, bytes] of [['Tab', '\t'], ['Enter', '\r'], ['Escape', '\x1b'], ['ArrowRight', '\x1b[C'], ['Control+Space', '\x00'], ['x', 'x']]) {
    await suggested();
    assert.equal(await readDuring(async () => { await page.keyboard.press(key); await noBar(`after ${key}`); }), bytes, `${key} did not reach the agent as it is`);
    assert.equal(await focusedIn(), LEFT);
  }
  assert.equal(left.terminal.draft, 'x');
  assert.equal(left.submissions.length, 1);
  step('Tab, Enter, Escape, →, Ctrl+Space and a letter reach the agent, and typing dismisses');

  // The owner's own paste wins too.
  await suggested();
  await page.evaluate(() => navigator.clipboard.writeText('my own words'));
  assert.equal(await readDuring(async () => { await page.keyboard.press('ControlOrMeta+V'); await noBar('after a paste'); }), PASTE('my own words'));
  step('a real paste dismisses');

  // Dismiss writes nothing, and the suggestion does not come back with the focus.
  await suggested();
  assert.equal(await readDuring(async () => { await dismiss.click(); await noBar('after Dismiss'); }), '');
  assert.equal(await focusedIn(), LEFT);
  await card(RIGHT).locator('.xterm-screen').click();
  await until(async () => await focusedIn() === RIGHT, 'the keyboard in the right terminal');
  await card(LEFT).locator('.xterm-screen').click();
  await wait(500);
  assert.equal(await bars.count(), 0, 'a dismissed suggestion came back');
  step('dismissed for good');

  // The buttons work from the keyboard, and the key that presses one does not reach the agent.
  for (const [button, key] of [[insert, 'Enter'], [insert, 'Space'], [dismiss, 'Enter'], [dismiss, 'Space']]) {
    const text = await suggested();
    const sent = left.submissions.length;
    assert.equal(await readDuring(async () => {
      await button.focus();
      await page.keyboard.press(key);
      await noBar(`after ${key} on a button`);
    }), button === insert ? PASTE(text) : '', `${key} on a button`);
    assert.equal(left.submissions.length, sent);
    assert.equal(await focusedIn(), LEFT, 'the keyboard did not return to the terminal');
  }
  await losses();
  step('both buttons work with Enter and Space');

  // Switching panes keeps delivered advice in its own pane. New advice needs focus.
  const retained = await suggested();
  stage.turn(RIGHT, 'Right task');
  await wait(300);
  assert.equal(await barIn(RIGHT).count(), 0);
  await card(RIGHT).locator('.xterm-screen').click();
  await barIn(RIGHT).getByText(advice('Right task'), { exact: true }).waitFor();
  assert.equal(await bars.count(), 2);
  assert.ok(await barIn(LEFT).getByText(retained, { exact: true }).isVisible());
  assert.equal(await focusedIn(), RIGHT);
  await barIn(RIGHT).getByRole('button', { name: /^Insert/ }).click();
  await until(() => right.received.endsWith(PASTE(advice('Right task'))), 'the paste in the right terminal');
  assert.deepEqual(right.submissions, []);
  await card(LEFT).locator('.xterm-screen').click();
  await until(async () => await focusedIn() === LEFT, 'the keyboard back in the left terminal');
  assert.ok(await barIn(LEFT).getByText(retained, { exact: true }).isVisible());
  await dismiss.click();
  await noBar('after dismissing the retained advice');
  step('each pane keeps its own delivered suggestion');

  // The bar would resize the terminal, which ends a selection: it waits until the owner is done.
  await suggested();
  await dismiss.click();
  await noBar('before the selection');
  const { x, y } = await card(LEFT).locator('.xterm-screen').boundingBox();
  const paused = card(LEFT).getByText(/^Display paused for selection/);
  await page.keyboard.down('Alt');
  await page.mouse.move(x + 20, y + 200);
  await page.mouse.down();
  await page.mouse.move(x + 200, y + 260, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await paused.waitFor();
  stage.turn(LEFT, 'While selecting');
  await until(() => frames.at(-1)?.text === advice('While selecting'), 'the suggestion during a selection');
  await wait(300);
  assert.equal(await paused.count(), 1, 'the suggestion ended the selection');
  assert.equal(await bars.count(), 0);
  assert.equal(await readDuring(async () => {
    await page.keyboard.press('Escape');
    await barIn(LEFT).getByText(advice('While selecting'), { exact: true }).waitFor();
  }), '');
  await insert.click();
  await until(() => left.terminal.draft === advice('While selecting'), 'the insertion after the selection');
  step('a selection outlives an arriving suggestion');

  // A long suggestion wraps in a narrow pane, words and unbroken text alike.
  const paneWidth = async () => (await card(LEFT).boundingBox()).width;
  await page.setViewportSize({ width: Math.floor(1440 - (await paneWidth() - 360) * 2), height: 900 });
  await until(async () => await paneWidth() <= 361, 'a narrow pane');
  assert.ok(await paneWidth() > 300, `the pane is ${await paneWidth()} px wide`);
  await wait(300);
  const room = 500 - advice('').length;
  for (const [name, request] of [['words', 'check the other parser test '.repeat(20).slice(0, room - 1).trimEnd().padEnd(room, 'x')], ['unbroken', 'x'.repeat(room)]]) {
    const text = await suggested(request);
    assert.equal(text.length, 500);
    const wrapped = await barIn(LEFT).evaluate(element => {
      const { left: from, right: to } = element.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      const parts = [...range.getClientRects(), ...[...element.querySelectorAll('button')].map(button => button.getBoundingClientRect())];
      const cut = [element, ...element.querySelectorAll('*')].filter(node => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== 'visible');
      return { overflows: element.scrollWidth > element.clientWidth, cut: cut.length, inside: parts.every(part => part.left >= from - 1 && part.right <= to + 1), height: element.getBoundingClientRect().height };
    });
    assert.deepEqual({ ...wrapped, height: 0 }, { overflows: false, cut: 0, inside: true, height: 0 }, name);
    assert.ok(wrapped.height > 60, `500 characters stand in ${wrapped.height} px`);
    const screen = await card(LEFT).locator('.xterm-screen').boundingBox();
    assert.ok(screen.height > 100, `the bar leaves the terminal ${screen.height} px`);
    for (const button of [insert, dismiss]) assert.equal(await button.isVisible(), true);
    await picture(`narrow-${name}`);
    assert.equal(await readDuring(async () => { await insert.click(); await noBar('after a long insertion'); }), PASTE(text));
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await wait(300);
  step('500 characters wrap in a pane of 360 px');

  // Why there is none stands in the page as text, for a screen reader as well, and takes no key.
  async function explained(name, look) {
    await barIn(LEFT).getByText(look).waitFor();
    await picture(name);
    assert.match(await barIn(LEFT).ariaSnapshot(), look);
    assert.deepEqual(await barIn(LEFT).getByRole('button').allTextContents(), ['Dismiss']);
    assert.equal(await focusedIn(), LEFT);
    assert.equal(await readDuring(() => page.keyboard.press('Control+Space')), '\x00');
  }
  stage.bench.advise('chatter');
  stage.turn(LEFT, 'Talk too much');
  await until(() => frames.at(-1)?.reason === 'invalid_reply', 'the failure');
  await explained('failed', /Suggestion unavailable · \S+/);
  stage.bench.advise('suggest');
  stage.bind(LEFT, false);
  stage.turn(LEFT, 'Nobody knows whose');
  await until(() => frames.at(-1)?.reason === 'unbound_session', 'the withheld suggestion');
  await explained('withheld', /Suggestion unavailable · \S+/);
  stage.bind(LEFT, true);
  step('a failure and missing evidence are explained in words');

  assert.deepEqual({ errors, outside, unknown: stage.unknown }, { errors: [], outside: [], unknown: [] });
  step('Suggestion journey passed in Chrome');
} finally {
  await browser?.close();
  await stage.close();
}
