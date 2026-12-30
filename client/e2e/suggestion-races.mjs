// Run with Node 22, Playwright and Chrome: node --test client/e2e/suggestion-races.mjs
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createSuggestionStage, PASTE } from './helpers/suggestion-stage.mjs';

const LEFT = 'demo-left';
const RIGHT = 'demo-right';
const NAMES = [LEFT, RIGHT];
const REPLY = 'Private fixture reply 7137';
const prompt = word => `Private fixture request ${word} 7137`;
const advice = request => `Go on after: ${request}`;
const replyFor = terminal => `${REPLY} ${terminal}`;

let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome', headless: true }); });
after(async () => { await browser?.close(); });

async function until(check, description, timeout = 8_000) {
  const end = performance.now() + timeout;
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`Timed out waiting for ${description}`);
    await delay(25);
  }
}

// React can mount the bar before ResizeObserver has fitted xterm to its new height.
// Measure the first painted layout, after the observer has had a frame to run.
const afterResize = page => page.evaluate(() => new Promise(resolve => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}));

function journey(name, automation, { split = false } = {}) {
  test(name, { timeout: 45_000 }, async () => {
    const stage = await createSuggestionStage(NAMES);
    let context;
    try {
      context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const errors = [];
      const logs = [];
      const outside = [];
      const privateText = new Set([REPLY]);
      const expected = [];
      const turn = (terminal, word) => {
        const request = prompt(word);
        privateText.add(request);
        stage.turn(terminal, request, replyFor(terminal));
        return request;
      };
      const hold = () => stage.bench.advise('hold');
      const release = () => stage.bench.release();
      async function started(terminal, request) {
        expected.push({ terminal, request });
        await stage.bench.started(expected.length);
        return stage.bench.starts().at(-1).pid;
      }
      function assertCalls() {
        const starts = stage.bench.starts();
        assert.equal(starts.length, expected.length, 'unexpected advisor start count');
        for (const [index, { input }] of starts.entries()) {
          const { context: packet } = JSON.parse(input.slice(input.indexOf('{')));
          assert.ok(packet.currentRequest === expected[index].request, 'advisor got the wrong current request');
          assert.ok(packet.latestReply === replyFor(expected[index].terminal), 'advisor got the wrong latest reply');
          for (const other of expected.filter(entry => entry.terminal !== expected[index].terminal)) {
            assert.ok(!input.includes(other.request) && !input.includes(replyFor(other.terminal)),
              'advisor got context from the other terminal');
          }
        }
      }

      async function open(active = LEFT) {
        const page = await context.newPage();
        const received = [];
        const sent = [];
        page.setDefaultTimeout(8_000);
        page.on('pageerror', error => errors.push(error.name));
        page.on('console', message => logs.push(message.text()));
        page.on('websocket', socket => {
          const terminal = new URL(socket.url()).searchParams.get('sessionId');
          if (!terminal) return;
          const record = target => ({ payload }) => {
            const frame = JSON.parse(payload);
            target.push({ terminal, frame });
          };
          socket.on('framereceived', record(received));
          socket.on('framesent', record(sent));
        });
        await page.route(url => url.origin !== new URL(stage.url).origin, route => {
          outside.push(new URL(route.request().url()).origin);
          return route.abort();
        });
        await page.addInitScript(({ names, active, split }) => {
          const panes = names.map((sessionId, index) => ({
            id: `pane-${index}`, sessionId, widthFraction: split ? 0.5 : 1,
          }));
          const tabs = split ? [{ id: 'split', label: 'Split', panes }] : panes.map(pane => ({
            id: pane.sessionId, label: pane.sessionId, panes: [pane],
          }));
          localStorage.setItem('codedeck-layout-demo', JSON.stringify({ activeTabId: split ? 'split' : active, tabs }));
          const sockets = [];
          const NativeSocket = window.WebSocket;
          window.WebSocket = class extends NativeSocket {
            constructor(...args) { super(...args); sockets.push(this); }
          };
          window.closeTerminalSocket = name => {
            const socket = sockets.find(ws => ws.readyState === WebSocket.OPEN
              && new URL(ws.url).searchParams.get('sessionId') === name);
            if (!socket) throw new Error('No open terminal socket to disconnect');
            // 4001 and 4002 signal takeover and deletion, which deliberately do not reconnect.
            socket.close(4100, 'fixture disconnect');
          };
        }, { names: NAMES, active, split });

        const card = terminal => page.locator(`[data-testid="terminal-pane-card"][data-session-id="${terminal}"]`);
        const bars = page.getByRole('status', { name: 'Suggested next prompt' });
        const bar = terminal => card(terminal).getByRole('status', { name: 'Suggested next prompt' });
        const focus = terminal => card(terminal).locator('.xterm-screen').click();
        const focused = terminal => card(terminal).locator('.xterm-helper-textarea:focus').count();
        const frameCount = (target, terminal, type) =>
          target.filter(entry => entry.terminal === terminal && entry.frame.type === type).length;
        const activeReports = terminal => sent.filter(entry => entry.terminal === terminal
          && entry.frame.type === 'suggestion_focus' && entry.frame.active).length;
        await page.goto(stage.url);
        await page.locator('.project-row').getByText('demo', { exact: true }).click();
        await card(active).locator('.xterm-screen').waitFor();
        return {
          page, received, sent, card, bar, bars, focus, focused, activeReports,
          async selected(terminal) {
            const before = activeReports(terminal);
            await page.getByTestId('terminal-tab').filter({ hasText: terminal }).click();
            await focus(terminal);
            await until(() => activeReports(terminal) > before, 'the new terminal to report foreground');
          },
          async visible(terminal, request) {
            await until(() => bar(terminal).getByText(advice(request), { exact: true }).isVisible(),
              `visible advice in ${terminal}`);
          },
          async reconnect(terminal) {
            const sessions = frameCount(received, terminal, 'session');
            const ready = frameCount(received, terminal, 'attachment_ready');
            await page.evaluate(name => window.closeTerminalSocket(name), terminal);
            await page.getByText('Reconnecting...').waitFor();
            await page.keyboard.press('Control+Shift+Space');
            await until(() => frameCount(received, terminal, 'session') === sessions + 1, 'the replacement socket handshake');
            await until(() => frameCount(received, terminal, 'attachment_ready') === ready + 1, 'the replacement attachment');
          },
        };
      }

      const owner = await open();
      await owner.focus(LEFT);
      await until(() => owner.activeReports(LEFT) === 1, 'initial foreground report');
      await automation({ stage, owner, open, hold, release, turn, started, privateText });
      await stage.bench.pass();
      assertCalls();
      for (const terminal of NAMES) {
        const agent = stage.agent(terminal);
        assert.deepEqual(agent.submissions, [], 'the browser submitted input');
        assert.ok(!agent.received.includes('\r'), 'the terminal received Enter');
      }
      const log = JSON.stringify([...logs, ...stage.logged()]);
      for (const text of privateText) {
        assert.ok(!log.includes(text), 'private fixture text appeared in logs');
      }
      assert.deepEqual({ errors, outside, unknown: stage.unknown }, { errors: [], outside: [], unknown: [] });
    } finally {
      await context?.close();
      await stage.close();
    }
  });
}

