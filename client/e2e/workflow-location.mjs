// From the repository root, run with Chrome, Playwright and esbuild installed.
// Exercise the real dialog without starting a provider or changing any checkout.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'jsx', contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import './client/src/styles/global.css';
    import { ToastProvider } from './client/src/components/ToastContext.jsx';
    import RunWorkflowDialog from './client/src/components/pipelines/RunWorkflowDialog.jsx';
    createRoot(document.querySelector('main')).render(<ToastProvider>
      <RunWorkflowDialog projectName="Example" planDelay={10} onClose={() => {}} onStart={() => {throw Error('Unexpected run')}} />
    </ToastProvider>);
  ` },
  bundle: true, write: false, outfile: 'fixture.js', loader: { '.js': 'jsx' },
});
const assets = new Map(bundle.outputFiles.map(f => ['/' + f.path.split('/').at(-1), f.text]));
const stamp = { revision: 1, createdAt: '2026-01-03T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z' };
const agent = { ...stamp, id: '11111111-1111-4111-8111-111111111111', name: 'Example', launchCommand: 'agent', resetCommand: '/clear' };
const team = { ...stamp, id: '22222222-2222-4222-8222-222222222222', name: 'Team', members: [{ role: 'Writer', agentId: agent.id }] };
const workflow = { ...stamp, id: '33333333-3333-4333-8333-333333333333', kind: 'other', name: 'Build from spec', description: '', agentsDecide: false, progressFile: 'docs/{input}',
  source: { kind: 'local', id: null, version: null, latestVersion: null, updateAvailable: false, updatedToVersionAt: null, shipped: null },
  nodes: [{ name: 'Write', role: 'Writer', prompt: 'Work', repeat: { mode: 'once' }, askOwner: false, approval: false, readOnly: false }] };
const head = 'a'.repeat(40);
const path = '/example/.codex/worktrees/ca12/sample';
const file = 'docs/todos/2026-01-02-124500-review-replies-and-confirmations.md';
const spec = path + '/' + file.replace('todos/', 'specifications/').replace('.md', '-spec.md');
const list = data => ({ data, page: { currentPage: 0, size: 100, totalElements: data.length, totalPages: 1, hasNextPage: false } });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const width of [1050, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 940 } });
    page.setDefaultTimeout(4500);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let branch = null;
    let preview;
    await page.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      const end = url.pathname.split('/').at(-1);
      if (url.hostname !== 'example.test') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
        '<meta name="viewport" content="width=device-width"><main></main><link rel="stylesheet" href="/fixture.css"><script src="/fixture.js"></script>' });
      if (assets.has(url.pathname)) return route.fulfill({ contentType: end.endsWith('.css') ? 'text/css' : 'application/javascript', body: assets.get(url.pathname) });
      const json = payload => route.fulfill({ json: payload });
      if (end === 'workflows') return json(list([workflow]));
      if (end === 'teams') return json(list([team]));
      if (end === 'agents') return json(list([agent]));
      if (end === 'settings') return json({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, agentPluginsOff: [], revision: 1,
        timeouts: { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 } });
      if (url.pathname.endsWith('/runs/preflight')) {
        preview = req.postDataJSON();
        const data = Array.from({ length: 16 }, (_, i) => ({
          id: String(i), label: 'Live check ' + i, source: 'docs/integration/replies.md:' + (i + 1),
          critical: false, available: false, check: 'Check after the run', reason: 'Left to a person.',
        }));
        return json({ digest: 'b'.repeat(64), ready: true, pendingCount: 0, data, page: { currentPage: 0, size: 20, totalElements: data.length, totalPages: 1, hasNextPage: false } });
      }
      if (end === 'preflight') return json({ project: 'Example', eligible: true, reasons: [], dirty: false, branch: 'main', head });
      if (end === 'worktrees') return json(list([{ path: '/example/sample', name: 'sample', current: true, branch: 'main', dirty: false, selectable: true, reason: null, head }]));
      if (end === 'worktree-candidates') {
        const common = { name: 'sample', repository: 'sample', own: true, head };
        return json(list([{ ...common, path, branch, uncommittedCount: 4, selectable: !!branch,
          reason: branch ? null : { code: 'detached', message: 'No branch.' } },
        { ...common, path: '/example/.codex/worktrees/ab34/sample', branch: 'feature/compare-results', uncommittedCount: 0, selectable: true, reason: null }]));
      }
      if (end === 'worktree-matches' && url.searchParams.get('input') === spec) return json(list([{ path, progressFile: file, input: file.slice(5) }]));
      if (end === 'worktree-branch') {
        branch = req.postDataJSON().branch;
        return json({ worktreePath: path, branch });
      }
      errors.push('Unexpected request ' + url.pathname);
      return route.abort();
    });
    await page.goto('https://example.test');
    const button = name => page.getByRole('button', { name, exact: true });
    await page.getByLabel('Input', { exact: true }).fill(spec);
    await button('Create branch').scrollIntoViewIfNeeded();
    const checkFit = async () => {
      const overflow = await page.locator('.ui-dialog-body, .ui-segment, .worktree-picker').evaluateAll(items =>
        items.filter(item => item.scrollWidth > item.clientWidth + 1).map(item => item.className + ' ' + (item.scrollWidth - item.clientWidth)));
      assert.deepEqual(overflow, [], 'Dialog overflow at width ' + width + ' ' + overflow);
    };
    await checkFit();
    assert.ok(await page.locator('.worktree-title code').evaluate(el => el.clientHeight <= 1.5 * parseFloat(getComputedStyle(el).lineHeight)), 'Keep the worktree ID on one line');
    assert.equal(await button('Start').isDisabled(), true);
    await button('Change location').click();
    await page.getByRole('searchbox').fill('ca12');
    assert.equal(await page.locator('.worktree-choice').count(), 1);
    await button('Choose ' + path).click();
    await button('Create branch').click();
    await checkFit();
    assert.equal(branch, null);
    await button('Confirm branch creation').click();
    await page.locator('button:enabled').filter({ hasText: /^Start$/ }).waitFor();
    assert.equal(branch, 'codex/review-replies-and-confirmations');
    assert.equal(preview.intent.input, file.slice(5));
    assert.equal(preview.intent.worktreePath, path);
    assert.deepEqual(preview.decisions, []);
    const checks = page.getByRole('group', { name: 'Checks for you after the run' });
    const summary = checks.getByText('16 checks for you after the run');
    await summary.waitFor();
    assert.equal(await checks.getByRole('listitem').count(), 0);
    await summary.click();
    assert.equal(await checks.getByRole('listitem').count(), 16);
    await checkFit();
    assert.deepEqual(errors, []);
    await page.close();
    console.log('Workflow location passed at ' + width + 'px');
  }
} finally {
  await browser.close();
}
