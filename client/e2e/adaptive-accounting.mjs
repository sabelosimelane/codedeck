// Run with Node 22, Playwright and Chrome: node client/e2e/adaptive-accounting.mjs
// PLAYWRIGHT_PACKAGE names the package or its folder when Node cannot find playwright-core itself.
// The real result view and Objectives section over the real routes, collector, stores and a temporary
// SQLite file, at desktop and phone width. Expected figures come from the raw quality_events rows.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  MINUTE, close, finishRun, linkFinding, restart, runStep, scriptTurns, startRun, startStage,
} from '../../server/__tests__/helpers/objective-journey.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PACKAGE || 'playwright-core');
const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 900 }, { name: 'phone', width: 390, height: 844 }];

const bundle = await build({
  stdin: {
    contents: `
      import { createRoot } from 'react-dom/client';
      import './src/styles/global.css';
      import RunObjectivePanel from './src/components/tasks/RunObjectivePanel.jsx';
      import ObjectivePerformance from './src/components/pipelines/builder/ObjectivePerformance.jsx';
      import { Results } from './src/components/pipelines/builder/WorkflowPerformance.jsx';
      import { ToastProvider } from './src/components/ToastContext.jsx';
      const runId = new URLSearchParams(location.search).get('run');
      createRoot(document.querySelector('#root')).render(<ToastProvider><div className="imp-page" style={{ height: '100%' }}><div className="imp-inner">
        <RunObjectivePanel runId={runId} updatedAt="t1" />
        <ObjectivePerformance Results={Results} workflowId="" purpose="" />
      </div></div></ToastProvider>);`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'jsx',
  },
  bundle: true, outfile: 'test.js', write: false, jsx: 'automatic', loader: { '.svg': 'dataurl', '.png': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
const assets = new Map(bundle.outputFiles.map(file => [`/${file.path.split('/').at(-1)}`, file.text]));

/** Two members build from 0 to 6 and 0 to 4 minutes at once, then one agent verifies from 6 to 8. */
async function delivered(stage, { minute = 0, second = minute + 4, ...run } = {}) {
  const runId = startRun(stage, { minute, ...run });
  runStep(stage, runId, 0, minute);
  scriptTurns(stage, runId, [{ member: 'm1', from: minute, to: minute + 6 }, { member: 'm2', from: minute, to: second }]);
  runStep(stage, runId, 1, minute + 6);
  finishRun(stage, runId, minute + 8);
  await stage.collector.sync(runId);
  return runId;
}
async function failed(stage) {
  const runId = startRun(stage, { minute: 1 });
  runStep(stage, runId, 0, 1);
  scriptTurns(stage, runId, [{ member: 'm1', from: 1, to: 4 }]);
  finishRun(stage, runId, 4, { status: null });
  await stage.collector.sync(runId);
  return runId;
}

/** Minutes and turns of these runs, from the stored receipts alone. No agent here works twice at once. */
function fromEvents(stage, ...runIds) {
  const rows = stage.db.prepare('SELECT run_id, kind, body FROM quality_events ORDER BY created_at, seq').all()
    .filter(row => runIds.includes(row.run_id)).map(row => ({ ...row, body: JSON.parse(row.body) }));
  const receipts = rows.filter(row => row.kind === 'measurement');
  const attempt = ({ run_id: runId, body }) => `${runId} ${body.stepIndex} ${body.attempt}`;
  const withMembers = new Set(receipts.filter(row => row.body.source === 'member').map(attempt));
  const replaced = new Set(receipts.map(row => `${row.run_id} ${row.body.supersedes}`));
  const counted = receipts.filter(row => !replaced.has(`${row.run_id} ${row.body.sourceId}`) && !(row.body.container && withMembers.has(attempt(row))));
  const closed = counted.filter(row => row.body.phase === 'closed');
  return {
    minutes: closed.reduce((sum, { body }) => sum + Date.parse(body.endedAt) - Date.parse(body.startedAt), 0) / MINUTE,
    observed: closed.length,
    eligible: new Set(counted.map(row => `${row.run_id} ${row.body.sourceId}`)).size,
    decisions: rows.filter(row => row.kind === 'acceptance').map(row => row.body.decision),
  };
}

async function journey(browser, viewport) {
  const stage = await startStage();
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const problems = [];
    let offline = false;
    page.on('pageerror', error => problems.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== stage.url) { problems.push(`left the stage: ${url.origin}`); return route.abort(); }
      if (url.pathname === '/') {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><link rel="stylesheet" href="/test.css"><div id="root"></div><script src="/test.js"></script></html>' });
      }
      if (assets.has(url.pathname)) return route.fulfill({ contentType: url.pathname.endsWith('css') ? 'text/css' : 'text/javascript', body: assets.get(url.pathname) });
      if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
      if (!url.pathname.startsWith('/api/pipelines/')) { problems.push(`unexpected ${url.pathname}`); return route.abort(); }
      // The browser itself sends Origin and Sec-Fetch-Site, which the routes ask of the owner.
      return offline ? route.abort('connectionrefused') : route.continue();
    });

    const panel = page.getByRole('region', { name: 'Objective result', exact: true });
    const section = page.getByRole('region', { name: 'Objectives', exact: true });
    const button = name => panel.getByRole('button', { name });
    const says = (locator, text) => locator.filter({ hasText: text }).waitFor();
    const owner = text => says(panel.getByTestId('objective-accepted'), text);
    const ratio = async () => (await section.getByTestId('objective-ratio').innerText()).replace(/\s+/g, ' ');
    const tabTo = async locator => {
      for (let i = 0; i < 20; i++) {
        if (await locator.evaluate(element => element === document.activeElement)) return;
        await page.keyboard.press('Tab');
      }
      throw new Error('The keyboard does not reach the control');
    };
    const openSection = async () => {
      await panel.getByTestId('objective-verified').waitFor();
      await tabTo(section.getByRole('button', { name: 'Objectives', exact: true }));
      await page.keyboard.press('Enter');
      await section.getByTestId('objective-ratio').waitFor();
    };
    const show = async runId => { await page.goto(`${stage.url}/?run=${runId}`); await openSection(); };
    const reload = async () => { await page.reload(); await openSection(); };
    /** What is on the screen says what the stored events say, and nothing runs out of the window. */
    const reconcile = async (own, ...others) => {
      const raw = fromEvents(stage, ...own);
      const partial = raw.observed < raw.eligible ? `, incomplete (${raw.observed} of ${raw.eligible} turns)` : '';
      await panel.getByText(`Agent time: ${raw.minutes}m 0s${partial}`, { exact: true }).waitFor();
      const all = fromEvents(stage, ...own, ...others.flat());
      assert.equal(await section.getByTestId('objective-eligible').innerText(), String(1 + others.length));
      assert.match(await ratio(), new RegExp(`(^|\\D)${all.minutes}(\\.0)? agent-minutes ÷`));
      await section.getByText(`${all.observed} / ${all.eligible}`, { exact: true }).first().waitFor();
      const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.imp-page, .task-objective, [aria-label="Objectives"]')]
        .filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.className || element.tagName));
      assert.deepEqual(wide, [], `${viewport.name}: wider than its place`);
      return raw;
    };

    const first = await delivered(stage);
    const second = await failed(stage);
    await show(first);
    await says(panel.getByTestId('objective-verified'), 'Verification: Verified');
    await owner('Not recorded');
    await reconcile([first], [second]);

    // The owner accepts with the keyboard, and it is still accepted after a reload.
    await button('Refresh').focus();
    await tabTo(button('Accept result'));
    await page.keyboard.press('Enter');
    await page.getByText('Result accepted').waitFor();
    await owner('Accepted');
    await reload();
    await owner('Accepted');
    assert.equal((await reconcile([first], [second])).minutes, 12);
    assert.match(await ratio(), /^15(\.0)? agent-minutes per accepted objective 15(\.0)? agent-minutes ÷ 1 qualifying objective$/);

    // A refresh that fails keeps what was read, says so, and lets nothing be decided on it.
    offline = true;
    await button('Refresh').click();
    await says(panel.getByRole('alert'), 'The data shown may be out of date');
    assert.equal(await panel.getAttribute('data-stale'), 'true');
    await panel.getByText('Agent time: 12m 0s', { exact: true }).waitFor();
    assert.equal(await panel.getByRole('textbox', { name: 'Reason for withdrawal' }).isDisabled(), true);
    assert.equal(await button('Withdraw acceptance').isDisabled(), true);
    offline = false;
    await button('Refresh').click();
    await panel.getByRole('alert').waitFor({ state: 'detached' });
    assert.equal(await panel.getAttribute('data-stale'), null);

    // Taken back with the keyboard; the same after the backend opened its database again.
    await button('Refresh').focus();
    await tabTo(panel.getByRole('textbox', { name: 'Reason for withdrawal' }));
    await page.keyboard.type('The total is missing');
    await tabTo(button('Withdraw acceptance'));
    await page.keyboard.press('Enter');
    await owner('Withdrawn · The total is missing');
    await restart(stage);
    await reload();
    await owner('Withdrawn · The total is missing');
    assert.deepEqual((await reconcile([first], [second])).decisions, ['accepted', 'withdrawn']);
    assert.match(await ratio(), /^Undefined\..*÷ 0 qualifying objectives$/);

    // A confirmed later correction reopens the objective, and its effort counts there.
    const correction = await delivered(stage, { minute: 60, input: `Correct what run ${first} delivered` });
    linkFinding(stage, first, correction, 'propose', 0, 70);
    linkFinding(stage, first, correction, 'confirm', 1, 71);
    await reload();
    await says(panel.getByTestId('objective-reopened'), `Reopened: 1 confirmed reopening (high, run ${correction}`);
    await says(panel.getByTestId('objective-verified'), 'Verification: Verified');
    assert.equal((await reconcile([first, correction], [second])).minutes, 24);

    // An interval that never ended is a gap, never a smaller total passed off as whole.
    const open = await delivered(stage, { minute: 120, second: null });
    await show(open);
    await panel.getByText('Incomplete: some of this objective was not measured.').waitFor();
    assert.ok(await panel.getByRole('list', { name: 'Data gaps' }).getByRole('listitem').filter({ hasText: 'endedAt' }).count() > 0);
    const gap = await reconcile([open], [first, correction], [second]);
    assert.equal(gap.eligible - gap.observed, 1);
    assert.match(await ratio(), /^Incomplete\./);

    assert.deepEqual(problems, []);
    assert.deepEqual(stage.warnings, []);
    console.log(`${viewport.name} (${viewport.width}px): passed`);
  } finally {
    await context.close();
    await close(stage);
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const viewport of VIEWPORTS) await journey(browser, viewport);
} finally {
  await browser.close();
}
