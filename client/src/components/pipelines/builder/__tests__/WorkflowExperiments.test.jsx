import React from 'react';
import { afterEach, it, expect, vi } from 'vitest';
import { render as renderPlain, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { ToastProvider } from '../../../ToastContext';
import Improvements from '../Improvements';

// The real provider draws the toasts, so a wrong showToast shape shows up as an empty or green one.
const render = (ui) => renderPlain(ui, { wrapper: ToastProvider });
const toasts = () =>
  [...document.querySelectorAll('.toast-stack > div')].map((toast) => [
    toast.querySelector('span').textContent,
    toast.style.color.match(/toast-(\w+)-text/)[1],
  ]);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const id = (n) => '11111111-1111-4111-8111-' + String(n).padStart(12, '0');
const at = '2026-12-19T11:00:00.000Z';
const workflowId = id(1),
  agentId = id(2),
  proposalId = id(3);
const categories = ['control', 'holdout', 'adversarial', 'regression', 'regression'];
const cases = categories.map((category, i) => ({ caseId: id(i + 6), category }));
const plan = { workflowId, agentId, cases, dailyLimit: 10, revision: 1, version: 1 };
const proposal = {
  id: proposalId,
  workflowId,
  revision: 1,
  reviewerRevision: 1,
  at,
  status: 'pending',
  reason: null,
  effectiveAt: null,
  effectiveRevision: null,
  result: null,
  evaluation: null,
  draft: {
    kind: 'workflow',
    title: 'Inspect first',
    reason: 'Repeated work',
    citations: [id(22)],
    change: 'Read spec first',
    step: 'Verify',
    test: 'Replay',
    counterevidence: 'Sometimes optional',
    metric: 'loops',
    safeguard: 'proofGaps',
  },
};
const arm = (n) => ({
  runId: id(n),
  status: 'passed',
  reason: 'Tests green',
  activeMs: 1200,
  loops: n % 2,
  launches: 1,
  proofGaps: 0,
  missingFinalNotes: 0,
  checks: [{ id: 'proof', passed: true }],
});
const experiment = {
  id: id(4),
  workflowId,
  proposalId,
  at,
  revision: 1,
  agentId,
  agentName: 'Codex',
  step: 'Verify',
  scope: { tested: ['Verify'], excluded: ['Publish'] },
  before: 'Run suite',
  after: 'Read spec first',
  status: 'complete',
  verdict: 'recommend',
  reason: 'Fewer loops',
  pairs: cases.map((c, i) => ({
    ...c,
    name: 'Suite ' + i,
    baseCommit: 'a'.repeat(40),
    current: arm(31 + 2 * i),
    candidate: arm(32 + 2 * i),
  })),
};
function show({
  revision = 1,
  benchmark = false,
  saved = plan,
  edit = (x) => x,
  rows = [experiment],
  answer = { approved: true },
  adaptive = false,
} = {}) {
  const fetch = vi.fn(async (url, opts) => {
    const list = url.includes('/agents?')
      ? [
          {
            id: agentId,
            name: 'Codex',
            launchCommand: 'command codex --model gpt-6-luna',
            resetCommand: '/clear',
            createdAt: at,
            updatedAt: at,
            revision: 1,
          },
          ...(benchmark ? [{ id:id(70),name:'DeepSeek',launchCommand:'command deepseek',resetCommand:'/clear',createdAt:at,updatedAt:at,revision:1 }] : []),
        ]
      : url.includes('/cases?')
        ? cases.map(({ caseId }, i) => ({
            id: caseId,
            name: 'Suite ' + i,
            project: 'Test',
            role: 'Developer',
            revision: 1,
          }))
        : url.includes('/experiments?')
          ? rows
          : url.includes('/proposals?')
            ? [proposal]
            : [];
    const body =
      opts?.method === 'PUT'
        ? { plan }
        : opts?.method === 'POST'
          ? answer
          : url.includes('/plan/')
            ? { plan: saved, issue: null }
            : url.endsWith('/status')
              ? {
                  configured: true,
                  dailyBudget: 10,
                  modelRevision: 0,
                  model: 'test',
                  agentId,
                  provider: 'codex',
                  effort: null,
                  reviewerRevision: 1,
                  queued: 0,
                }
              : {
                  data: list,
                  page: {
                    hasNextPage: false,
                    currentPage: 0,
                    size: 100,
                    totalElements: list.length,
                    totalPages: list.length ? 1 : 0,
                  },
                };
    return { ok: true, json: async () => edit(body, url) };
  });
  vi.stubGlobal('fetch', fetch);
  render(
    <Improvements
      workflows={[
        {
          id: workflowId,
          name: 'Build',
          revision,
          ...(adaptive && { source: { kind: 'builtin', id: 'adaptive-workflow' } }),
          nodes: [
            ...(benchmark ? [{name:'Build',role:'Developer',approval:false}] : []),
            { name: 'Verify', role: 'Tester', approval: false },
            { name: 'Publish', role: 'Developer', approval: true },
          ],
        },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Experiments' }));
  return fetch;
}
it('binds approval to the experiment and shows paired evidence', async () => {
  const fetch = show();
  expect(await screen.findByText('Run suite')).toBeTruthy();
  expect(screen.getByText(/Untested steps · Publish/)).toBeTruthy();
  for (const text of ['Read spec first', id(22), id(31), 'Fewer loops', 'proof ✓'])
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: 'Approve workflow edit' }));
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/' + id(4) + '/approve'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ proposalId }) }),
    ),
  );
});
it('withholds approval after workflow changes', async () => {
  show({ revision: 2 });
  expect(await screen.findByText(/stale proposal/i)).toBeTruthy();
  expect(screen.queryByText('Approve workflow edit')).toBeNull();
});
it('requests more evidence and validates the response', async () => {
  show({ rows: [{ ...experiment, verdict: 'inconclusive' }], answer: { queued: false } });
  fireEvent.click(await screen.findByText('Request more evidence'));
  expect((await screen.findByRole('alert')).textContent).toMatch(/queued/);
});
it('requires explicit budget confirmation and distinct assigned cases', async () => {
  const fetch = show({ saved: null, rows: [] });
  fireEvent.change(await screen.findByLabelText('Saved agent'), { target: { value: agentId } });
  fireEvent.change(screen.getByLabelText('Runs per day'), { target: { value: '10' } });
  categories.forEach((category, i) =>
    fireEvent.change(screen.getByLabelText('Suite ' + i), { target: { value: category } }),
  );
  expect(screen.getByText('Save plan').disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/I authorize/));
  fireEvent.click(screen.getByText('Save plan'));
  await waitFor(() =>
    expect(JSON.parse(fetch.mock.calls.find(([, opt]) => opt?.method === 'PUT')[1].body)).toEqual({
      ...plan,
      version: 0,
    }),
  );
});
it.each(['currentPage', 'size', 'hasNextPage', 'totalElements', 'totalPages'])(
  'rejects malformed pagination %s',
  async (field) => {
    show({
      edit: (body, url) =>
        url.includes('/cases?') ? { ...body, page: { ...body.page, [field]: null } } : body,
    });
    expect((await screen.findByRole('alert')).textContent).toMatch(/page/);
  },
);
it('rejects a plan from a different workflow', async () => {
  show({ saved: { ...plan, workflowId: id(5) } });
  expect((await screen.findByRole('alert')).textContent).toMatch(/workflow/);
});