// Playwright normally makes every page report focus. Let Chrome send actual window
// blur and focus events while this terminal remains visible and connected.
async function otherWindow(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  const other = await page.context().newPage();
  await other.bringToFront();
  await until(() => page.evaluate(() => !document.hasFocus()), 'window blur');
  return async () => {
    await page.bringToFront();
    await until(() => page.evaluate(() => document.hasFocus()), 'window focus');
  };
}

journey('a forwarded Command-Tab keeps the suggestion and sends no terminal input', async ({ stage, owner, turn, started }) => {
  const request = turn(LEFT, 'App switch');
  await started(LEFT, request);
  await owner.visible(LEFT, request);
  const bar = owner.bar(LEFT);
  for (const shortcut of ['Meta+Tab', 'Meta+Shift+Tab']) {
    await owner.page.keyboard.press(shortcut);
    await stage.bench.pass();
    assert.equal(stage.agent(LEFT).received, '', shortcut);
    assert.ok(await bar.getByText(advice(request), { exact: true }).isVisible(), shortcut);
  }
  await owner.page.keyboard.press('Tab');
  await until(() => stage.agent(LEFT).received.length > 0, 'ordinary Tab');
  assert.equal(stage.agent(LEFT).received, '\t');
  await bar.waitFor({ state: 'hidden' });
});

