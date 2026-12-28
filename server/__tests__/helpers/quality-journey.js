import { expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { buildTemplateDraft } from '../../../shared/workflow-templates.mjs';
import { createQualityLinks } from '../../pipelines/quality-links.js';
import { createTeamStore } from '../../pipelines/library-store.js';
import { createRunStore } from '../../pipelines/run-store.js';

const require = createRequire(import.meta.url);
const base = '/api/pipelines';
const quality = base + '/improvements/quality';
const candidateDigest = 'a'.repeat(64);
export async function journeyUi() {
  const result = await require('esbuild').build({
    bundle: true,
    write: false,
    outdir: 'out',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: {
      loader: 'jsx',
      resolveDir: fileURLToPath(new URL('../../../client/src/', import.meta.url)),
      contents: `
 import React from 'react';
 import {createRoot} from 'react-dom/client';
 import Preview from './components/pipelines/DependencyPreview';
 import Links from './components/pipelines/builder/ImprovementsLinks';
 import {startRun} from './utils/pipelinesApi';
 const root=createRoot(document.getElementById('root'));
 window.preview=intent=>root.render(<Preview intentKey={JSON.stringify(intent)} onResult={(_,preflight)=>{window.decision=preflight}}/>);
 window.launch=intent=>startRun({...intent,preflight:window.decision});
 window.findings=id=>root.render(<Links id={id} onSaved={()=>{}}/>);
 `,
    },
  });
  return result.outputFiles.find((f) => f.path.endsWith('.js')).text;
}

async function openBrowser(server, width) {
  const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(4000);
    const origin = 'http://127.0.0.1:' + server.address().port;
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body: '<body><main id="root"></main></body>' });
      return route.continue();
    });
    await page.goto(origin);
    await page.addScriptTag({ content: await journeyUi() });
    return { page, browser };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

async function browserDecision(page, intent) {
  await page.evaluate((intent) => window.preview(intent), intent);
  await page.getByRole('combobox').selectOption('replace');
  await page.getByPlaceholder('Reason for this decision').fill('Contract offline');
  await page
    .getByPlaceholder('Equivalent check and expected result')
    .fill('Replay fixture and compare report');
  await page.getByRole('button', { name: 'Rescan dependencies' }).click();
  await page.getByRole('region', { name: 'Dependency checks' }).getByText('Ready to start', { exact: true }).waitFor();
  return page.evaluate(() => window.decision);
}
async function browserCorrection(page, id) {
  await page.evaluate((id) => window.findings(id), id);
  await page.getByRole('button', { name: 'Linked findings' }).click();
  await page.getByLabel('Original delivery').selectOption({ index: 1 });
  await page.getByLabel('Defect key').fill('schema');
  await page.getByLabel('Affected check').fill('R1');
  await page.getByLabel('Severity').selectOption('high');
  await page.getByLabel('What failed').fill('Consumer rejected report');
  for (const name of ['Propose link', 'Confirm link', 'Retract link']) {
    const button = page.getByRole('button', { name, exact: true });
    await button.waitFor();
    await page.getByLabel('Reason', { exact: true }).fill('Reviewed original');
    await page.getByLabel('Proof reference').fill('Replay R1');
    if (name === 'Confirm link') await page.getByRole('checkbox').check();
    await button.press('Enter');
  }
  await page.getByText('Re-propose link').waitFor();
}