it.each([
  ['Needs validated cases', 'Needs validated cases'],
  [4, 'issue'],
])('shows plan issue %s', async (issue, expected) => {
  show({ edit: (body, url) => (url.includes('/plan/') ? { ...body, issue } : body) });
  expect((await screen.findByRole('alert')).textContent).toContain(expected);
});
it('allows reasoned rejection without approval when checks regressed', async () => {
  const fetch = show({
    rows: [{ ...experiment, verdict: 'reject' }],
    answer: { ...proposal, status: 'dismissed', reason: 'Regression' },
  });
  const reject = await screen.findByText('Reject');
  expect(reject.disabled).toBe(true);
  expect(screen.queryByText('Approve workflow edit')).toBeNull();
  expect(screen.queryByText('Request more evidence')).toBeNull();
  fireEvent.change(screen.getByLabelText('Rejection reason'), { target: { value: 'Regression' } });
  fireEvent.click(reject);
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/' + proposalId + '/decision'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'dismiss', reason: 'Regression' }),
      }),
    ),
  );
});
it('retains prior experiment evidence without offering old approvals', async () => {
  show({ rows: [{ ...experiment, id: id(200), verdict: 'pending', status: 'running' }, experiment] });
  expect(await screen.findByText(/Previous comparison/)).toBeTruthy();
  expect(screen.queryByText('Approve workflow edit')).toBeNull();
});
it('shows real outcomes and a rollback suggestion after a regression', async () => {
  show({
    edit: (body, url) =>
      url.includes('/proposals?')
        ? {
            ...body,
            data: [
              {
                ...proposal,
                status: 'applied',
                effectiveAt: at,
                effectiveRevision: 2,
                result: {
                  verdict: 'regressed',
                  before: 2,
                  after: 4,
                  guardBefore: 0,
                  guardAfter: 0,
                  beforeIds: [id(45)],
                  afterIds: [id(46)],
                },
              },
            ],
          }
        : body,
  });
  expect(await screen.findByText(/After adoption · regressed/)).toBeTruthy();
  expect(screen.getByText(/rollback/)).toBeTruthy();
  expect(screen.getByText(/Test plan for revision 2/)).toBeTruthy();
  expect(screen.queryByText('Approve workflow edit')).toBeNull();
});
it('explains local CLI permissions and where to prepare cases', async () => {
  show({
    saved: null,
    edit: (body, url) =>
      url.includes('/cases?')
        ? { ...body, data: [], page: { ...body.page, totalElements: 0, totalPages: 0 } }
        : body,
  });
  expect(await screen.findByText(/local permissions/)).toBeTruthy();
  expect(screen.getByText(/Evals/)).toBeTruthy();
});