journey('a delivered suggestion survives window blur and inserts once after refocus', async ({ stage, owner, turn, started }) => {
  const request = turn(LEFT, 'Focus');
  await started(LEFT, request);
  await owner.visible(LEFT, request);
  const bar = owner.bar(LEFT);
  const text = bar.getByText(advice(request), { exact: true });
  const refocus = await otherWindow(owner.page);
  await stage.bench.pass();
  assert.ok(await text.isVisible(), 'window blur removed the delivered suggestion');
  await refocus();
  await stage.bench.pass();
  assert.ok(await text.isVisible(), 'refocus removed the delivered suggestion');
  await bar.getByRole('button', { name: /^Insert/ }).click();
  await until(() => stage.agent(LEFT).received.length > 0, 'one paste after refocus');
  await bar.waitFor({ state: 'hidden' });
  assert.equal(stage.agent(LEFT).received, PASTE(advice(request)));
  assert.equal(stage.agent(RIGHT).received, '');
});

journey('an SGR left click after window blur keeps the suggestion insertable', async ({ stage, owner, turn, started }) => {
  const agent = stage.agent(LEFT);
  const request = turn(LEFT, 'SGR focus');
  await started(LEFT, request);
  await owner.visible(LEFT, request);
  agent.enableSgrMouse();
  await owner.card(LEFT).locator('.xterm.enable-mouse-events').waitFor();
  const refocus = await otherWindow(owner.page);
  await refocus();
  await owner.focus(LEFT);
  await until(() => /\x1b\[<0;(\d+;\d+)M\x1b\[<0;\1m/.test(agent.received), 'SGR left press and release at the same cell');
  await stage.bench.pass();
  assert.equal(agent.terminal.draft, null);
  const bar = owner.bar(LEFT);
  assert.ok(await bar.getByText(advice(request), { exact: true }).isVisible(), 'the SGR focus click cleared the suggestion');
  await bar.getByRole('button', { name: /^Insert/ }).click();
  await until(() => agent.terminal.draft === advice(request), 'one insertion after the mouse reports');
  await bar.waitFor({ state: 'hidden' });
  assert.equal(agent.received.replace(/\x1b\[<\d+;\d+;\d+[Mm]/g, ''), PASTE(advice(request)));
});

for (const state of ['withheld', 'failed']) {
  journey(`an unavailable message survives window blur until ${state === 'withheld' ? 'dismissal' : 'typing'}`, async ({ stage, owner, turn, started }) => {
    if (state === 'withheld') stage.bind(LEFT, false);
    else stage.bench.advise('chatter');
    const request = turn(LEFT, state);
    if (state === 'failed') await started(LEFT, request);
    const bar = owner.bar(LEFT);
    const reason = bar.getByText(/^Suggestion unavailable · /);
    await reason.waitFor();
    assert.equal(await bar.getAttribute('data-state'), state);
    const explanation = await reason.innerText();
    const refocus = await otherWindow(owner.page);
    await stage.bench.pass();
    assert.ok(await reason.isVisible(), 'window blur removed the reason');
    await refocus();
    await stage.bench.pass();
    assert.equal(await reason.innerText(), explanation);
    if (state === 'withheld') await bar.getByRole('button', { name: 'Dismiss' }).click();
    else await owner.page.keyboard.type('x');
    await bar.waitFor({ state: 'hidden' });
    await stage.bench.pass();
    assert.equal(await bar.count(), 0, 'an old reason reappeared');
    assert.equal(stage.agent(LEFT).received, state === 'withheld' ? '' : 'x');
  });
}

journey('switching repository tabs and observing from another browser drops the old answer', async ({ stage, owner, open, hold, release, turn, started }) => {
  const observer = await open();
  await observer.page.bringToFront();
  await owner.page.bringToFront();
  await owner.focus(LEFT);
  hold();
  const stale = turn(LEFT, 'TabLeft');
  const pid = await started(LEFT, stale);
  await owner.selected(RIGHT);
  release();
  await stage.bench.gone(pid);
  assert.equal(await owner.bars.count(), 0);
  assert.equal(await observer.bars.count(), 0);
  assert.equal(observer.sent.some(({ frame }) => frame.type === 'suggestion_action'), false);
  assert.equal(owner.received.some(({ frame }) => frame.state === 'visible'), false, 'stale answer was delivered');
  stage.bench.advise('suggest');
  const next = turn(RIGHT, 'TabRight');
  await started(RIGHT, next);
  await owner.visible(RIGHT, next);
  assert.equal(await observer.bars.count(), 0);
  for (const name of NAMES) assert.equal(stage.agent(name).received, '');
});

journey('an interrupted turn produces no suggestion or exchange but remains the objective', async ({ stage, owner, turn, started, privateText }) => {
  const agent = stage.agent(LEFT);
  const interrupted = prompt('Interrupted');
  privateText.add(interrupted);
  agent.conversation.begin(interrupted);
  agent.draw();
  await stage.bench.pass();
  assert.equal(stage.bench.starts().length, 0);
  agent.conversation.interrupt();
  agent.draw();
  await stage.bench.pass();
  assert.equal(stage.bench.starts().length, 0);
  assert.equal(await owner.bar(LEFT).getByRole('button', { name: /^Insert/ }).count(), 0);
  const next = turn(LEFT, 'AfterInterrupt');
  await started(LEFT, next);
  await owner.visible(LEFT, next);
  const { input } = stage.bench.starts()[0];
  const { context: packet } = JSON.parse(input.slice(input.indexOf('{')));
  assert.ok(packet.objective === interrupted, 'the first request should remain the objective');
  assert.deepEqual(packet.exchanges, [], 'the interrupted turn must not produce an exchange');
  assert.equal(agent.received, '');
});

journey('a narrow split pane presents and inserts one long suggestion', async ({ stage, owner, turn, started }) => {
  const width = async () => (await owner.card(LEFT).boundingBox()).width;
  await owner.page.setViewportSize({ width: Math.floor(1440 - (await width() - 360) * 2), height: 900 });
  await until(async () => await width() >= 345 && await width() <= 375, 'a pane around 360 pixels wide');
  await stage.bench.pass();
  const room = 500 - advice(prompt('')).length;
  const request = turn(LEFT, 'Wide'.padEnd(room, 'x'));
  assert.equal(advice(request).length, 500);
  await started(LEFT, request);
  await owner.visible(LEFT, request);
  const bar = owner.bar(LEFT);
  await afterResize(owner.page);
  const fits = await bar.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const pane = element.closest('[data-testid="terminal-pane-card"]').getBoundingClientRect();
    const screen = element.closest('[data-testid="terminal-pane-card"]').querySelector('.xterm-screen').getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    return bounds.left >= pane.left - 1 && bounds.right <= pane.right + 1
      && bounds.top >= screen.bottom - 1 && bounds.height > 60
      && [...range.getClientRects()].every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1);
  });
  assert.ok(fits, 'the narrow bar clips text or overlaps the terminal');
  await bar.getByRole('button', { name: /^Insert/ }).click();
  await until(() => stage.agent(LEFT).received.length > 0, 'one literal paste');
  await bar.waitFor({ state: 'hidden' });
  assert.equal(stage.agent(LEFT).received, PASTE(advice(request)));
  assert.equal(stage.agent(LEFT).terminal.draft, advice(request));
  assert.equal(stage.agent(RIGHT).received, '');
  assert.equal(await owner.focused(LEFT), 1);
}, { split: true });

