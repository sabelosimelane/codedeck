// Run with Node 22, Playwright and Chrome. Browser traffic stays in the fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import express from 'express';
import request from 'supertest';
import { scorePerformance, scorePeriod } from '../../server/pipelines/workflow-performance.js';
import { mountPerformance } from '../../server/routes/workflow-performance.js';
import { parseCollectionQuery } from '../../server/routes/collection-query.js';

const asOf = '2026-01-19T10:00:00.000Z';
const workflowId = randomUUID();
const rows = Array.from({ length: 15 }, (_, i) => ({
  id: randomUUID(),
  workflowId,
  revision: 3,
  stepName: 'Develop',
  purpose: 'work',
  name: 'Feature delivery',
  mode: 'delivery', reportDelivered: false, exceptions: [], findings: 0,
  status: 'complete',
  stopReason: null,
  updatedAt: new Date(Date.parse(asOf) - i * 3600000).toISOString(),
  quality: i < 2 ? 'risk' : 'verified',
  issue: i === 0 ? 'Deferred checks' : i === 1 ? 'Missing review' : null,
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
const allRows = [
  live,
  ...rows,
  { ...rows[0], id: randomUUID(), purpose: 'eval', mode: 'evaluation' },
  { ...rows[1], id: randomUUID(), revision: 2 },
];
const definitions = [{ id: workflowId, revision: 3, name: 'Feature delivery' }];
const groups = scorePerformance(allRows, definitions);
const proposalId = randomUUID();
const plan = {
  workflowId,
  agentId: randomUUID(),
  version: 1,
  revision: 3,
  dailyLimit: 10,
  cases: ['regression', 'control', 'holdout', 'adversarial', 'control'].map((category) => ({
    caseId: randomUUID(),
    category,
  })),
};
const arm = (loops) => ({
  runId: randomUUID(),
  status: 'passed',
  reason: 'Tests passed',
  activeMs: 120000,
  loops,
  launches: 2,
  proofGaps: 0,
  missingFinalNotes: 0,
  checks: [{ id: 'unit', passed: true }],
});
const trial = {
  id: randomUUID(),
  workflowId,
  proposalId,
  revision: 3,
  agentId: plan.agentId,
  agentName: 'Example',
  at: asOf,
  step: 'Develop',
  scope: { tested: ['Develop'], excluded: [] },
  before: 'Develop the feature',
  after: 'Check prerequisites before development',
  status: 'complete',
  verdict: 'recommend',
  reason: '5/5 paired wins',
  pairs: plan.cases.map((c, i) => ({
    ...c,
    name: 'Example ' + i,
    baseCommit: 'a'.repeat(40),
    current: arm(2),
    candidate: arm(1),
  })),
};
const proposal = {
  id: proposalId,
  workflowId,
  revision: 3,
  reviewerRevision: 1,
  at: asOf,
  status: 'pending',
  reason: null,
  effectiveAt: null,
  effectiveRevision: null,
  result: null,
  evaluation: null,
  draft: {
    kind: 'workflow',
    title: 'Reduce rework',
    reason: 'Repeated loops',
    citations: [rows[0].id],
    change: trial.after,
    step: trial.step,
    test: 'Check setup failure',
    counterevidence: 'Setup already complete',
    metric: 'loops',
    safeguard: 'proofGaps',
  },
};
let approval;
const app = express();
const fieldError = (field) => new Error('Invalid ' + field);
mountPerformance({
  router: app,
  monitor: {
    read: () => ({ asOf, groups }),
    readPeriod: (period) => ({ asOf, groups: scorePeriod(allRows, definitions, period) }),
  },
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
          agentPluginsOff: [],
          timeouts: {
            agentReadySeconds: 120,
            resetSettleSeconds: 15,
            finalSignalIdleSeconds: 24,
            lostPromptSeconds: 30,
            stallWarningMinutes: 15,
          },
        },
      });
    if (url.pathname.endsWith('/plan/' + workflowId)) return route.fulfill({ json: { plan, issue: null } });
    if (url.pathname.endsWith('/' + trial.id + '/approve')) {
      approval = route.request().postDataJSON();
      return route.fulfill({ json: { approved: true } });
    }
    const data = url.pathname.endsWith('/workflows')
      ? [
          {
            id: workflowId,
            name: 'Feature delivery',
            kind: 'other',
            description: '',
            revision: 3,
            agentsDecide: false,
            progressFile: null,
            createdAt: asOf,
            updatedAt: asOf,
            source: {
              kind: 'local',
              id: null,
              version: null,
              latestVersion: null,
              updatedToVersionAt: null,
              updateAvailable: false,
              shipped: null,
            },
            nodes: [
              {
                name: 'Develop',
                role: 'Developer',
                prompt: trial.before,
                readOnly: false,
                approval: false,
                askOwner: false,
                repeat: { mode: 'once' },
              },
            ],
          },
        ]
      : url.pathname.endsWith('/experiments')
        ? [trial, { ...trial, id: randomUUID(), challengerId: randomUUID(), proposalId: null,
          step: 'Developer', before: 'Example', after: 'DeepSeek', pairs: trial.pairs.map((pair) => ({
            ...pair, current:arm(2), candidate:arm(1)
          })) }]
        : url.pathname.endsWith('/proposals') && url.searchParams.has('workflowId')
          ? [proposal]
          : url.pathname.endsWith('/cases')
            ? plan.cases.map((c, i) => ({
                id: c.caseId,
                name: 'Example ' + i,
                role: 'Developer',
                project: 'Demo',
                revision: 1,
              }))
            : [];
    return route.fulfill({
      json: {
        data,
        page: {
          currentPage: 0,
          size: 100,
          totalElements: data.length,
          totalPages: data.length ? 1 : 0,
          hasNextPage: false,
        },
      },
    });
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
  const alerts = page.getByRole('complementary', { name: 'Workflow alerts' });
  await alerts.getByText(live.id.slice(0, 8)).waitFor();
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
      const dialog = page.getByRole('dialog', { name: 'Feature delivery revision history' });
      await dialog.waitFor();
      const { width, height } = page.viewportSize();
      assert.deepEqual(await dialog.boundingBox(), { x: 0, y: 0, width, height });
      await dialog.getByText('100% (10/10)').waitFor();
      await dialog.getByRole('button', { name: 'All time' }).click();
      await dialog.getByText('100% (15/15)').waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
    } else await button.click();
  }
  await page.getByRole('button', { name: /Performance.*1 workflow needs attention/ }).click();
  await page.getByText('Action needed', { exact: true }).filter({ visible: true }).first().waitFor();
  // The open workflow dialog must not intercept the alert's dismiss button.
  await alerts.getByRole('button', { name: 'Dismiss alert for ' + live.id }).click({ timeout: 3000 });
  await alerts.waitFor({ state: 'hidden' });
  const scope = page.getByRole('combobox', { name: 'Revisions', exact: true });
  assert.equal(await scope.inputValue(), 'current');
  const issues = page.getByRole('list', { name: 'Run issues' });
  await issues.getByText(live.id).waitFor();
  assert.equal(await page.getByText('Historical', { exact: true }).count(), 0);
  await scope.selectOption('history');
  await page.getByText('Revision 2 · Work').waitFor();
  await page.getByText('Historical', { exact: true }).waitFor();
  await scope.selectOption('current');
  await page.locator('.perf-card').filter({ hasText: 'Revision 3 · Work' })
    .getByRole('button', { name: 'Show runs' }).click();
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
  await page.getByRole('combobox', { name: 'Attention' }).selectOption('deferred');
  await page.locator('.perf-card').getByText('Completed with deferred verification', { exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Feature delivery' }).count(), 1);
  await page.getByRole('button', { name: 'Improvements', exact: true }).click();
  const queue = page.getByRole('region', { name: 'Continuous improvement' });
  await queue.getByRole('button', { name: /Feature delivery.*Revision 3/ }).click();
  await queue.getByText('Target', { exact: true }).waitFor();
  await queue.getByRole('button', { name: 'Show runs' }).click();
  await queue.getByText('Deferred checks', { exact: true }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  await page.getByRole('button', { name: 'Experiments', exact: true }).click();
  await page
    .getByText(trial.after, { exact: true })
    .waitFor()
    .catch(async (error) => {
      console.log(await page.locator('.workflow-experiments').innerText());
      throw error;
    });
  await page.getByText('Developer comparison · Example vs DeepSeek').waitFor();
  await page.getByText('Case evidence and run IDs').last().click();
  await page.getByText(trial.pairs[0].candidate.runId, { exact: true }).waitFor();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(
      await page.locator('.workflow-experiments').evaluate((el) => el.scrollWidth <= el.clientWidth),
      true,
    );
  }
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/' + trial.id + '/approve')),
    page.getByRole('button', { name: 'Approve workflow edit' }).click(),
  ]);
  assert.deepEqual(approval, { proposalId });
  assert.deepEqual(errors, []);
  console.log('Workflow performance passed in Chrome at 1280 and 390 px');
} finally {
  await browser.close();
}
