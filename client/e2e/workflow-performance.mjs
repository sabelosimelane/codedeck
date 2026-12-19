// Run with Node 22, Playwright and Chrome. Browser traffic stays in the fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import express from 'express';
import request from 'supertest';
import { scorePerformance } from '../../server/pipelines/workflow-performance.js';
import { mountPerformance } from '../../server/routes/workflow-performance.js';
import { parseCollectionQuery } from '../../server/routes/collection-query.js';

const asOf = '2026-01-19T10:00:00.000Z';
const workflowId = randomUUID();
const rows = Array.from({ length: 15 }, (_, i) => ({
  id: randomUUID(),
  workflowId,
  revision: 3,
  purpose: 'work',
  name: 'Feature delivery',
  status: 'complete',
  stopReason: null,
  updatedAt: new Date(Date.parse(asOf) - i * 3600000).toISOString(),
  quality: i === 0 ? 'risk' : 'verified',
  issue: i === 0 ? 'Deferred checks' : null,
  activeMs: 480000 + i * 60000,
  waitMs: 60000,
  loops: i % 2,
}));
const live = {
  ...rows[0],
  id: randomUUID(),
  status: 'running',
  quality: 'open',
  issue: null,
  activeMs: 1200000,
};
const groups = scorePerformance(
  [live, ...rows, { ...rows[1], id: randomUUID(), purpose: 'eval', quality: 'unknown' }],
  [],
);
const app = express();
const fieldError = (field) => new Error('Invalid ' + field);
mountPerformance({
  router: app,
  monitor: { read: () => ({ asOf, groups }) },
  route: (fn) => fn,
  fieldError,
  queryFor: (req, spec) => parseCollectionQuery(req.query, spec, fieldError),
  PipelineError: Error,
});
const bundle = await build({
  stdin: {
    contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import './src/styles/global.css';
      import {PerformanceProvider} from './src/components/pipelines/PerformanceSignals.jsx';
      import WorkflowList from './src/components/pipelines/WorkflowList.jsx';
      import TaskView from './src/components/tasks/TaskView.jsx';
      import Sidebar from './src/components/Sidebar.jsx';
      import {ToastProvider} from './src/components/ToastContext.jsx';
      const workflows = [{id:'${workflowId}',revision:3,kind:'other',name:'Feature delivery',nodes:[
        {name:'Develop',role:'Developer',repeat:{mode:'once'}}
      ]}];
      const run = { id:'${live.id}', status:'running', workflowName:'Feature delivery', currentStepIndex:0,
        createdAt:'${asOf}', updatedAt:'${asOf}', finishedAt:null, notesDir:'.codedeck/runs/example',
        actions:{stop:true}, progress:null, worktree:{path:'/tmp/example',branch:'example',state:'external',detail:null},
        steps:[{index:0,kind:'node',name:'Develop',status:'running',sessionId:null,agentName:'Example',
          priorSessionIds:[],attempt:1,iteration:1,roundsCompleted:0,elapsedMs:1200000,startedAt:'${asOf}',
          finishedAt:null,repeat:{mode:'once'},note:null,notePath:null,readOnly:false,approval:false}]
      };
      createRoot(document.querySelector('main')).render(
        React.createElement(ToastProvider,{},React.createElement(PerformanceProvider,{},
          React.createElement(Sidebar,{activeProjects:[],shelvedProjects:[],sessionStatus:new Map()}),
          React.createElement(WorkflowList,{workflows}),
          React.createElement(TaskView,{run,openSessionIds:new Set(),title:'Sample task',tooltip:'Example'})
        ))
      );`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
  },
  bundle: true,
  outfile: 'test.js',
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
});
const assets = new Map(bundle.outputFiles.map((f) => [f.path.split('/').at(-1), f.text]));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage();
  const errors = [];
  page.setDefaultTimeout(5000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.hostname, 'codedeck.test');
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><main></main><link rel="stylesheet" href="/test.css"><script src="/test.js"></script>',
      });
    if (assets.has(url.pathname.slice(1)))
      return route.fulfill({
        contentType: url.pathname.endsWith('css') ? 'text/css' : 'text/javascript',
        body: assets.get(url.pathname.slice(1)),
      });
    if (url.pathname.startsWith('/api/pipelines/improvements/performance')) {
      const { status, body } = await request(app).get(url.pathname + url.search);
      return route.fulfill({ status, json: body });
    }
    if (url.pathname.endsWith('/improvements/status'))
      return route.fulfill({
        json: {
          configured: true,
          dailyBudget: 10,
          modelRevision: 0,
          model: 'test',
          agentId: workflowId,
          provider: 'codex',
          effort: null,
          reviewerRevision: 1,
          queued: 0,
        },
      });
    if (url.pathname.endsWith('/settings'))
      return route.fulfill({
        json: {
          revision: 1,
          setupAgentId: null,
          setupEffort: null,
          defaultBaseBranch: null,
          timeouts: {
            agentReadySeconds: 120,
            resetSettleSeconds: 15,
            finalSignalIdleSeconds: 24,
            lostPromptSeconds: 30,
            stallWarningMinutes: 15,
          },
        },
      });
    return route.fulfill({ json: { data: [], page: { hasNextPage: false } } });
  });
  await page.goto('http://codedeck.test/');
  await page
    .locator('.pipeline-item')
    .getByText(/Action needed.*100% complete.*10m 0s/)
    .waitFor();
  await page
    .locator('.task-view-header')
    .getByText(/Slow run.*20m 0s active vs 10m 0s median/)
    .waitFor();
  for (const [container, name] of [
    ['.task-view-header', /Performance.*Revision 3/],
    ['.pipeline-item', /Revision history/],
  ]) {
    const panel = page.locator(container);
    const button = panel.getByRole('button', { name });
    await button.click();
    await panel.getByRole('table', { name: 'Revision history' }).waitFor();
    await panel.getByText('Hypothesis', { exact: true }).waitFor();
    if (process.env.PERFORMANCE_SCREENSHOT)
      await panel
        .locator('.workflow-analysis')
        .screenshot({ path: process.env.PERFORMANCE_SCREENSHOT + container.slice(1) + '.png' });
    if (container === '.pipeline-item') {
      await page.getByRole('dialog', { name: 'Feature delivery revision history' }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
    } else await button.click();
  }
  await page.getByRole('button', { name: /Performance.*1 workflow needs attention/ }).click();
  await page.getByText('Action needed', { exact: true }).filter({ visible: true }).first().waitFor();
  await page.getByRole('button', { name: 'Show runs' }).first().click();
  await page.getByText('Deferred checks', { exact: true }).waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator('.imp-page').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    assert.equal(
      await page.locator('.workflows-screen-header').evaluate((el) => el.scrollWidth <= el.clientWidth),
      true,
    );
    if (process.env.PERFORMANCE_SCREENSHOT)
      await page.screenshot({ path: process.env.PERFORMANCE_SCREENSHOT + width + '.png' });
  }
  await page.getByRole('button', { name: 'Next runs' }).click();
  await page.getByText(rows.at(-1).id).waitFor();
  await page.getByRole('combobox', { name: 'Purpose', exact: true }).selectOption('eval');
  await page.getByText('Revision 3 · Evaluation').waitFor();
  assert.equal(await page.getByRole('region', { name: 'Feature delivery' }).count(), 1);
  await page.getByRole('button', { name: 'Improvements', exact: true }).click();
  const queue = page.getByRole('region', { name: 'Continuous improvement' });
  await queue.getByRole('button', { name: /Feature delivery.*Revision 3/ }).click();
  await queue.getByText('Target', { exact: true }).waitFor();
  await queue.getByRole('button', { name: 'Show runs' }).click();
  await queue.getByText('Deferred checks', { exact: true }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Workflow performance passed in Chrome at 1280 and 390 px');
} finally {
  await browser.close();
}