for (const state of ['pending', 'visible']) {
  journey(`reconnect while ${state} drops advice and never queues a paste`, async ({ stage, owner, hold, release, turn, started }) => {
    if (state === 'pending') hold();
    const request = turn(LEFT, `Reconnect-${state}`);
    const pid = await started(LEFT, request);
    if (state === 'visible') await owner.visible(LEFT, request);
    else await owner.bar(LEFT).getByText('Preparing a suggestion…', { exact: true }).waitFor();
    const framesBeforeDrop = owner.received.length;
    await owner.reconnect(LEFT);
    if (state === 'pending') release();
    await stage.bench.gone(pid);
    await owner.bar(LEFT).waitFor({ state: 'hidden' });
    await owner.focus(LEFT);
    await stage.bench.pass();
    assert.equal(owner.received.slice(framesBeforeDrop).some(({ frame }) => frame.state === 'visible' || frame.type === 'suggestion_insert'), false);
    assert.equal(owner.sent.some(({ frame }) => frame.type === 'suggestion_action'), false);
    assert.equal(stage.agent(LEFT).terminal.draft || '', '');
    assert.equal(stage.agent(LEFT).received.includes(advice(request)), false);
    assert.equal(stage.agent(RIGHT).received, '');
  });
}

journey('changing the selected advisor invalidates inference before the next turn', async ({ stage, owner, hold, release, turn, started }) => {
  hold();
  const stale = turn(LEFT, 'OldAdvisor');
  const pid = await started(LEFT, stale);
  const replacement = stage.bench.installAdvisor('Replacement browser fixture');
  const status = await owner.page.evaluate(async agentId => {
    const url = '/api/prompt-suggestions/settings';
    const response = await fetch(url);
    if (!response.ok) return response.status;
    const saved = await response.json();
    return (await fetch(url, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...saved, agentId }),
    })).status;
  }, replacement.id);
  assert.equal(status, 200, 'could not replace the advisor through the settings route');
  release();
  await stage.bench.gone(pid);
  await owner.bar(LEFT).waitFor({ state: 'hidden' });
  assert.equal(owner.received.some(({ frame }) => frame.state === 'visible'), false);
  stage.bench.advise('suggest');
  const next = turn(LEFT, 'NewAdvisor');
  await started(LEFT, next);
  await owner.visible(LEFT, next);
  assert.equal(stage.bench.settings.settings().agentId, replacement.id);
  for (const name of NAMES) assert.equal(stage.agent(name).received, '');
});

