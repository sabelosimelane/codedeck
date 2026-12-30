/** What the Run workflow dialog shows and sends for the Adaptive workflow (Phase 2, T2). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { createHash } from 'node:crypto';
const toast = vi.hoisted(() => vi.fn());
const readDevelopmentAssignment = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../AgentSettings', () => ({ readDevelopmentAssignment, StarterWarnings: () => null }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));
vi.mock('lucide-react', () => {
  const Icon = () => null;
  return { X: Icon, Play: Icon, Check: Icon, Copy: Icon, GitBranch: Icon, Search: Icon };
});

import RunWorkflowDialog from '../RunWorkflowDialog';

const stamp = { revision: 1, createdAt: '2026-11-13T11:00:00.000Z', updatedAt: '2026-11-13T11:00:00.000Z' };
const agents = ['Dev', 'Checker'].map((name, index) => ({
  ...stamp, id: `11111111-1111-4111-8111-11111111111${index}`, name, launchCommand: 'agent', resetCommand: '/clear',
}));
const team = { ...stamp, name: 'Daily', id: '11111111-1111-4111-8111-222222222222',
  members: [{ role: 'Developer', agentId: agents[0].id }, { role: 'Tester', agentId: agents[1].id }] };
const source = { kind: 'local', id: null, version: null, latestVersion: null, updateAvailable: false, updatedToVersionAt: null, shipped: null };
const node = (name, role, repeat) => ({ name, role, prompt: 'Work on {input}', repeat, askOwner: false, approval: false, readOnly: false });
const base = { ...stamp, kind: 'other', description: '', agentsDecide: true, progressFile: null,
  nodes: [node('Develop', 'Developer', { mode: 'once' }), node('Verify', 'Tester', { mode: 'loop_back', to: 'Develop', max: 3 })] };
const adaptiveWorkflow = { ...base, id: '11111111-1111-4111-8111-333333333333', name: 'Adaptive Workflow',
  source: { ...source, kind: 'builtin', id: 'adaptive-workflow', version: 1, shipped: false } };
const ordinary = { ...base, id: '22222222-2222-4222-8222-222222222222', name: 'Feature', source };

const HEAD = 'a'.repeat(40);
const sha = text => createHash('sha256').update(text).digest('hex');
const limits = { active: 2, total: 3, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null };
const block = (attachments, over = {}) => ({
  policy: 'adaptive-v1', intent: 'deliver', progressFile: 'docs/todos/a.md', phase: { number: 2, heading: 'Phase 2: Next' },
  obligationCount: 2, obligations: [{ id: 'R1', text: 'First item', phase: 2 }, { id: 'R2', text: 'Second item', phase: 2 }],
  attachments, profile: { name: 'trial', limits }, verifier: { name: 'Checker' }, ...over,
});

let refusal, over, startRefusal;
let savedTeams = [team];
function mockApi(workflows = [ordinary, adaptiveWorkflow]) {
  refusal = null; over = {}; startRefusal = null;
  global.fetch = vi.fn(async (url, options) => {
    const target = String(url);
    const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
    const list = data => json({ data, page: { currentPage: 0, size: 100, totalElements: data.length, totalPages: 1, hasNextPage: false } });
    if (target.endsWith('/pipelines/settings')) return json({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null,
      timeouts: { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 }, agentPluginsOff: [], revision: 1 });
    if (target.includes('/agents')) return list(agents);
    if (target.includes('/teams')) return list(savedTeams);
    if (target.includes('/workflows')) return list(workflows);
    if (target.includes('/runs/preflight')) {
      if (refusal) return json({ message: 'One or more fields failed validation.', errors: refusal }, 409);
      const sent = JSON.parse(options.body);
      return json({ digest: 'd'.repeat(64), ready: true, pendingCount: 0, data: [],
        page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false },
        ...(sent.attachments && { adaptive: block(sent.attachments, over) }) });
    }
    if (target.includes('/preflight')) return json({ project: 'Demo', eligible: true, reasons: [], dirty: false, branch: 'main', head: HEAD });
    if (target.includes('/worktree-candidates') || target.includes('/worktree-matches')) return list([]);
    if (target.includes('/worktrees')) return list([{ path: '/git/demo', name: 'demo', branch: 'main', head: HEAD, current: true, dirty: false, selectable: true, reason: null }]);
    throw new Error(`unexpected request ${target}`);
  });
}
const previews = () => global.fetch.mock.calls.filter(([url]) => String(url).includes('/runs/preflight')).map(([, options]) => JSON.parse(options.body));
const startButton = () => screen.getByRole('button', { name: 'Start' });
const ready = () => waitFor(() => expect(startButton().disabled).toBe(false));
const attach = (name, text) => fireEvent.change(screen.getByLabelText('Attach files', { selector: 'input' }),
  { target: { files: [new File([text], name)] } });
const choose = id => fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: id } });
const describeWork = value => fireEvent.change(screen.getByLabelText('Input'), { target: { value } });

async function renderDialog({ workflows } = {}) {
  mockApi(workflows);
  const onStart = vi.fn(async () => { if (startRefusal) throw startRefusal; return { id: 'r1' }; });
  render(<RunWorkflowDialog projectName="Demo" planDelay={0} onClose={vi.fn()} onStart={onStart} />);
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workflow' })).toBeTruthy());
  return onStart;
}
async function adaptive() {
  const onStart = await renderDialog();
  choose(adaptiveWorkflow.id);
  describeWork('- First item\n- Second item');
  await ready();
  return onStart;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); readDevelopmentAssignment.mockReset(); toast.mockReset(); savedTeams = [team]; });

describe('the adaptive preview', () => {
  it('shows what will run before Start', async () => {
    await adaptive();
    expect(screen.getByTestId('adaptive-preview')).toBeTruthy();
    expect(screen.getByTestId('adaptive-intent').textContent).toContain('Deliver');
    const items = screen.getByTestId('adaptive-obligations');
    expect(items.textContent).toContain('2 original items');
    expect(within(items).getAllByRole('listitem').map(item => item.textContent)).toEqual(['R1 First item', 'R2 Second item']);
    expect(screen.getByTestId('adaptive-phase').textContent).toContain('Phase 2: Next');
    for (const text of ['One member to start', 'trial', '2 active', '3 in total', '60 minutes', '30 minutes per turn', '8 turns per piece', 'no token limit']) {
      expect(screen.getByTestId('adaptive-limits').textContent).toContain(text);
    }
    expect(screen.getByTestId('adaptive-verifier').textContent).toContain('Checker');
  });

  it('says diagnosis only, shows a token limit and no phase when there is none', async () => {
    await renderDialog();
    over = { intent: 'diagnose', progressFile: null, phase: null, profile: { name: 'trial', limits: { ...limits, tokens: 200000 } },
      obligationCount: 60, obligations: Array.from({ length: 50 }, (_, i) => ({ id: `R${i}`, text: 't', phase: null })) };
    choose(adaptiveWorkflow.id);
    describeWork('Why does it fail?');
    await ready();
    expect(screen.getByTestId('adaptive-intent').textContent).toContain('Diagnosis only');
    expect(screen.queryByTestId('adaptive-phase')).toBeNull();
    expect(screen.getByTestId('adaptive-obligations').textContent).toContain('60 original items, first 50 shown');
    expect(screen.getByTestId('adaptive-limits').textContent).toContain('200000 tokens');
  });

  it('sends the identity of each attachment and asks again when a file is replaced', async () => {
    await adaptive();
    expect(previews().at(-1).attachments).toEqual([]);
    attach('report.md', 'first');
    await waitFor(() => expect(previews().at(-1).attachments).toEqual([{ name: 'report.md', sizeBytes: 5, digest: sha('first') }]));
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Remove report.md' }));
    attach('report.md', 'second');
    expect(startButton().disabled).toBe(true);
    await waitFor(() => expect(previews().at(-1).attachments).toEqual([{ name: 'report.md', sizeBytes: 6, digest: sha('second') }]));
    await ready();
  });

  it('starts with the reviewed digest', async () => {
    const onStart = await adaptive();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ preflight: expect.objectContaining({ digest: 'd'.repeat(64) }) })));
  });

  it('asks for a new preview and keeps Start off while the input changed', async () => {
    await adaptive();
    describeWork('- Something else');
    expect(startButton().disabled).toBe(true);
    await ready();
    expect(previews().at(-1).intent.input).toBe('- Something else');
  });

  it('keeps Start off after the server refused the start as changed', async () => {
    const onStart = await adaptive();
    startRefusal = Object.assign(new Error('Review the run again.'), { status: 409, code: 'dependency_review_required' });
    refusal = [{ field: 'profile', message: 'The profile changed.' }];
    fireEvent.click(startButton());
    await waitFor(() => expect(screen.getByText('The profile changed.')).toBeTruthy());
    expect(startButton().disabled).toBe(true);
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('shows the server field messages of a refusal', async () => {
    await renderDialog();
    refusal = [{ field: 'verifier', message: 'Choose a saved agent for Verify.' }, { field: 'host', message: 'This machine only.' }];
    choose(adaptiveWorkflow.id);
    describeWork('- First item');
    await waitFor(() => expect(screen.getByText('Choose a saved agent for Verify. This machine only.')).toBeTruthy());
    expect(startButton().disabled).toBe(true);
    expect(screen.queryByTestId('adaptive-preview')).toBeNull();
  });

  it('offers no opt-out and no switching steps off', async () => {
    readDevelopmentAssignment.mockResolvedValue({ label: 'Parallel team', toggleLabel: 'Automatic development', launcherIds: [] });
    await adaptive();
    expect(screen.queryByLabelText('Automatic development')).toBeNull();
    expect(screen.queryByText('Step assignments')).toBeNull();
    expect(screen.queryByLabelText('Run Verify')).toBeNull();
  });

  describe('who checks it', () => {
    const builder = { ...stamp, id: '11111111-1111-4111-8111-111111111119', name: 'Launcher', launchCommand: 'agent', resetCommand: '/clear' };
    const checker = () => screen.getByLabelText('Who checks it?');
    const matching = { ...team, name: 'Builders', id: '11111111-1111-4111-8111-222222222229',
      members: [{ role: 'Developer', agentId: builder.id }, { role: 'Tester', agentId: agents[0].id, effort: 'high' }] };
    const withBuilder = async () => {
      agents.push(builder);
      savedTeams = [team, matching];
      readDevelopmentAssignment.mockResolvedValue({ label: 'Parallel team', toggleLabel: 'Automatic development', launcherIds: [builder.id] });
      return adaptive();
    };
    afterEach(() => { if (agents.at(-1) === builder) agents.pop(); });

    it('asks for one agent in place of a team, starting on the tester of the team that builds this way', async () => {
      const onStart = await withBuilder();
      expect(screen.queryByLabelText('Team')).toBeNull();
      expect(screen.queryByText(/Required roles/)).toBeNull();
      expect(checker().selectedOptions[0].textContent).toBe('Dev · high (default)');
      expect(previews().at(-1).intent.teamId).toBe(matching.id);
      expect(previews().at(-1).intent).not.toHaveProperty('stepOverrides');
      fireEvent.click(startButton());
      await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ teamId: matching.id })));
    });

    it('sends another agent for Verify and never offers the one that builds', async () => {
      await withBuilder();
      expect([...checker().options].find(item => item.value === builder.id).disabled).toBe(true);
      fireEvent.change(checker(), { target: { value: agents[1].id } });
      await waitFor(() => expect(previews().at(-1).intent.stepOverrides).toEqual({ Verify: { agentId: agents[1].id, effort: null } }));
      await ready();
    });

    it('uses the first team with a tester when none builds this way, and says when there is none', async () => {
      await adaptive();
      expect(checker().selectedOptions[0].textContent).toBe('Checker (default)');
      cleanup();
      savedTeams = [{ ...team, members: [team.members[0]] }];
      await renderDialog();
      choose(adaptiveWorkflow.id);
      expect(screen.getByText(/No team covers all required roles/)).toBeTruthy();
      expect(startButton().disabled).toBe(true);
    });

    it('gives the team back when another workflow is chosen', async () => {
      await adaptive();
      choose(ordinary.id);
      expect(screen.getByLabelText('Team').value).toBe(team.id);
      expect(screen.queryByLabelText('Who checks it?')).toBeNull();
    });
  });

  it('offers only profiles whose agents decide, and refuses a default that does not fit', async () => {
    readDevelopmentAssignment.mockResolvedValue({ label: 'Parallel team', toggleLabel: 'Automatic development', profileLabel: 'Team profile', launcherIds: [], profile: 'pair', profiles: [
      { name: 'pair', staffing: 'fixed', agents: ['one', 'two'], problem: null }, { name: 'free', staffing: 'self', agents: ['three'], problem: null },
    ] });
    await renderDialog();
    choose(adaptiveWorkflow.id);
    describeWork('- First item');
    const picker = screen.getByLabelText('Who builds it?');
    expect([...picker.options].map(item => item.disabled)).toEqual([true, false]);
    expect(startButton().disabled).toBe(true);
    fireEvent.change(picker, { target: { value: 'free' } });
    await ready();
    expect(previews().at(-1).intent.developmentProfile).toBe('free');
  });

  it('is not selected until the owner chooses it', async () => {
    await renderDialog({ workflows: [adaptiveWorkflow, ordinary] });
    expect(screen.getByRole('combobox', { name: 'Workflow' }).value).toBe(ordinary.id);
  });

  it('asks for a choice when it is the only workflow', async () => {
    await renderDialog({ workflows: [adaptiveWorkflow] });
    const picker = screen.getByRole('combobox', { name: 'Workflow' });
    expect(picker.value).toBe('');
    describeWork('- First item');
    expect(startButton().disabled).toBe(true);
    expect(previews()).toEqual([]);
  });

  it('leaves an ordinary workflow as it was', async () => {
    await renderDialog();
    describeWork('ship it');
    await ready();
    attach('report.md', 'first');
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    await ready();
    expect(previews().every(body => !('attachments' in body))).toBe(true);
    expect(screen.queryByTestId('adaptive-preview')).toBeNull();
    fireEvent.click(screen.getByText('Step assignments'));
    expect(screen.getByLabelText('Run Develop').disabled).toBe(false);
  });
});
