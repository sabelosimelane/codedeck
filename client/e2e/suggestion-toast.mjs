// Run with Node 22, Playwright and Chrome: node client/e2e/suggestion-toast.mjs
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createSuggestionStage, PASTE } from './helpers/suggestion-stage.mjs';

const LEFT = 'demo-left';
const RIGHT = 'demo-right';
const LONG_REQUEST = 'Check the pending change and explain the impact on both terminal panes. '.repeat(6).trim();
const advice = request => `Go on after: ${request}`;

async function pointerAt(button) {
  return button.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const front = document.elementFromPoint(x, y);
    return { x, y, hits: element.contains(front), front: front?.outerHTML.split('>')[0] };
  });
}

async function untilPaste(agent, offset) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const input = agent.received.slice(offset);
    if (input) return input;
    await delay(25);
  }
  assert.fail('The terminal received no paste after clicking Insert');
}

async function runCase({ width, session, reversed = false, wrapped = false, expired = false }) {
  const stage = await createSuggestionStage([LEFT, RIGHT], { configured: false });
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(6000);
    await page.route(url => !url.href.startsWith(stage.url), route => route.abort());
    await page.addInitScript(names => {
      localStorage.setItem('codedeck-layout-demo', JSON.stringify({
        activeTabId: 'both',
        tabs: [{
          id: 'both',
          label: 'Terminals',
          panes: names.map(sessionId => ({ id: sessionId, sessionId, widthFraction: 0.5 })),
        }],
      }));
    }, reversed ? [RIGHT, LEFT] : [LEFT, RIGHT]);
    await page.goto(stage.url);
    await page.locator('.project-row').getByText('demo', { exact: true }).click();

    const card = name => page.getByTestId('terminal-pane-card').and(page.locator(`[data-session-id="${name}"]`));
    const leftBox = await card(LEFT).boundingBox();
    const rightBox = await card(RIGHT).boundingBox();
    assert.ok(leftBox && rightBox && (leftBox.x > rightBox.x) === reversed, 'the requested pane order is visible');
    const pane = card(session);
    const screen = pane.locator('.xterm-screen');
    const bar = pane.getByRole('status', { name: 'Suggested next prompt' });
    const actions = bar.locator('.suggestion-bar-actions');
    const insert = actions.getByRole('button', { name: /^Insert/ });
    const dismiss = actions.getByRole('button', { name: 'Dismiss', exact: true });
    const request = wrapped ? LONG_REQUEST : 'Check the pending change';
    await screen.click();
    stage.turn(session, request);

    await page.locator('[title="Settings"]').click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('tab', { name: 'Agents' }).click();
    const section = settings.getByRole('region', { name: 'Next prompt suggestions' });
    await section.getByLabel('Suggestion advisor').selectOption({ label: 'Advisor' });
    await section.getByText(/Claude Code.*Model: opus/).waitFor();
    await section.getByRole('button', { name: 'Save suggestion settings' }).click();
    const message = page.getByText('Suggestion settings saved', { exact: true });
    await message.waitFor();
    const notification = page.locator('.toast-stack > *').filter({ has: message });
    const closeNotification = notification.locator('[title="Dismiss notification"]');
    await settings.getByRole('button', { name: 'Close settings' }).click();
    await screen.click();
    await bar.getByText(advice(request), { exact: true }).waitFor();

    if (expired) await message.waitFor({ state: 'hidden' });
    if (wrapped) {
      const lines = await bar.locator('.suggestion-bar-text').evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set(Array.from(range.getClientRects(), rect => rect.top)).size;
      });
      assert.ok(lines > 1, `the long suggestion should wrap, got ${lines} line(s)`);
    }

    async function checkControls() {
      assert.equal(await message.isVisible(), !expired, 'notification visibility during the pointer check');
      assert.deepEqual(await actions.locator('button:not([disabled])').allTextContents(), [
        await insert.textContent(),
        await dismiss.textContent(),
      ], 'both suggestion buttons are enabled');
      if (!expired) {
        const bounds = await notification.boundingBox();
        assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 &&
          bounds.x + bounds.width <= width && bounds.y + bounds.height <= 900, 'notification fits inside the viewport');
        const closePoint = await pointerAt(closeNotification);
        assert.ok(closePoint.hits, `Dismiss notification center hit ${closePoint.front}`);
      }
      const insertPoint = await pointerAt(insert);
      const dismissPoint = await pointerAt(dismiss);
      assert.equal(await message.isVisible(), !expired, 'notification visibility after hit-testing both buttons');
      assert.ok(insertPoint.hits && dismissPoint.hits,
        `Insert center hit ${insertPoint.front}; Dismiss center hit ${dismissPoint.front}`);
      return { insertPoint, dismissPoint };
    }

    const agent = stage.agent(session);
    const offset = agent.received.length;
    const { insertPoint } = await checkControls();
    await page.mouse.click(insertPoint.x, insertPoint.y);
    await bar.waitFor({ state: 'hidden' });
    assert.equal(await untilPaste(agent, offset), PASTE(advice(request)));

    const nextRequest = 'Check the tests for the next change';
    stage.turn(session, nextRequest);
    await bar.getByText(advice(nextRequest), { exact: true }).waitFor();
    const { dismissPoint } = await checkControls();
    await page.mouse.click(dismissPoint.x, dismissPoint.y);
    await bar.waitFor({ state: 'hidden' });
    assert.equal(agent.received.slice(offset), PASTE(advice(request)), 'one paste across Insert and Dismiss');
    assert.deepEqual(agent.submissions, [], 'neither action submits a prompt');

    if (!expired) {
      assert.equal(await message.isVisible(), true, 'the notification is still present before closing it');
      // Removing the bar moves the toast on the next frame. Let Chrome click its current center.
      await closeNotification.click({ timeout: 500 });
      await message.waitFor({ state: 'detached', timeout: 500 });
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      await stage.close();
    }
  }
}

test('1440 × 900, right pane', () => runCase({ width: 1440, session: RIGHT }));
test('1440 × 900, right pane with reversed sessions', () => runCase({ width: 1440, session: LEFT, reversed: true }));
test('1024 × 900, right pane', () => runCase({ width: 1024, session: RIGHT }));
test('1440 × 900, left pane', () => runCase({ width: 1440, session: LEFT }));
test('1024 × 900, left pane', () => runCase({ width: 1024, session: LEFT }));
test('1024 × 900, right pane with wrapped suggestion', () => runCase({ width: 1024, session: RIGHT, wrapped: true }));
test('1440 × 900, right pane after the notification expires', () => runCase({ width: 1440, session: RIGHT, expired: true }));