journey('a second completed turn during copying retires the old bar without resizing the terminal', async ({ stage, owner, turn, started }) => {
  const first = turn(LEFT, 'BeforeCopy');
  await started(LEFT, first);
  await owner.visible(LEFT, first);
  await afterResize(owner.page);
  const pane = owner.card(LEFT);
  const terminal = pane.locator('.xterm-screen');
  const { x, y, height } = await terminal.boundingBox();
  const { keyboard, mouse } = owner.page;
  await keyboard.down('Alt');
  await mouse.move(x + 20, y + 200);
  await mouse.down();
  await mouse.move(x + 200, y + 260, { steps: 5 });
  await mouse.up();
  await keyboard.up('Alt');
  const paused = pane.getByText(/^Display paused for selection/);
  await paused.waitFor();

  const next = turn(LEFT, 'DuringCopy');
  await started(LEFT, next);
  await until(() => owner.received.some(({ frame }) => frame.text === advice(next)), 'the newer answer');
  await owner.bar(LEFT).waitFor({ state: 'hidden' });
  assert.equal(await paused.isVisible(), true);
  assert.equal((await terminal.boundingBox()).height, height);
  await keyboard.press('Escape');
  await owner.visible(LEFT, next);
  assert.equal(stage.agent(LEFT).received, '');
});

journey('typing during inference keeps the exact draft and cancels the advice', async ({ stage, owner, hold, release, turn, started, privateText }) => {
  const draft = 'Keep  this draft exactly';
  privateText.add(draft);
  hold();
  const request = turn(LEFT, 'Typing');
  const pid = await started(LEFT, request);
  await owner.page.keyboard.type(draft);
  await until(() => stage.agent(LEFT).terminal.draft === draft, 'the full draft');
  release();
  await stage.bench.gone(pid);
  await owner.bar(LEFT).waitFor({ state: 'hidden' });
  assert.equal(owner.received.some(({ frame }) => frame.state === 'visible'), false);
  assert.equal(stage.agent(LEFT).received, draft);
  assert.equal(stage.agent(LEFT).terminal.draft, draft);
  assert.equal(stage.agent(RIGHT).received, '');
});
