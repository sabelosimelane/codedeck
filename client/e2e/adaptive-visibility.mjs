// Run with Node 22, Playwright and Chrome: node client/e2e/adaptive-visibility.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { close, restart, runStep, scriptTurns, startRun, startStage } from '../../server/__tests__/helpers/objective-journey.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PACKAGE || 'playwright-core');
const bundle = await build({
  stdin: {
    contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import './src/styles/global.css';
      import { ToastProvider } from './src/components/ToastContext.jsx';
      import RunAdaptiveRecordsPanel from './src/components/tasks/RunAdaptiveRecordsPanel.jsx';
      import RunHoldsPanel from './src/components/tasks/RunHoldsPanel.jsx';
      import RunObjectivePanel from './src/components/tasks/RunObjectivePanel.jsx';
      const runId = new URLSearchParams(location.search).get('run');
      createRoot(document.querySelector('#root')).render(<ToastProvider>
        <RunAdaptiveRecordsPanel runId={runId} updatedAt="fixture" />
        <RunObjectivePanel runId={runId} updatedAt="fixture" />
        <RunHoldsPanel runId={runId} status="running" updatedAt="fixture" />
      </ToastProvider>);
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'jsx',
  },
  bundle: true,
  write: false,
  outfile: 'test.js',
});
const assets = new Map(bundle.outputFiles.map(file => [file.path.split('/').at(-1), file.text]));

function recoveryBoard(stage, runId) {
  const boardId = randomUUID();
  let seq = 0;
  const append = (kind, subject, body) => stage.runStore.quality.objectives.appendRecovery(runId, {
    workflowRunId: runId, boardId, seq: ++seq, kind, subject, body, actor: 'service',
    round: 1, stepIndex: 0, attempt: 1, at: stage.time,
  });
  return number => {
    const rule = `R${number}`;
    append('repair_chain', rule, { key: `late write ${rule}`, episode: 1, reopens: null, risk: 'Stale write',
      source: 'verify', originalOwner: 'm1', used: 3, priorFailed: [] });
    append('repair_attempt', rule, { n: 3, stage: 'specialist', assignee: 'm2', replaces: null, pieces: ['P1'] });
    append('repair_outcome', rule, { n: 3, result: 'failed', evidence: 'verify:third', reason: null });
    append('repair_hold', rule, { generation: 1, reason: 'specialist_failed', questionId: `Q${number}`,
      question: `How should ${rule} be repaired?`, options: [], remaining: ['late write'], attempts: 1 });
  };
}

async function journey(browser, width) {
  const stage = await startStage();
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    const runId = startRun(stage);
    runStep(stage, runId, 0, 0);
    scriptTurns(stage, runId, [{ member: 'm1', from: 0, to: null }]);
    await stage.collector.sync(runId);
    stage.failAfter = 0;
    await stage.collector.sync(runId);
    const hold = recoveryBoard(stage, runId);
    for (let number = 1; number <= 11; number++) hold(number);

    const page = await context.newPage();
    const otherOwner = await context.newPage();
    await page.addInitScript(() => {
      const fetchResponse = window.fetch.bind(window);
      let dropFirstAnswer = true;
      window.fetch = async (resource, options) => {
        const response = await fetchResponse(resource, options);
        if (dropFirstAnswer && response.ok && response.url.endsWith('/answers')) {
          dropFirstAnswer = false;
          throw new TypeError('The answer acknowledgement was lost');
        }
        return response;
      };
    });
    const errors = [];
    const requests = [];
    let offline = false;
    for (const owner of [page, otherOwner]) {
      owner.setDefaultTimeout(8000);
      owner.on('pageerror', error => errors.push(error.message));
      owner.on('response', response => {
        if (response.url().endsWith('/answers')) {
          requests.push({ operationId: response.request().postDataJSON().operationId, status: response.status() });
        }
      });
      await owner.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== stage.url) return route.abort();
        if (url.pathname === '/') {
          return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/test.css"><div id="root"></div><script src="/test.js"></script></html>' });
        }
        if (assets.has(url.pathname.slice(1))) {
          return route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body: assets.get(url.pathname.slice(1)) });
        }
        if (offline) return route.abort('connectionrefused');
        return route.continue();
      });
      await owner.goto(`${stage.url}/?run=${runId}`);
    }
    const activity = page.getByRole('region', { name: 'Adaptive activity' });
    const filter = activity.getByRole('combobox');
    const next = activity.getByRole('button', { name: 'Next' });
    const refresh = activity.getByRole('button', { name: 'Refresh' });
    await page.getByText('Incomplete: some of this objective was not measured.').waitFor();
    await filter.focus();
    await page.keyboard.press('h');
    await page.keyboard.press('Enter');
    await activity.getByText(/Page 1 of 2 · 11 records/).waitFor();
    assert.ok(await filter.evaluate(element => element === document.activeElement));
    hold(12);
    await next.focus();
    await page.keyboard.press('Enter');
    await activity.getByText(/Page 2 of 2 · 11 records/).waitFor();
    assert.ok(await next.evaluate(element => element === document.activeElement), 'last page should preserve keyboard focus');
    await activity.getByText('Obligation: R1', { exact: true }).waitFor();

    offline = true;
    await refresh.focus();
    await page.keyboard.press('Enter');
    await activity.getByRole('alert').filter({ hasText: 'may be out of date' }).waitFor();
    assert.ok(await refresh.evaluate(element => element === document.activeElement), 'failed refresh should preserve keyboard focus');
    await activity.getByText('Obligation: R1', { exact: true }).waitFor();
    await restart(stage);
    offline = false;
    await refresh.click();
    await activity.getByText(/Page 1 of 2 · 12 records/).waitFor();
    assert.equal(await activity.getByRole('alert').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    const answer = owner => owner.getByRole('textbox', { name: 'Your answer for R1', exact: true });
    const send = owner => owner.getByRole('button', { name: 'Send answer for R1', exact: true });
    await answer(otherOwner).fill('A competing answer');
    await answer(page).fill('Use the final-write guard');
    await send(page).focus();
    await page.keyboard.press('Enter');
    await page.getByText(/Could not send the answer for R1:/).waitFor();
    assert.equal(await answer(page).inputValue(), 'Use the final-write guard');
    await send(page).click();
    await page.getByText('R1: Answer sent', { exact: true }).waitFor();
    await send(otherOwner).click();
    await otherOwner.getByText(/Could not send the answer for R1:/).waitFor();
    await otherOwner.getByText('Your answer: Use the final-write guard', { exact: true }).waitFor();
    assert.deepEqual(requests.map(request => request.status), [201, 200, 409]);
    assert.equal(requests[0].operationId, requests[1].operationId);
    assert.equal(stage.runStore.quality.objectives.answers(runId).length, 1);
    await page.getByText('R2: Waiting for you', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log(`A14 ${width}px: keyboard, paging, reconnect, usage gap and answer replay passed`);
  } finally {
    await context.close();
    await close(stage);
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const width of [1280, 390]) await journey(browser, width);
} finally {
  await browser.close();
}
