import ImprovementProposal from "../ImprovementProposal";
import React from 'react';
import { afterEach, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import Improvements from '../Improvements';

vi.mock('../../../ToastContext', () => ({ useToast: () => ({ showToast() {} }) }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('opens the records counted by a card and shows unavailable historical time', async () => {
  const id = '6d079853-3e6a-474e-a094-2ff23cf81ea3',
    workflowId = '88c09e87-e36c-4e50-9f39-461b9b15783a';
  const at = new Date().toISOString();
  const row = {
    id,
    workflowId,
    name: 'Bug fix',
    revision: 2,
    project: 'Demo',
    at,
    createdAt: at,
    status: 'complete',
    flags: ['proofGap'],
    activeMs: null,
    waitMs: null,
    elapsedMs: 300,
    launches: 1,
    loops: 1,
    finalNote: true,
    workload: null,
    steps: [{ name: 'Verify', elapsedMs: 300, activeMs: null, launches: 1, loops: 1 }],
    signals: [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => ({
      ok: true,
      json: async () =>
        String(url).includes('/status')
          ? {
              configured: true,
              dailyBudget: 10,
              modelRevision: 0,
              model: 'test',
              agentId: '11111111-1111-4111-8111-111111111111',
              provider: 'codex',
              effort: null,
              reviewerRevision: 1,
              queued: 0,
            }
          : { data: String(url).includes('/outcomes') ? [row] : [], page: { hasNextPage: false } },
    })),
  );
  render(<Improvements workflows={[{ id: workflowId, name: 'Bug fix', revision: 2 }]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Flagged proof gaps/i }));
  expect(await screen.findByText(/Demo · Bug fix/)).toBeTruthy();
  expect(screen.getAllByText(/Unavailable/i).length).toBeGreaterThan(0);
});
it('saves a dedicated reviewer agent through the revision-fenced API', async () => {
  const agentId = '11111111-1111-4111-8111-111111111111';
  const fetch = vi.fn(async (url, opts) => ({
    ok: true,
    json: async () =>
      String(url).includes('/agents?')
        ? { data: [{ id: agentId, name: 'Codex', launchCommand: 'command codex --model gpt-6-luna', resetCommand: '/clear', revision: 1, createdAt: '2026-11-25T00:00:00.000Z', updatedAt: '2026-11-25T00:00:00.000Z' }], page: { hasNextPage: false } }
        : String(url).includes('/status')
        ? {
            configured: true,
            agentId,
            provider: 'codex',
            model: 'old',
            effort: 'low',
            modelRevision: 4,
            reviewerRevision: 1,
            dailyBudget: 10,
            queued: 0,
          }
        : opts?.method
          ? {}
          : { data: [], page: { hasNextPage: false } },
  }));
  vi.stubGlobal('fetch', fetch);
  render(<Improvements workflows={[]} />);
  fireEvent.click(await screen.findByText('Reviewer model'));
  expect(screen.getByLabelText('Reviewer agent').value).toBe(agentId);
  fireEvent.click(screen.getByRole('button', { name: 'Save reviewer model' }));
  expect(
    fetch.mock.calls.some(
      ([url, opts]) =>
        url.endsWith('/improvements/model') && opts.method === 'PUT' && JSON.parse(opts.body).revision === 4 && JSON.parse(opts.body).agentId === agentId,
    ),
  ).toBe(true);
});

function renderPendingProposal(currentRevision, kind = 'workflow') {
  const workflowId = '88c09e87-e36c-4e50-9f39-461b9b15783a';
  const proposal = {
    id: '6d079853-3e6a-474e-a094-2ff23cf81ea3', workflowId, revision: 2,
    reviewerRevision: 1, at: new Date().toISOString(), status: 'pending',
    reason: null, effectiveAt: null, effectiveRevision: null, evaluation: null, result: null,
    draft: {
      kind, title: 'Update Clarify', reason: 'Check the spec', citations: [workflowId],
      change: 'Read the spec first', step: kind === 'workflow' ? 'Clarify' : null, test: 'Replay the run',
      counterevidence: 'The owner clarified', metric: 'loops', safeguard: 'proofGaps',
    },
  };
  vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
    if (opts?.method === 'POST') {
      return { ok: false, status: 409, json: async () => ({ message: 'Workflow revision changed. Review fresh evidence.' }) };
    }
    const body = url.endsWith('/status')
      ? { configured: true, agentId: '11111111-1111-4111-8111-111111111111', provider: 'codex', model: 'test', effort: null, modelRevision: 1, reviewerRevision: 1, dailyBudget: 10, queued: 0 }
      : { data: url.includes('/proposals') ? [proposal] : [], page: { hasNextPage: false } };
    return { ok: true, json: async () => body };
  }));
  render(<Improvements workflows={[{ id:'11111111-1111-4111-8111-111111111111', name:'First', revision:1 }, { id: workflowId, name: 'Troubleshoot', revision: currentRevision }]} />);
}

