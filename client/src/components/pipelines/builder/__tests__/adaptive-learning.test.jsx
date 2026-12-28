import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as renderPlain, waitFor, screen, within } from '@testing-library/react';
import { ToastProvider } from '../../../ToastContext';
import TrustedAgents from '../TrustedAgents';
import ProposalCorroboration from '../ProposalCorroboration';
import { getCorroboration, getTrustedAgents, putTrustedAgents, startControlledTrial } from '../../../../utils/adaptiveLearningApi';

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const missing = '33333333-3333-4333-8333-333333333333';
const proposalId = '44444444-4444-4444-8444-444444444444';
const profile = (id, name, revision) => ({
  id, name, revision, launchCommand: 'command codex --model gpt-6-luna', resetCommand: '/clear',
  createdAt: '2026-11-25T00:00:00Z', updatedAt: '2026-11-25T00:00:00Z',
});
const pool = {
  revision: 2,
  agents: [{ agentId: first, agentRevision: 4 }, { agentId: missing, agentRevision: 1 }],
};
const assessment = {
  proposalId,
  proposalRevision: 3,
  poolRevision: 2,
  status: 'disputed',
  reviewer: { agentId: second, agentRevision: 1 },
  selection: 'different_model',
  selectionReason: 'Selected the first eligible trusted profile using a different model.',
  judgement: 'disputed',
  reason: 'The matched case lacked an independent control.',
  evidence: ['review-check'],
  supportingEvidence: ['matched-case'],
  contraryEvidence: ['unmatched-control'],
  assessment: {
    baseline: 'The control used an older revision.',
    alternatives: 'The workload may explain the difference.',
    effectiveness: 'The evidence is inconclusive.',
    qualityRisk: 'The candidate missed an independent check.',
    controls: 'The comparison requires a fresh holdout.',
    cost: 'The two runs had similar costs.',
    reversibility: 'The instruction can be restored.',
  },
};
const experiment = {
  id: missing, proposalId, workflowId: first, agentId: second, revision: 3,
  agentName: 'Atlas', step: 'Clarify', scope: { tested: ['Clarify'], excluded: [] },
  before: 'Keep the old instruction.', after: 'Use the fresh holdout.', at: '2026-12-27T10:00:00.000Z',
  status: 'queued', verdict: 'pending', reason: 'Trial queued', pairs: [],
};