it('requires fresh authorization for a developer comparison and shows separate evidence',async()=>{
  const fetch = show({benchmark:true,rows:[{...experiment,step:'Developer',proposalId:null,challengerId:id(70),before:'Codex',after:'DeepSeek'}]});
  expect(await screen.findByText('Developer comparison · Codex vs DeepSeek')).toBeTruthy();
  const auth = screen.getByLabelText(/I authorize/);
  fireEvent.click(auth);
  fireEvent.change(screen.getByLabelText('Compare Developer with'),{target:{value:id(70)}});
  expect(auth.checked).toBe(false);
  fireEvent.click(auth);
  fireEvent.click(screen.getByText('Save plan'));
  await waitFor(()=>expect(JSON.parse(fetch.mock.calls.find(([,opt])=>opt?.method==='PUT')[1].body)).toEqual({...plan,challengerId:id(70)}));
});

it('names a distinct Developer and verifier for an Adaptive plan and toasts the saved plan', async () => {
  const fetch = show({ saved: null, rows: [], benchmark: true, adaptive: true });
  const verifier = await screen.findByLabelText('Independent verifier');
  expect(screen.queryByLabelText('Compare Developer with')).toBeNull();
  fireEvent.change(verifier, { target: { value: agentId } });
  fireEvent.change(screen.getByLabelText('Runs per day'), { target: { value: '10' } });
  categories.forEach((category, i) =>
    fireEvent.change(screen.getByLabelText('Suite ' + i), { target: { value: category } }),
  );
  fireEvent.click(screen.getByLabelText(/I authorize/));
  expect(screen.getByText('Save plan').disabled).toBe(true);
  const developer = screen.getByLabelText('Developer');
  expect([...developer.options].map((option) => option.value)).toEqual(['', id(70)]);
  fireEvent.change(developer, { target: { value: id(70) } });
  fireEvent.click(screen.getByLabelText(/I authorize/));
  fireEvent.click(screen.getByText('Save plan'));
  await waitFor(() => expect(toasts()).toEqual([['Test plan saved.', 'success']]));
  const body = JSON.parse(fetch.mock.calls.find(([, opt]) => opt?.method === 'PUT')[1].body);
  expect(body).toEqual({ ...plan, version: 0, developerId: id(70) });
});

it('toasts a failed experiment action', async () => {
  show({ rows: [{ ...experiment, verdict: 'inconclusive' }], answer: { queued: false } });
  fireEvent.click(await screen.findByText('Request more evidence'));
  await waitFor(() => expect(toasts()).toEqual([[expect.stringMatching(/queued/), 'error']]));
});