export async function exerciseJourney(setup, taskId, width) {
  const links = {},
    outcomes = [];
  const ctx = await setup({
    routerDeps: {
      links,
      improvements: { outcomes: () => outcomes, calls: () => [], isDelivery: () => true },
      teamScoring: { trials: {}, observations: () => [] },
    },
  });
  ctx.seedTask();
  const workflow = ctx.workflowStore.create(buildTemplateDraft('quick-change'));
  const teamId = createTeamStore(ctx.db).list()[0].id;
  const intent = ctx.body({
    teamId,
    workflowId: workflow.id,
    taskId,
    input: 'Critical dependency: consumer schema',
  });
  const post = (path, body) =>
    request(ctx.app)
      .post(base + path)
      .set('Origin', 'http://localhost')
      .set('Sec-Fetch-Site', 'same-origin')
      .send(body);
  const preview = (decisions) => post('/runs/preflight', { intent, decisions, additions: [] }).expect(200);
  const first = await preview([]);
  expect(first.body.pendingCount).toBe(1);
  await post('/runs', intent).expect(409);
  expect(ctx.scheduled).toHaveLength(0);
  const { page, browser } = width ? await openBrowser(ctx.app, width) : {};
  try {
    const decisions = [
      {
        id: first.body.data[0].id,
        action: 'replace',
        reason: 'Contract offline',
        value: 'Replay fixture and compare report',
      },
    ];
    const preflight = page
      ? await browserDecision(page, intent)
      : { digest: (await preview(decisions)).body.digest, decisions, additions: [] };
    const start = () => post('/runs', { ...intent, preflight });
    await post('/runs', { ...intent, preflight: { ...preflight, digest: 'f'.repeat(64) } }).expect(409);
    const started = page
      ? await page.evaluate((intent) => window.launch(intent), intent)
      : (await start().expect(201)).body;
    await start().expect(200);
    expect(ctx.scheduled).toHaveLength(1);
    const originRun = started.id;
    const store = ctx.runStore;
    const snapshot = store.quality.latestSnapshot(originRun);
    expect(snapshot.body.decisions).toEqual(decisions);
    const finish = (id, at) =>
      store.update(id, {
        status: 'complete',
        finishedAt: at,
        steps: store.get(id).steps.map((s) => ({ ...s, status: 'complete', finishedAt: at })),
      });
    const at = new Date().toISOString();
    for (const [kind, body] of [
      [
        'check',
        { version: 1, checkId: 'R1', outcome: 'pass', snapshotDigest: snapshot.digest, candidateDigest },
      ],
      [
        'closure',
        {
          version: 1,
          stepIndex: 0,
          attempt: 1,
          status: 'verified',
          stage: 'completion',
          candidateDigest,
          route: null,
          reasons: [],
          deferrals: [],
        },
      ],
    ])
      store.quality.appendEvent({
        runId: originRun,
        snapshotId: snapshot.id,
        kind,
        body,
        actor: 'server',
        dedupeKey: randomUUID(),
      });
    finish(originRun, at);
    outcomes.push({
      id: originRun,
      workflowId: workflow.id,
      revision: 1,
      at,
      status: 'complete',
      elapsedMs: 25,
      assessment: { status: 'waiting' },
    });
    const report = ctx.workflowStore.create(buildTemplateDraft('review-only'));
    const source = await post('/runs', {
      ...intent,
      requestId: 'review-source',
      workflowId: report.id,
      startIn: 'mobile-app',
      input: 'Review ' + originRun,
    }).expect(201);
    const sourceRun = source.body.id;
    expect(store.get(sourceRun).worktreePath).not.toBe(store.get(originRun).worktreePath);
    finish(sourceRun, new Date(Date.now() + 1).toISOString());
    const projections = [];
    const reopen = () =>
      createQualityLinks({
        db: ctx.db,
        runs: createRunStore(ctx.db),
        onChange: ({ after }) => projections.push(after.length),
      });
    Object.assign(links, reopen());
    expect(links.candidates(sourceRun)).toHaveLength(1);
    const fields = {
      originRun,
      sourceRun,
      candidateDigest,
      checkId: 'R1',
      findingKey: 'schema',
      reason: 'Reviewed original',
      proof: 'Replay R1',
      severity: 'high',
      failure: 'Consumer rejected report',
      phase: null,
      risk: null,
      cause: null,
      prevention: null,
    };
    const write = (action, expectedRevision) =>
      request(ctx.app)
        .post(quality + '/links')
        .set('Origin', 'http://localhost')
        .set('Sec-Fetch-Site', 'same-origin')
        .send({ ...fields, action, expectedRevision, operationId: randomUUID() });
    await request(ctx.app)
      .post(quality + '/links')
      .send({ ...fields, actor: 'owner', action: 'propose', operationId: randomUUID(), expectedRevision: 0 })
      .expect(403);
    if (page) await browserCorrection(page, sourceRun);
    else {
      await write('propose', 0).expect(201);
      Object.assign(
        links,
        createQualityLinks({
          db: ctx.db,
          runs: store,
          onChange: () => {
            throw new Error('Projection failed');
          },
        }),
      );
      await write('confirm', 1).expect(500);
      expect(reopen().history()).toHaveLength(1);
      Object.assign(links, reopen());
      const results = await Promise.all([write('confirm', 1), write('confirm', 1)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(reopen().active(originRun)).toHaveLength(1);
      await write('retract', 2).expect(201);
    }
    expect(
      reopen()
        .history()
        .map((r) => r.status),
    ).toEqual(['proposed', 'confirmed', 'retracted']);
    expect(reopen().active(originRun)).toEqual([]);
    expect(projections).toEqual([1, 0]);
  } finally {
    await browser?.close();
  }
}
