// Run with Node 22, Playwright and Chrome. Browser traffic stays in the fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import express from 'express';
import request from 'supertest';
import { scorePerformance, scorePeriod } from '../../server/pipelines/workflow-performance.js';
import { componentScores } from '../../server/pipelines/component-performance.js';
import { createCrewSettingsRouter } from '../../server/routes/crew-settings.js';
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
const teamId = randomUUID();
const executor = (name, launchCommand) => ({ name, launchCommand, id: randomUUID(), assignment: { agentRevision: 1 } });
const pair = executor('Pair', 'node /tool/codedeck-crew.mjs run --profile demo');
const builder = executor('Builder', 'codex');
const verifier = executor('Reviewer', 'codex');
const work = groups.find(({ card }) => card.revision === 3 && card.purpose === 'work');
const records = work.runs.filter(run => run.window === 'current').map((outcome, i) => {
  const developer = i % 3 === 0 ? pair : builder;
  const start = Date.parse(outcome.updatedAt) - outcome.activeMs - outcome.waitMs;
  const event = (step, attempt, status, ms) => ({ step, attempt, status, at: new Date(start + ms).toISOString() });
  const attempt = (agent, stepIndex, number) => ({
    agentId: agent.id, agentRevision: 1, stepIndex, attempt: number, teamId, teamRevision: 1,
  });
  const attempts = [attempt(developer, 0, 1)];
  const events = [event(0, 1, 'running', 0)];
  if (outcome.loops) {
    attempts.push(attempt(developer, 0, 2));
    events.push(event(0, 2, 'running', 180000));
  }
  attempts.push(attempt(verifier, 1, 1));
  events.push(event(1, 1, 'running', outcome.activeMs - 120000),
    event(1, 1, 'needs_input', outcome.activeMs), event(1, 1, 'complete', outcome.activeMs + outcome.waitMs));
  return {
    outcome, events, history: { teamId, teamName: 'Product', teamRevision: 1, attempts },
    steps: [{ name: 'Develop', agent: developer }, { name: 'Verify', agent: verifier }],
  };
});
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
const crewRunId = randomUUID();
const workflowRunId = rows[0].id;
const origin = { crewRunId, workflowRunId, stepIndex: 0, attempt: 1, round: 1, stopped: 0, limited: 0 };
const members = [
  { ...origin, memberId: 'm2', provider: 'codex', model: 'gpt-6-sol', effort: 'high',
    closed: 4, failed: 0, timedOut: 1, unresolved: 1, effortMs: 210000, errorMs: 45000,
    tokens: 187000, tokenTurns: 3, costUsd: null, costTurns: 0 },
  { ...origin, memberId: 'm1', provider: 'claude', model: 'opus', effort: 'high',
    closed: 4, failed: 1, timedOut: 0, unresolved: 0, effortMs: 210000, errorMs: 15000,
    tokens: 160000, tokenTurns: 4, costUsd: 7.85, costTurns: 4 },
  { ...origin, memberId: 'reporter', provider: 'codex', model: 'gpt-6-sol', effort: 'medium',
    closed: 1, failed: 0, timedOut: 0, unresolved: 0, effortMs: 60000, errorMs: 0,
    tokens: 10000, tokenTurns: 1, costUsd: null, costTurns: 0 },
];
app.use(createCrewSettingsRouter({
  service: {
    read() {}, save() {}, models() {}, performance() {},
    effort(query) {
      assert.deepEqual(query, { page: 0, size: 10, direction: 'desc',
        ...(query.crewRunId ? { crewRunId, workflowRunId: null } : { crewRunId: null, workflowRunId }) });
      return { asOf, page: { currentPage: 0, size: 10, totalPages: 1, totalElements: 3, hasNextPage: false }, data: members };
    },
  },
  pipelineRunStore: {
    participation(id) { assert.equal(id, workflowRunId); return records[0].history; },
    get(id) { assert.equal(id, workflowRunId); return { definition: records[0] }; },
  },
}));
const fieldError = (field) => new Error('Invalid ' + field);
mountPerformance({
  router: app,
  monitor: {
    read: () => ({ asOf, groups }),
    components: ({ runId, ...group }) => {
      assert.deepEqual(group, { workflowId, revision: 3, purpose: 'work' });
      return { asOf, data: componentScores(work.card.name, records, runId) };
    },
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
    if (url.pathname === '/api/crew-performance/quality') {
      const local = url.searchParams.has('crewRunId');
      if (local) assert.equal(url.searchParams.get('crewRunId'), crewRunId);
      else assert.equal(url.searchParams.get('workflowRunId'), workflowRunId);
      const source = url.searchParams.get('source');
      const prevention = { firstRepairs: 1, reopened: 1, executions: 2, repeatMs: 30000, testMs: 2100, untimed: 0 };
      const metrics = { crewMs: 380000, repairMs: 114000, implementationMs: 30000, repeatMs: 0,
        linkedRepairMs: 114000, linkedRepeatMs: 0 };
      const original = {
        crewRunId, memberId: 'm1', round: 1, pieceId: 'P2', stepIndex: 0, attempt: 1,
        agentId: pair.id, agentName: pair.name, agentRevision: 1,
        teamId, teamName: 'Product', teamRevision: 1, provider: 'codex', model: 'example',
      };
      const builderPiece = { ...original, pieceId: 'P8', round: 2, attempt: 2, agentId: builder.id, agentName: builder.name };
      const work = Array.from({ length: 6 }, (_, i) => ({
        id: 'work-' + i, source: 'work', workflowRunId, createdAt: asOf,
        units: ['T' + (i + 1)], commit: 'ab'.repeat(20),
        original: { ...original, pieceId: 'P' + (i + 1), memberId: 'm' + [1, 1, 2, 4, 2, 1][i] },
        internal: i === 1 || i === 3 ? 1 : 0, verifier: i === 2 ? 1 : 0,
      }));
      return route.fulfill({ json: {
        asOf, source, page: { currentPage: 0, size: 10, totalPages: 1,
          totalElements: source === 'work' ? work.length : source && source !== 'pending' ? 1 : 2, hasNextPage: false },
        summary: {
          accountability: { captured: 2, classified: 2, applicable: 2, linked: 2, assignments: 3, pinned: 3,
            confirmed: 1, inferred: 1, unresolved: 2, duplicateMs: 0, complete: false },
          prevention: { ...prevention, failed: 0, stopped: 0, assessedPauses: 0, unnecessaryPauses: 0 }, metrics, originals: 6, firstPass: 3, internalAffected: 2, escaped: 1, internalRepairs: 1, verifierRequests: 1,
          coverage: { complete: 1, partial: 1, unresolved: 0, inheritedOriginals: 0, findings: 3, linkedFindings: 2 },
          traceability: { failedChecks: 2, linkedChecks: 2, followUpPieces: 2, linkedPieces: 2, unmeasuredPieces: 0,
            implementationMs: 30000, supportingMs: 12000, unallocatedMs: 0 },
          unknownOrigins: 0, repairMs: 114000, measuredRepairs: 3, repairPieces: 3, verified: 0, runs: local ? 0 : 1,
          costUsd: 1.25, costTurns: 1, closed: 8, unresolved: 2, costPerVerifiedUsd: null,
        },
        data: source === 'crew' ? [{
          source, id: 'crew:' + crewRunId, label: 'Build a searchable catalog', createdAt: null, originals: 6, firstPass: 3, metrics, prevention,
        }] : source === 'work' ? work : [{
          id: 'repair-1', source: 'internal', workflowRunId, createdAt: asOf, checkId: null, impact: null,
          classification: 'integration', confidence: 'confirmed', needsReview: true, version: 0, reviewed: false,
          link: 'explicit', original, additionalOriginals: [{ ...original, pieceId: 'P4', memberId: 'm4' }],
          attribution: { method: 'reviewed', coverage: 'partial', findings: [
            { category: 'policy', originalIds: [crewRunId + '/P2'] },
            { category: 'test', originalIds: [crewRunId + '/P4'] },
            { category: 'documentation', originalIds: [] },
          ] },
          repair: { ...original, pieceId: 'P7', memberId: 'm3' },
          requestedBy: null, effortMs: 72000,
        }, {
          id: 'repair-2', source: 'verifier', workflowRunId, createdAt: asOf, checkId: 'AC-2', impact: 'product',
          classification: 'implementation', confidence: 'inferred', needsReview: true, version: 0, reviewed: false,
          link: 'path', original: { ...original, memberId: 'm2', pieceId: 'P3', assignmentSource: 'override',
            teamId: null, teamName: null, teamRevision: null, originTeamName: 'Med Tier', originTeamRevision: 8 },
          additionalOriginals: [],
          checkIds: ['AC-2', 'review-1-1-1'], repair: builderPiece,
          followUps: [{ piece: builderPiece, activity: 'implementation', effortMs: 30000 },
            { piece: { ...original, pieceId: 'P9', round: 2, attempt: 2 }, activity: 'test', effortMs: 12000 }],
          requestedBy: { ...original, stepIndex: 1, agentId: verifier.id, agentName: verifier.name,
            crewRunId: null, round: null, pieceId: null, memberId: null, provider: null, model: null },
          effortMs: 30000,
        }].filter(row => source === 'pending' ? row.needsReview : !source || row.source === source),
      } });
    }
    if (url.pathname === '/api/crew-performance') {
      return route.fulfill({ json: {
        asOf, page: { currentPage: 0, size: 10, totalPages: 1, totalElements: 1, hasNextPage: false },
        data: [{
          id: crewRunId, phase: 'Build a searchable catalog', createdAt: new Date(Date.parse(asOf) - 540000).toISOString(),
          status: 'finished', staffing: 'self', rounds: 1, pieces: 9, merged: 5, repairs: 1,
          releases: 2, conflicts: 1, checkFailures: 3, reopenings: 0, finishRefusals: 1,
          closed: 9, unresolved: 1, failed: 1, timedOut: 1, stopped: 0, limited: 0,
          activeMs: 330000, effortMs: 480000, errorMs: 60000, parallelMs: 150000,
          peak: 2, tokens: 357000, tokenTurns: 8, costUsd: 7.85, costTurns: 4,
        }],
      } });
    }
    if (url.pathname.startsWith('/api/pipelines/improvements/performance') || url.pathname === '/api/crew-performance/effort') {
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
  const runDetails = page.getByRole('button', { name: 'Crew effort for ' + workflowRunId });
  await runDetails.click();
  const linked = page.getByRole('table', { name: 'Crew member effort' });
  await linked.getByText('m1', { exact: true }).waitFor();
  assert.equal(await page.locator('.imp-page').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await runDetails.click();
  await linked.waitFor({ state: 'detached' });
  const quality = page.getByRole('button', { name: 'First-pass quality for ' + workflowRunId });
  await quality.click();
  const repairs = page.getByRole('table', { name: 'Repair attribution' });
  await repairs.getByText('P2', { exact: true }).waitFor();
  const firstOriginals = repairs.locator('tbody tr').first().getByRole('cell').first();
  assert.deepEqual(await firstOriginals.locator('strong').allTextContents(), ['P2', 'P4']);
  await repairs.getByText('P7', { exact: true }).waitFor();
  await repairs.getByText('AC-2', { exact: true }).waitFor();
  await repairs.getByText('Reviewer · r1', { exact: true }).waitFor();
  await repairs.getByText('Builder · r1', { exact: true }).waitFor();
  await repairs.getByText('Individual override', { exact: true }).waitFor();
  await repairs.getByText('Workflow team · Med Tier · r8', { exact: true }).waitFor();
  await repairs.getByText('Test · 12s', { exact: true }).waitFor();
  await repairs.getByText('2 failed checks', { exact: true }).click();
  await repairs.getByText('review-1-1-1', { exact: true }).waitFor();
  await page.getByRole('region', { name: 'Verifier follow-up' }).getByText('Supporting work', { exact: true }).waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator('.imp-page').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const panel = page.getByRole('region', { name: 'First-pass quality' });
    assert.equal(await panel.getByText('50%', { exact: true }).count(), 2);
    await panel.getByText('1 complete · 1 partial · 0 unresolved', { exact: true }).waitFor();
    await panel.getByText('2 / 3 findings linked', { exact: true }).waitFor();
    await panel.getByText('Documentation · unassigned', { exact: true }).waitFor();
    assert.equal(await repairs.getByText('Pending review', { exact: true }).count(), 2);
    const prevention = panel.getByRole('region', { name: 'Repair prevention' });
    await prevention.getByText('First repairs reopened').waitFor();
    await prevention.getByText('2 accepted proofs · 2s').waitFor();
    const metrics = panel.locator('dl.perf-metrics > div');
    assert.equal(await metrics.count(), 8);
    if (width === 1280) {
      assert.deepEqual(await metrics.evaluateAll(tiles => Object.values(tiles.reduce((counts, el) => {
        counts[el.offsetTop] = (counts[el.offsetTop] ?? 0) + 1;
        return counts;
      }, {}))), [4, 4], "Keep the eight quality measures in two balanced rows");
    }
    await metrics.getByText('30%', { exact: true }).waitFor();
    await metrics.getByText('0 ms / 30s', { exact: true }).waitFor();
    assert.equal(await panel.getByRole('region', { name: 'Accountability' }).locator('dl > div').count(), 6);
    assert.equal(await metrics.evaluateAll(tiles => tiles[0].offsetTop === tiles[1].offsetTop), true,
      'Keep the measures compact at mobile width');
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await panel.evaluate(el => el.clientWidth <= el.closest('.imp-table').clientWidth), true,
      'Run quality summary must fit the visible panel without scrolling the enclosing table');
    if (process.env.PERFORMANCE_SCREENSHOT) {
      await panel.evaluate(el => el.scrollIntoView({ block: 'start' }));
      await page.screenshot({ path: process.env.PERFORMANCE_SCREENSHOT + 'quality-' + width + '.png' });
    }
  }
  const qualityPanel = page.getByRole('region', { name: 'First-pass quality' });
  await qualityPanel.getByLabel('Show evidence').selectOption('crew');
  const crewGroups = qualityPanel.getByRole('table', { name: 'Quality by Crew' });
  await crewGroups.getByRole('rowheader', { name: 'Build a searchable catalog' }).waitFor();
  await crewGroups.getByText('1m 54s / 6m 20s').waitFor();
  await crewGroups.getByText('1m 54s linked').waitFor();
  assert.equal(await qualityPanel.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await qualityPanel.getByLabel('Show evidence').selectOption('pending');
  await repairs.getByRole('button', { name: 'Review AC-2' }).click();
  const form = qualityPanel.getByRole('form', { name: 'Review AC-2' });
  assert.equal(await form.getByLabel('Original references').inputValue(), crewRunId + '/P3');
  await form.getByLabel('Design pause (optional)').selectOption('useful');
  await form.getByLabel('Reason').fill('Checked the original change against the acceptance criteria.');
  assert.equal(await form.getByRole('button', { name: 'Save review' }).isEnabled(), true);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await qualityPanel.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await form.evaluate(el => el.scrollIntoView({ block: 'center' }));
    if (process.env.PERFORMANCE_SCREENSHOT)
      await page.screenshot({ path: process.env.PERFORMANCE_SCREENSHOT + 'review-' + width + '.png' });
  }
  await form.getByRole('button', { name: 'Cancel' }).click();
  await form.waitFor({ state: 'detached' });
  await quality.click();
  await repairs.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Next runs' }).click();
  await page.getByText(rows.at(-1).id).waitFor();
  const card = page.locator('.perf-card').filter({ hasText: 'Revision 3 · Work' });
  await card.getByRole('button', { name: 'Hide runs' }).click();
  await card.getByRole('button', { name: 'Compare components' }).click();
  const comparison = page.getByRole('table', { name: 'Component comparison' });
  await comparison.getByText(/^Pair · /).waitFor();
  await comparison.getByRole('button', { name: 'Show run IDs for Pair' }).click();
  await comparison.getByRole('button', { name: 'Inspect run ' + rows[0].id }).waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator('.imp-page').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await card.getByText('Component comparison', { exact: true }).evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.ok(await comparison.locator('tbody th').first().evaluate(el => el.clientWidth >= 120),
      'Component names should remain readable on narrow screens');
    if (process.env.PERFORMANCE_SCREENSHOT)
      await page.screenshot({ path: process.env.PERFORMANCE_SCREENSHOT + 'components-' + width + '.png' });
  }
  await comparison.getByRole('button', { name: 'Inspect run ' + rows[0].id }).click();
  await comparison.getByText('0/1', { exact: true }).first().waitFor();
  async function inspectMembers(container) {
    await container.getByRole('button', { name: 'Crew effort' }).click();
    const table = container.getByRole('table', { name: 'Crew member effort' });
    await table.getByText('m2', { exact: true }).waitFor();
    const member = table.locator('tbody tr').first();
    for (const value of ['m2', 'codex · gpt-6-sol · high', 'Step 1 · attempt 1', '21.4% of effort', 'Pair · r1']) {
      assert.ok((await member.innerText()).includes(value), value);
    }
    assert.equal(await member.getByText('Product · r1').count(), 2);
    assert.equal(await member.locator('[title="' + workflowRunId + '"]').count(), 1);
    assert.equal(await member.locator('[title="' + crewRunId + '"]').count(), 1);
    assert.equal(await table.locator('tbody tr').count(), 3);
  }
  await inspectMembers(card);
  await page.getByRole('button', { name: 'All settled runs' }).click();
  await comparison.getByText('8/10', { exact: true }).first().waitFor();
  await page.getByLabel('Component type').selectOption('agent');
  await comparison.getByText(/^Builder · /).waitFor();
  assert.equal(await comparison.getByText(/^Pair · /).count(), 0);
  await page.getByRole('combobox', { name: 'Purpose', exact: true }).selectOption('eval');
  await page.getByText('Revision 3 · Evaluation').waitFor();
  await page.getByRole('combobox', { name: 'Attention' }).selectOption('deferred');
  await page.locator('.perf-card').getByText('Completed with deferred verification', { exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Feature delivery' }).count(), 1);
  await page.getByRole('button', { name: 'Crew', exact: true }).click();
  const crew = page.getByRole('region', { name: 'Build a searchable catalog' });
  await crew.getByText('12.5% of effort').waitFor();
  await crew.getByText('$7.85 · 4/9 turns').waitFor();
  await inspectMembers(crew);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator('.imp-page').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await crew.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await crew.evaluate(el => el.scrollIntoView({ block: 'start' }));
    if (process.env.PERFORMANCE_SCREENSHOT)
      await page.screenshot({ path: process.env.PERFORMANCE_SCREENSHOT + 'crew-' + width + '.png' });
  }
  await crew.getByRole('button', { name: 'First-pass quality' }).click();
  const crewQuality = crew.getByRole('region', { name: 'First-pass quality' });
  await crewQuality.getByText('AC-2').waitFor();
  const filter = crewQuality.getByLabel('Show evidence');
  await filter.selectOption('verifier');
  await crewQuality.getByText('P7', { exact: true }).waitFor({ state: 'detached' });
  await crewQuality.getByText('AC-2').waitFor();
  await crewQuality.getByText('1 internal repair').waitFor();
  await filter.selectOption('work');
  const workTable = crewQuality.getByRole('table', { name: 'Original work' });
  await workTable.getByText('0 Crew · 1 Verify').waitFor();
  assert.equal(await workTable.locator('tbody tr').count(), 6);
  assert.equal(await workTable.getByText('Product · r1').count(), 6);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await crew.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await crewQuality.evaluate(el => el.scrollIntoView({ block: 'start' }));
    if (process.env.PERFORMANCE_SCREENSHOT)
      await page.screenshot({ path: process.env.PERFORMANCE_SCREENSHOT + 'originals-' + width + '.png' });
  }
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