function stub(handler) {
  const fetch = vi.fn(async (url, options) => {
    const [status, body] = handler(url, options);
    return { ok: status === 200, status, json: async () => body };
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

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

it('displays stale pins and explicitly refreshes, removes and orders saved profiles before saving', async () => {
  const fetch = stub((url, opts) => url.includes('/agents?')
    ? [200, { data: [profile(first, 'Orion', 5), profile(second, 'Atlas', 1)], page: { hasNextPage: false } }]
    : opts.method === 'PUT'
      ? [200, { ...JSON.parse(opts.body), revision: 3 }]
      : [200, pool]);
  render(<TrustedAgents />);
  fireEvent.click(screen.getByRole('button', { name: 'Trusted agents' }));
  expect(await screen.findByText('Orion · Revision 4')).toBeTruthy();
  expect(screen.getByText('Stale · Saved profile is now at revision 5')).toBeTruthy();
  expect(screen.getByText('Unavailable · Saved profile was not found')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Orion revision' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove ' + missing }));
  fireEvent.change(screen.getByLabelText('Saved agent profile'), { target: { value: second } });
  fireEvent.click(screen.getByRole('button', { name: 'Add profile' }));
  fireEvent.click(screen.getByRole('button', { name: 'Move Atlas up' }));
  expect(within(screen.getByRole('list', { name: 'Trusted agent order' })).getAllByRole('listitem')[0].textContent).toContain('Atlas');
  fireEvent.click(screen.getByRole('button', { name: 'Save trusted agents' }));
  expect(await screen.findByText('Trusted agents saved.')).toBeTruthy();
  const [, options] = fetch.mock.calls.find(([, opts]) => opts.method === 'PUT');
  expect(JSON.parse(options.body)).toEqual({
    revision: 2,
    agents: [{ agentId: second, agentRevision: 1 }, { agentId: first, agentRevision: 5 }],
  });
});

it('retains the draft on a revision conflict and uses the current revision after explicit reload', async () => {
  let reads = 0;
  let saves = 0;
  const fetch = stub((url, opts) => {
    if (url.includes('/agents?')) {
      return [200, { data: [profile(first, 'Orion', 4), profile(second, 'Atlas', 1)], page: { hasNextPage: false } }];
    }
    if (opts.method === 'PUT') {
      return ++saves === 1 ? [409, { message: 'Revision has changed' }] : [200, { agents: [], revision: 8 }];
    }
    return [200, { revision: ++reads === 1 ? 2 : 7, agents: [pool.agents[0]] }];
  });
  render(<TrustedAgents />);
  fireEvent.click(screen.getByRole('button', { name: 'Trusted agents' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Orion' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save trusted agents' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Revision has changed');
  expect(screen.queryByRole('button', { name: 'Remove Orion' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Save trusted agents' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Reload saved trusted agents' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Orion' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save trusted agents' }));
  expect(await screen.findByText('Trusted agents saved.')).toBeTruthy();
  expect(fetch.mock.calls.filter(([, opts]) => opts.method === 'PUT').map(([, opts]) => JSON.parse(opts.body).revision)).toEqual([2, 7]);
});

it('shows the reviewer decision, selection reason, supporting evidence and counterevidence', async () => {
  const fetch = stub(() => [200, assessment]);
  render(<ProposalCorroboration proposalId={proposalId} />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Independent corroboration' }));
  expect(await screen.findByText('The matched case lacked an independent control.')).toBeTruthy();
  expect(screen.getByText('Adoption withheld')).toBeTruthy();
  expect(screen.getByText('Disputed')).toBeTruthy();
  expect(screen.getByText(assessment.selectionReason)).toBeTruthy();
  expect(screen.getByText(assessment.assessment.baseline)).toBeTruthy();
  expect(screen.getByText(assessment.assessment.controls)).toBeTruthy();
  expect(screen.getByText('matched-case')).toBeTruthy();
  expect(screen.getByText('unmatched-control')).toBeTruthy();
  expect(fetch.mock.calls[0][0]).toBe('/api/pipelines/improvements/proposals/' + proposalId + '/corroboration');
});

it('keeps a legacy proposal usable when it has no corroboration record', async () => {
  stub(() => [404, { message: 'Proposal corroboration not found.' }]);
  render(<><ProposalCorroboration proposalId={proposalId} /><button>Existing proposal action</button></>);
  fireEvent.click(screen.getByRole('button', { name: 'Independent corroboration' }));
  expect(await screen.findByText('No independent corroboration is recorded for this proposal.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Existing proposal action' }).disabled).toBe(false);
});

it('rejects malformed pool and assessment fields and does not send malformed updates', async () => {
  for (const key of Object.keys(pool)) {
    stub(() => [200, { ...pool, [key]: undefined }]);
    await expect(getTrustedAgents()).rejects.toThrow(key);
  }
  for (const key of Object.keys(pool.agents[0])) {
    stub(() => [200, { ...pool, agents: [{ ...pool.agents[0], [key]: undefined }] }]);
    await expect(getTrustedAgents()).rejects.toThrow(key);
  }
  for (const key of Object.keys(assessment)) {
    stub(() => [200, { ...assessment, [key]: undefined }]);
    await expect(getCorroboration(proposalId)).rejects.toThrow(key);
  }
  for (const key of Object.keys(assessment.reviewer)) {
    stub(() => [200, { ...assessment, reviewer: { ...assessment.reviewer, [key]: undefined } }]);
    await expect(getCorroboration(proposalId)).rejects.toThrow(key);
  }
  for (const key of Object.keys(assessment.assessment)) {
    stub(() => [200, { ...assessment, assessment: { ...assessment.assessment, [key]: undefined } }]);
    await expect(getCorroboration(proposalId)).rejects.toThrow(key);
  }
  stub(() => [200, { ...assessment, status: 'corroborated', judgement: null }]);
  await expect(getCorroboration(proposalId)).rejects.toThrow('judgement');
  const fetch = stub(() => [200, pool]);
  await expect(putTrustedAgents({ ...pool, agents: [pool.agents[0], pool.agents[0]] })).rejects.toThrow('agents');
  await expect(getCorroboration('')).rejects.toThrow('proposalId');
  expect(fetch).not.toHaveBeenCalled();
});

it('only offers a trial for current support and retries an uncertain start with the same operation ID', async () => {
  let posts = 0;
  const version = { ...assessment, status: 'corroborated', judgement: 'supported' };
  const fetch = stub((url, opts) => opts.method === 'POST'
    ? [503, { message: ++posts === 1 ? 'Response unavailable' : 'Still unavailable' }]
    : [200, version]);
  const { rerender } = render(<ProposalCorroboration proposalId={proposalId} canStartTrial refreshKey={0} />);
  fireEvent.click(screen.getByRole('button', { name: 'Independent corroboration' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Start controlled trial' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Response unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Start controlled trial' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Still unavailable'));
  expect(toasts()).toEqual([['Response unavailable', 'error'], ['Still unavailable', 'error']]);
  const requests = fetch.mock.calls.filter(([, opts]) => opts.method === 'POST');
  expect(requests).toHaveLength(2);
  expect(requests[0][0]).toBe('/api/pipelines/improvements/experiments/start');
  expect(JSON.parse(requests[0][1].body)).toMatchObject({ proposalId, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
  expect(requests[0][1].body).toBe(requests[1][1].body);
  rerender(<ProposalCorroboration proposalId={proposalId} canStartTrial refreshKey={1} />);
  expect(screen.queryByRole('button', { name: 'Start controlled trial' })).toBeNull();
  expect(await screen.findByRole('button', { name: 'Start controlled trial' })).toBeTruthy();
});

it('shows the exact adopted change and sends the owner-confirmed rollback fenced to the current revision', async () => {
  const adoption = {
    experimentId: missing, previousRevision: 3, effectiveRevision: 4,
    before: 'Use the old control.', after: 'Use the new control.', rolledBackRevision: null,
  };
  const fetch = stub((url, opts) => opts.method === 'POST'
    ? [200, { revision: 5, operationId: JSON.parse(opts.body).operationId }]
    : [200, { ...assessment, adoption }]);
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const onRollback = vi.fn();
  const openTrials = vi.fn();
  render(<ProposalCorroboration proposalId={proposalId} workflowRevision={4} onRollback={onRollback} openTrials={openTrials} />);
  fireEvent.click(screen.getByRole('button', { name: 'Independent corroboration' }));
  expect(await screen.findByText('Use the old control.')).toBeTruthy();
  expect(screen.getByText('Use the new control.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open controlled trial in Experiments' }));
  expect(openTrials).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Roll back adoption' }));
  expect(fetch.mock.calls).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Roll back adoption' }));
  expect(await screen.findByText('Rolled back at revision 5.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Roll back adoption' })).toBeNull();
  expect(onRollback).toHaveBeenCalledOnce();
  expect(toasts()).toEqual([['Adoption rolled back at revision 5.', 'success']]);
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ revision: 4, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/) });
  vi.restoreAllMocks();
});

it('uses the pinned trial receipt before linking to the existing Experiments surface', async () => {
  const version = { ...assessment, status: 'corroborated', judgement: 'supported' };
  const openTrials = vi.fn();
  stub((url, opts) => opts.method === 'POST'
    ? [200, { experiment: { ...experiment, id: JSON.parse(opts.body).operationId } }]
    : [200, version]);
  render(<ProposalCorroboration proposalId={proposalId} canStartTrial openTrials={openTrials} />);
  fireEvent.click(screen.getByRole('button', { name: 'Independent corroboration' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Start controlled trial' }));
  expect((await screen.findByRole('status')).textContent).toBe('Controlled trial queued.');
  expect(toasts()).toEqual([['Controlled trial queued.', 'success']]);
  expect(screen.queryByRole('button', { name: 'Start controlled trial' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open controlled trial in Experiments' }));
  expect(openTrials).toHaveBeenCalledOnce();
  stub(() => [200, { experiment }]);
  await expect(startControlledTrial(proposalId, first)).rejects.toThrow('experiment.id');
});