it('explains a stale revision beside experiment guidance and allows dismissal', async () => {
  renderPendingProposal(3);
  const approve = await screen.findByText(/review paired evidence/i);
  expect(approve.closest('article').textContent).toMatch(/revision 3/i);
  fireEvent.change(screen.getByRole('textbox', { name: 'Dismissal reason' }), { target: { value: 'Superseded' } });
  expect(screen.getByRole('button', { name: 'Dismiss' }).disabled).toBe(false);
});

it('keeps runner proposals enabled even when the workflow has moved to a newer revision', async () => {
  renderPendingProposal(4, 'runner');
  const approve = await screen.findByRole('button', { name: 'Approve proposal' });
  expect(approve.disabled).toBe(false);
});

it('routes prompt changes through experiment evidence only', async () => {
  renderPendingProposal(2);
  await screen.findByText(/review paired evidence/i);
  expect(screen.queryByRole('button', {name:'Approve workflow edit'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:/Review paired evidence/i}));
  expect((await screen.findByRole('combobox',{name:'Workflow'})).value).toBe('88c09e87-e36c-4e50-9f39-461b9b15783a');
});

it('shows a server rejection when dismissing', async () => {
  renderPendingProposal(2);
  fireEvent.change(await screen.findByRole('textbox', {name:'Dismissal reason'}), {target:{value:'Changed'}});
  const approve=screen.getByRole('button',{name:'Dismiss'});
  fireEvent.click(approve);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBe('Workflow revision changed. Review fresh evidence.');
  expect(approve.closest('article').contains(alert)).toBe(true);
});

it('groups revisions by task, distinguishes missing and completed reviews and opens linked proof', async () => {
  const workflowId = '88c09e87-e36c-4e50-9f39-461b9b15783a';
  const taskId = 'ba1de771-ae74-404e-bffd-25fd03daefc5';
  const at = new Date().toISOString();
  const rows = ['deferred', 'assessed', null].map((status, i) => ({
    id: '6d079853-3e6a-474e-a094-2ff23cf81ea' + i, workflowId, revision: i + 1,
    name: 'Verify', project: 'Demo', at, createdAt: at, status: i ? 'complete' : 'stopped',
    flags: [], activeMs: null, waitMs: null, elapsedMs: 10, launches: 1, loops: 1,
    finalNote: !!i, workload: null,
    steps: [{ name: 'Test', elapsedMs: 10, activeMs: null, launches: 1, loops: 1 }],
    ...(status && {
      learning: { taskId, candidate: null, urgent: [], repeated: i },
      assessment: { status, reason: i ? 'Review finished' : 'Daily budget exhausted', proposalId: null, nextAt: i ? null : at },
    }),
  }));
  vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () =>
    url.endsWith('/status')
      ? { configured: true, agentId: workflowId, provider: 'codex', model: 'test', effort: null, modelRevision: 1, reviewerRevision: 1, dailyBudget: 10, queued: 1 }
      : url.endsWith(rows[0].id)
        ? { id: rows[0].id, request: 'Fix', finding: null, steps: [{ name: 'Test', prompt: '', notes: [] }],
            ownerAnswers: [], ownerReviews: [], agentDecisions: [], quality: [{ id: 'event:1', text: 'Missing validation' }] }
        : { data: url.includes('/outcomes') ? rows : [], page: { hasNextPage: false } },
  })));
  render(<Improvements workflows={[]} />);
  const group = await screen.findByRole('group', { name: /Task ba1de771/ });
  expect(group.textContent).toContain('r1 · stopped');
  expect(group.textContent).toContain('r2 · complete');
  expect(group.textContent).toContain('Daily budget exhausted');
  expect(group.querySelector('time').dateTime).toBe(at);
  expect(group.textContent).toContain('Assessed · no proposal');
  expect(screen.getByText('Assessment unknown')).toBeTruthy();
  const opener = group.querySelector('button');
  opener.focus();
  fireEvent.click(opener);
  expect(await screen.findByText('Missing validation')).toBeTruthy();
  expect(screen.getByRole('button', {name:'Linked findings'})).toBeTruthy();
  expect(document.activeElement.textContent).toBe('Close evidence');
  fireEvent.click(document.activeElement);
  expect(document.activeElement).toBe(opener);
});

it('shows historical citation revisions and what caused a dependency issue', () => {
  const id = '88c09e87-e36c-4e50-9f39-461b9b15783a';
  render(<ImprovementProposal proposal={{
    revision: 8, status: 'pending', sourceRevisions: { [id]: 3 },
    draft: { kind: 'runner', citations: [id], layer: 'dependency', behaviour: 'Rejected report',
      mechanism: 'Schema mismatch', counterevidence: 'Legacy reports pass' },
  }} />);
  expect(screen.getByRole('button', { name: /88c09e87 · r3/ })).toBeTruthy();
  for (const label of ['Dependency setup', 'Rejected report', 'Schema mismatch', 'Legacy reports pass'])
    expect(screen.getByText(label)).toBeTruthy();
});

it.each(['superseded','applied'])('shows a reconsideration notice on a %s proposal',status=>{
  const reason='Supporting attribution withdrawn. Reconsider this proposal.';
  render(<ImprovementProposal proposal={{status,reason,draft:{citations:[]}}}/>);
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.queryByText(/Dismissal reason/)).toBeNull();
});
