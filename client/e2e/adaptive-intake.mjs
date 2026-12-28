// Run with Node 22, Playwright and Chrome: node client/e2e/adaptive-intake.mjs
// PLAYWRIGHT_PACKAGE names the package or its folder when Node cannot find playwright-core itself.
// The real Run workflow dialog over the real routes, stores, a temporary Git repository and SQLite file,
// with a scripted terminal, at desktop and phone width. What was shown is compared with what was stored.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { TODO, close, startStage } from '../../server/__tests__/helpers/adaptive-intake-journey.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PACKAGE || 'playwright-core');
const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 900 }, { name: 'phone', width: 390, height: 844 }];
const PROJECT = 'Demo';
const BUTTON = 'Change the Save button label to Store';
// Crews are not what this journey proves: the dialog reads them as switched off.
const NO_ASSIGNMENT = { enabled: false, revision: null, providers: [{ id: 'claude', efforts: [] }], profiles: {}, example: {} };

const bundle = await build({
  stdin: {
    contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import './src/styles/global.css';
      import RunWorkflowDialog from './src/components/pipelines/RunWorkflowDialog.jsx';
      import { ToastProvider } from './src/components/ToastContext.jsx';
      import { startRun } from './src/utils/pipelinesApi.js';
      function Harness() {
        const [open, setOpen] = useState(false);
        return <ToastProvider>
          <button type="button" onClick={() => setOpen(true)}>Open Run workflow</button>
          {open && <RunWorkflowDialog projectName={new URLSearchParams(location.search).get('project')} planDelay={0}
            onClose={() => setOpen(false)} onStart={run => startRun({ ...run, project: new URLSearchParams(location.search).get('project') })} />}
        </ToastProvider>;
      }
      createRoot(document.querySelector('#root')).render(<Harness />);`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'jsx',
  },
  bundle: true, outfile: 'test.js', write: false, jsx: 'automatic', loader: { '.svg': 'dataurl', '.png': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
const assets = new Map(bundle.outputFiles.map(file => [`/${file.path.split('/').at(-1)}`, file.text]));

async function withStage(browser, viewport, scenario) {
  const stage = await startStage();
  let closing;
  const closeStage = () => closing ??= close(stage);
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const problems = [];
    let held = null;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== stage.url) { problems.push(`left the stage: ${url.origin}`); return route.abort(); }
      if (url.pathname === '/') {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/test.css"><div id="root"></div><script src="/test.js"></script></html>' });
      }
      if (assets.has(url.pathname)) return route.fulfill({ contentType: url.pathname.endsWith('css') ? 'text/css' : 'text/javascript', body: assets.get(url.pathname) });
      if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
      if (url.pathname === '/api/crew-settings') return route.fulfill({ json: NO_ASSIGNMENT });
      if (!url.pathname.startsWith('/api/pipelines/') && !url.pathname.startsWith('/api/tasks/')) {
        problems.push(`unexpected ${url.pathname}`);
        return route.abort();
      }
      if (held && url.pathname === '/api/pipelines/runs/preflight') await held.promise;
      return route.continue();
    });

    const dialog = page.getByRole('dialog', { name: 'Run workflow' });
    const picker = dialog.getByRole('combobox', { name: 'Workflow' });
    const start = dialog.getByRole('button', { name: 'Start', exact: true });
    const ready = () => dialog.locator('button:not([disabled])', { hasText: /^Start$/ }).waitFor();
    const describe = text => dialog.getByLabel('Input', { exact: true }).fill(text);
    const attach = text => dialog.locator('input[type="file"]').setInputFiles({ name: 'report.md', mimeType: 'text/markdown', buffer: Buffer.from(text) });
    const fits = async () => assert.deepEqual(await page.evaluate(() => [document.documentElement,
      ...document.querySelectorAll('[role="dialog"], [data-testid="adaptive-preview"]')]
      .filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.className || element.tagName)),
    [], `${viewport.name}: wider than its place`);
    const open = async workflowId => {
      await page.getByRole('button', { name: 'Open Run workflow' }).click();
      await picker.waitFor();
      assert.notEqual(await picker.inputValue(), stage.adaptive.id, 'the Adaptive workflow is preselected');
      await picker.selectOption(workflowId);
    };
    const hold = () => {
      let release;
      held = { promise: new Promise(resolve => { release = resolve; }) };
      return () => { held = null; release(); };
    };

    await page.goto(`${stage.url}/?project=${PROJECT}`);
    await scenario({ stage, page, dialog, start, ready, describe, attach, fits, open, hold, closeStage });
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
    await closeStage();
  }
}

const REQUESTS = [
  { name: 'button change', input: () => BUTTON, intent: 'deliver', words: 'Deliver', count: 1, keyboard: true },
  { name: 'diagnosis', input: () => 'Investigate why the export fails', intent: 'diagnose', words: 'Diagnosis only', count: 1 },
  { name: 'repeated report', input: () => '- Export fails\n- Export fails\n- The title wraps', intent: 'deliver', words: 'Deliver', count: 3 },
  { name: 'two-phase todo', input: () => TODO, intent: 'deliver', words: 'Deliver', phase: /Phase 1/ },
];

const requestScenario = request => async ({ stage, page, dialog, start, ready, describe, fits, open }) => {
  await open(stage.adaptive.id);
  await describe(request.input());
  await ready();
  assert.equal(await dialog.getByTestId('adaptive-intent').innerText(), request.words);
  const shown = (await dialog.getByTestId('adaptive-obligations').getByRole('listitem').allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim());
  if (request.count) assert.equal(shown.length, request.count);
  if (request.phase) assert.match(await dialog.getByTestId('adaptive-phase').innerText(), request.phase);
  else assert.equal(await dialog.getByTestId('adaptive-phase').count(), 0);
  const limits = await dialog.getByTestId('adaptive-limits').innerText();
  assert.match(await dialog.getByTestId('adaptive-verifier').innerText(), /Independent verifier: \S/);
  await fits();
  assert.equal(stage.runStore.list().length, 0);
  if (request.keyboard) {
    await dialog.getByLabel('Input', { exact: true }).focus();
    let reached = false;
    for (let i = 0; i < 80 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await start.evaluate(element => element === document.activeElement);
    }
    assert.ok(reached, 'the keyboard does not reach Start');
    await page.keyboard.press('Enter');
  } else {
    await start.click();
  }
  await dialog.waitFor({ state: 'detached' });
  const runs = stage.runStore.list();
  assert.equal(runs.length, 1);
  const { adaptive } = runs[0].definition;
  assert.equal(adaptive.intent, request.intent);
  assert.deepEqual(adaptive.obligations.map(item => `${item.id} ${item.text}`), shown);
  assert.ok(limits.includes(`${adaptive.profile.limits.active} active, ${adaptive.profile.limits.total} in total`));
};

async function replacedAttachment({ stage, dialog, start, ready, describe, attach, open, hold }) {
  await open(stage.adaptive.id);
  await describe(BUTTON);
  await attach('- first');
  await dialog.getByText('report.md').waitFor();
  await ready();
  const release = hold();
  await dialog.getByRole('button', { name: 'Remove report.md' }).click();
  await attach('- second');
  await dialog.getByText('report.md').waitFor();
  assert.equal(await start.isDisabled(), true);
  assert.equal(stage.runStore.list().length, 0);
  release();
  await ready();
  assert.equal(stage.runStore.list().length, 0);
}

// A real capability failure: a diagnosis in Main while Main has uncommitted changes.
async function capabilityFailure({ stage, dialog, start, describe, fits, open }) {
  writeFileSync(path.join(stage.repo, 'uncommitted.txt'), 'work in progress');
  await open(stage.adaptive.id);
  await dialog.getByRole('radio', { name: 'Main' }).click();
  await describe('Investigate why the export fails');
  await dialog.getByRole('alert').filter({ hasText: 'without uncommitted changes' }).waitFor();
  assert.equal(await start.isDisabled(), true);
  assert.equal(await dialog.getByTestId('adaptive-preview').count(), 0);
  await fits();
  assert.equal(stage.runStore.list().length, 0);
}

async function ordinaryControl({ stage, dialog, start, ready, describe, open }) {
  await open(stage.legacy.id);
  await describe(BUTTON);
  await ready();
  assert.equal(await dialog.getByTestId('adaptive-preview').count(), 0);
  await start.click();
  await dialog.waitFor({ state: 'detached' });
  const [run] = stage.runStore.list();
  assert.equal(run.definition.adaptive, undefined);
}

async function withBrowser(run) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try { await run(browser); }
  finally { await browser.close(); }
}

async function closeDuringDiagnosis(context) {
  const { stage, closeStage } = context;
  const start = stage.engine.start;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let execution;
  stage.engine.start = runId => {
    const attempt = start(runId);
    execution = Promise.all([attempt, release.promise]);
    entered.resolve();
    return execution;
  };
  await requestScenario(REQUESTS.find(request => request.intent === 'diagnose'))(context);
  await entered.promise;
  const serverClosed = new Promise(resolve => stage.server.once('close', resolve));
  const closing = closeStage();
  try {
    await serverClosed;
    await nextTurn();
    assert.equal(stage.db.open, true, 'the database must stay open until the engine attempt settles');
  } finally {
    release.resolve();
    await Promise.allSettled([execution, closing]);
  }
  await execution;
}

if (process.env.NODE_TEST_CONTEXT) {
  test('keeps the stage open after Start of a diagnosis', () => withBrowser(browser =>
    withStage(browser, VIEWPORTS[0], closeDuringDiagnosis)));
  test('keeps the stage open among three concurrent Chrome journeys', () => withBrowser(async browser => {
    const results = await Promise.allSettled([
      withStage(browser, VIEWPORTS[0], closeDuringDiagnosis),
      withStage(browser, VIEWPORTS[1], replacedAttachment),
      withStage(browser, VIEWPORTS[0], replacedAttachment),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }));
  test('closes cleanly with a replaced attachment and no Start', () => withBrowser(browser =>
    withStage(browser, VIEWPORTS[0], replacedAttachment)));
} else {
  await withBrowser(async browser => {
    for (const viewport of VIEWPORTS) {
      for (const request of REQUESTS) await withStage(browser, viewport, requestScenario(request));
      for (const scenario of [replacedAttachment, capabilityFailure, ordinaryControl]) await withStage(browser, viewport, scenario);
      console.log(`${viewport.name} (${viewport.width}px): passed`);
    }
  });
}
