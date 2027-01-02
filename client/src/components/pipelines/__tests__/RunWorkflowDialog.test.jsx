import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
const toast = vi.hoisted(() => vi.fn());
const readDevelopmentAssignment = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../AgentSettings', () => ({ readDevelopmentAssignment, SELF_CHECKED_NOTE: 'The builders check their own work.',
  buildsWithOwnChecks: agent => agent.launchCommand.startsWith('builders run'), StarterWarnings: ({ profile }) => <p data-testid="starter-warnings">{profile}</p> }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));

vi.mock('lucide-react', () => {
  const Icon = () => null;
  return { X: Icon, Play: Icon, Check: Icon, Copy: Icon, GitBranch: Icon, Search: Icon };
});

import RunWorkflowDialog from '../RunWorkflowDialog';
import { buildTemplateDraft } from '../../../../../shared/workflow-templates.mjs';

const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };

const stamp = { revision: 1, createdAt: '2026-11-13T11:00:00.000Z', updatedAt: '2026-11-13T11:00:00.000Z' };
const agents = ['Default', 'Team dev', 'Trial'].map((name, index) => ({
  ...stamp, id: `11111111-1111-4111-8111-11111111111${index}`, name, launchCommand: 'agent', resetCommand: '/clear',
}));
const team = { ...stamp, name: 'Daily', id: '11111111-1111-4111-8111-222222222222', members: [{ role: 'Developer', agentId: agents[1].id }] };
const localSource = { kind: 'local', id: null, version: null, latestVersion: null, updateAvailable: false, updatedToVersionAt: null, shipped: null };
const workflowFields = { ...stamp, kind: 'other', description: '', agentsDecide: false, progressFile: null,
  source: { ...localSource },
  nodes: ['Develop', 'Fix'].map(name => ({ name, role: 'Developer', prompt: 'Work', repeat: { mode: 'once' }, askOwner: false, approval: false, readOnly: false })) };
const workflows = [
  { ...workflowFields, id: '11111111-1111-4111-8111-111111111111', name: 'Feature' },
  { ...workflowFields, id: '22222222-2222-4222-8222-222222222222', name: 'Review' },
];
const pathWorkflow = { ...workflowFields, id: '33333333-3333-4333-8333-333333333333', name: 'Build from spec', progressFile: 'docs/{input}', kind: 'build' };
const suggestion = (patch = {}) => ({
  workflowId: pathWorkflow.id, workflowName: pathWorkflow.name, input: 'todos/example.md',
  progressFile: 'docs/todos/example.md', modifiedAt: '2026-12-19T10:00:00.000Z',
  progress: { phaseCount: 2, tasksDone: 1, tasksTotal: 2, phase: { number: 2, position: 2, title: 'Next' } },
  ...patch,
});
const candidate = (patch = {}) => ({
  path: '/git/worktrees/demo-feature', name: 'demo-feature', repository: 'demo', own: true,
  branch: 'feature/x', head: HEAD, uncommittedCount: 3, selectable: true, reason: null, ...patch,
});
const HEAD = 'a'.repeat(40);
const eligible = (patch = {}) => ({ project: 'Demo', eligible: true, reasons: [], dirty: false, branch: 'main', head: HEAD, ...patch });
const worktree = (patch = {}) => ({
  path: '/git/worktrees/demo-feature', name: 'demo-feature', branch: 'feature/x', head: HEAD,
  current: false, dirty: false, selectable: true, reason: null, ...patch,
});
const HOME = worktree({ path: '/git/demo', name: 'demo', branch: 'main', current: true });
const SETUP_MISSING = { code: 'setup_agent_missing', message: 'Choose a setup agent in Settings → Workflows.' };

function mockApi({ preflight = eligible(), worktrees = [HOME, worktree()], candidates = [], defaultBaseBranch = null, teams = [team], agents: agentList = agents, workflows: workflowList = workflows, suggestions = [] } = {}) {
  global.fetch = vi.fn(async (url) => {
    const target = String(url);
    const json = body => ({ ok: true, status: 200, json: async () => body });
    if (target.endsWith('/pipelines/settings')) return json({ setupAgentId: null, setupEffort: null, defaultBaseBranch, timeouts: TIMEOUTS, agentPluginsOff: [], revision: 1 });
    if (target.includes('/agents') || target.includes('/teams')) return { ok: true, json: async () => ({ data: target.includes('/teams') ? teams : agentList, page: { hasNextPage: false } }) };
    if (target.includes('/workflows')) return json({ data: workflowList, page: { hasNextPage: false } });
    if (target.includes('/runs/preflight')) return json({digest:'a'.repeat(64),ready:true,pendingCount:0,data:[],page:{currentPage:0,size:20,totalElements:0,totalPages:0,hasNextPage:false}});
    if (target.includes('/preflight')) return json(preflight);
    if (target.includes('/tasks/worktree-candidates')) return json({ data: candidates, page: { currentPage: 0, size: 100, totalElements: candidates.length, totalPages: candidates.length ? 1 : 0, hasNextPage: false } });
    if (target.includes('/worktree-suggestions')) return json({ worktreePath: new URL(target, 'http://codedeck.test').searchParams.get('worktreePath'), suggestions });
    if (target.includes('/worktree-matches')) return json({ data: [], page: { currentPage: 0, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false } });
    if (target.includes('/worktrees')) return json({ data: worktrees, page: { hasNextPage: false } });
    throw new Error(`unexpected request ${target}`);
  });
}

// Tasks as the app holds them: each with the repositories it includes, the one it started in first.
const part = (id, repository, worktreePath, extra = {}) => ({ id, repository, own: true, first: true, worktreePath, branch: 'task/x', baseBranch: 'main', baseCommit: HEAD, state: 'active', prUrl: null, ...extra });
const TASK = { id: '7a000000-0000-4000-8000-000000000001', project: 'Demo', title: 'Replies', worktreePath: '/git/worktrees/demo-feature',
  worktrees: [part('7b000000-0000-4000-8000-000000000001', 'demo', '/git/worktrees/demo-feature')] };
const BUSY = { id: '7a000000-0000-4000-8000-000000000002', project: 'Demo', title: 'Busy one', worktreePath: '/git/worktrees/demo-busy',
  worktrees: [part('7b000000-0000-4000-8000-000000000002', 'demo', '/git/worktrees/demo-busy')] };

async function renderDialog(props = {}) {
  const onStart = props.onStart ?? vi.fn(async () => ({ id: 'r1' }));
  const onClose = props.onClose ?? vi.fn();
  const dialog = tasks => <RunWorkflowDialog projectName="Demo" tasks={tasks} defaultTaskId={props.defaultTaskId ?? null}
    host={props.host} planDelay={0} initialCwd={props.initialCwd ?? null} onClose={onClose} onStart={onStart} />;
  const { rerender } = render(dialog(props.tasks ?? [TASK]));
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workflow' })).toBeTruthy());
  return { onStart, onClose, refresh: tasks => rerender(dialog(tasks)) };
}

const where = name => screen.getByRole('radio', { name });
const chosenPlace = () => screen.getAllByRole('radio').find(radio => radio.getAttribute('aria-checked') === 'true').textContent;
const taskOptions = () => [...screen.getByRole('combobox', { name: 'Task' }).options].map(option => ({ value: option.value, label: option.textContent, disabled: option.disabled }));
const startButton = () => screen.getByRole('button', { name: 'Start' });
const waitForPreview = () => waitFor(() => expect(startButton().disabled).toBe(false));
const requestedWorktrees = () => global.fetch.mock.calls.some(([url]) => String(url).includes('/worktrees'));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  readDevelopmentAssignment.mockReset();
  toast.mockReset();
});

describe('RunWorkflowDialog', () => {
  it('lets one run opt out and sends its choice to preview and start', async () => {
    mockApi();
    readDevelopmentAssignment.mockResolvedValueOnce({ label: 'Parallel team', toggleLabel: 'Automatic development', launcherIds: [agents[2].id] });
    const { onStart } = await renderDialog();
    const toggle = screen.getByLabelText('Automatic development');
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByText('Step assignments'));
    const picker = screen.getByLabelText('Develop agent');
    expect(picker.selectedOptions[0].textContent).toContain('Team dev');
    expect([...picker.options].some(item => item.value === agents[2].id && !item.disabled)).toBe(false);
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'one run' } });
    await waitForPreview();
    const preview = global.fetch.mock.calls.find(([url]) => url.includes('/runs/preflight'));
    expect(JSON.parse(preview[1].body).intent.developmentOptOut).toBe(true);
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ developmentOptOut: true })));
  });

  describe('the development profile of one run', () => {
    const automatic = { label: 'Parallel team', toggleLabel: 'Automatic development', profileLabel: 'Team profile', launcherIds: [agents[2].id], profile: 'trial', profiles: [
      { name: 'trial', staffing: 'self', agents: ['one', 'two'], problem: null }, { name: 'fast', staffing: 'fixed', agents: ['three'], problem: null }, { name: 'solo', staffing: 'fixed', agents: ['four'], problem: 'Needs two agents.' },
    ] };
    const picker = () => screen.queryByLabelText('Who builds it?');
    const pick = value => fireEvent.change(picker(), { target: { value } });
    const intents = () => global.fetch.mock.calls.filter(([url]) => url.includes('/runs/preflight')).map(([, options]) => JSON.parse(options.body).intent);

    it.each(['local', 'lab'])('starts on the saved profile and sends another to preview and start on %s', async host => {
      mockApi();
      readDevelopmentAssignment.mockResolvedValueOnce(automatic);
      const { onStart } = await renderDialog({ host });
      expect(picker().value).toBe('trial');
      expect(screen.getByLabelText('Team')).toBeTruthy();
      expect(picker().options[0].textContent).toBe('trial (default): one, two');
      expect(picker().options[1].textContent).toBe('fast: three');
      expect(screen.getByText(/^Team profile for Develop.*, for this run only/)).toBeTruthy();
      expect(screen.queryByText(/^Develop.* — Parallel team$/)).toBeNull();
      expect([...picker().options].map(item => [item.value, item.disabled])).toEqual([['trial', false], ['fast', false], ['solo', true]]);
      fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'one run' } });
      await waitForPreview();
      expect(intents().at(-1)).not.toHaveProperty('developmentProfile');
      pick('fast');
      await waitFor(() => expect(intents().at(-1).developmentProfile).toBe('fast'));
      await waitFor(() => expect(startButton().disabled).toBe(false));
      fireEvent.click(startButton());
      const expected = { developmentProfile: 'fast', ...(host === 'lab' && { host }) };
      expect(intents().at(-1)).toMatchObject(expected);
      await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining(expected)));
    });

    it('is gone, and not sent, when the run opts out', async () => {
      mockApi();
      readDevelopmentAssignment.mockResolvedValueOnce(automatic);
      await renderDialog();
      pick('fast');
      fireEvent.click(screen.getByLabelText('Automatic development'));
      expect(picker()).toBeNull();
      fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'one run' } });
      await waitForPreview();
      expect(intents().at(-1)).not.toHaveProperty('developmentProfile');
    });

    it('warns about the agents of the one that will build it, and about none when the run opts out', async () => {
      mockApi();
      readDevelopmentAssignment.mockResolvedValueOnce(automatic);
      await renderDialog();
      const warned = () => screen.queryByTestId('starter-warnings')?.textContent ?? null;
      expect(warned()).toBe('trial');
      pick('fast');
      expect(warned()).toBe('fast');
      fireEvent.click(screen.getByLabelText('Automatic development'));
      expect(warned()).toBeNull();
    });

    it('settles a saved agent whose own profile is gone', async () => {
      mockApi();
      readDevelopmentAssignment.mockResolvedValueOnce({ ...automatic, profile: null, problem: 'Set the agent command.' });
      await renderDialog();
      expect(picker().value).toBe('');
      expect(screen.getByText(/Set the agent command/)).toBeTruthy();
      pick('fast');
      expect(screen.queryByText(/Set the agent command/)).toBeNull();
      fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'one run' } });
      await waitForPreview();
    });

    it('offers no choice where there is only the one in use', async () => {
      mockApi();
      readDevelopmentAssignment.mockResolvedValueOnce({ ...automatic, profiles: automatic.profiles.slice(0, 1) });
      await renderDialog();
      expect(picker()).toBeNull();
      expect(screen.getByText(/^Develop.* — Parallel team$/)).toBeTruthy();
    });
  });

  describe('planned checks', () => {
    const base = workflowFields.nodes[0];
    const paced = { ...workflows[0], name: 'Paced', nodes: [{ ...base, name: 'Develop', repeat: { mode: 'until_complete', max: 8 } }, { ...base, name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 40 } }] };
    const eachPhase = { ...workflows[1], name: 'Each phase', nodes: [{ ...base, name: 'Develop' }, { ...base, name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 40, roundsPerPhase: 3 } }] };
    const testers = { ...team, members: [...team.members, { role: 'Tester', agentId: agents[0].id }] };
    const field = () => screen.queryByLabelText('Check after every … phases');
    const intents = () => global.fetch.mock.calls.filter(([url]) => url.includes('/runs/preflight')).map(([, options]) => JSON.parse(options.body).intent);
    const open = async (list = [paced], props = {}) => {
      mockApi({ workflows: list, teams: [testers] });
      const result = await renderDialog(props);
      fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'one run' } });
      return result;
    };

    it('starts with 3, or with the value of the workflow, and sends nothing until it is changed', async () => {
      await open();
      expect(field().value).toBe('3');
      expect(screen.getByText(/1 for critical work, 3 for normal, more for low risk/)).toBeTruthy();
      await waitForPreview();
      expect(intents().at(-1)).not.toHaveProperty('checks');
      cleanup();
      await open([{ ...paced, checks: { everyPhases: 7, verifyRepairs: false } }]);
      expect(field().value).toBe('7');
    });

    it('sends the changed number to preview and start, and only the number', async () => {
      const { onStart } = await open();
      fireEvent.change(field(), { target: { value: '1' } });
      await waitFor(() => expect(intents().at(-1)?.checks).toEqual({ everyPhases: 1 }));
      await waitForPreview();
      fireEvent.click(startButton());
      await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ checks: { everyPhases: 1 } })));
    });

    it.each(['', '0', '21', '1.5'])('refuses "%s" in the field and keeps Start off', async value => {
      await open();
      await waitForPreview();
      fireEvent.change(field(), { target: { value } });
      expect(screen.getByText('Use a whole number from 1 to 20')).toBeTruthy();
      expect(startButton().disabled).toBe(true);
    });

    it('forgets the number when another workflow is chosen, and hides the field where no such check fits', async () => {
      const id = index => `4444444${index}-4444-4444-8444-444444444444`;
      await open([paced, eachPhase, workflows[1]].map((item, index) => ({ ...item, id: id(index) })));
      const choose = index => fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: id(index) } });
      choose(0);
      fireEvent.change(field(), { target: { value: '1' } });
      for (const index of [1, 2]) {
        choose(index);
        expect(field()).toBeNull();
        expect(screen.queryByText(/already checks after every phase/) !== null).toBe(index === 1);
      }
      choose(0);
      expect(field().value).toBe('3');
      await waitForPreview();
      expect(intents().at(-1)).not.toHaveProperty('checks');
    });

    it('says that automatic development checks its own work instead of offering the field', async () => {
      readDevelopmentAssignment.mockResolvedValueOnce({ label: 'Parallel team', toggleLabel: 'Automatic development', launcherIds: [agents[2].id] });
      await open();
      expect(field()).toBeNull();
      expect(screen.getByText('The builders check their own work.')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Automatic development'));
      expect(field().value).toBe('3');
      expect(screen.queryByText('The builders check their own work.')).toBeNull();
    });

    it.each([['switched off', null], ['not used for this run', 'opt out']])('knows such builders by their command when automatic development is %s', async (_, optOut) => {
      const builders = { ...agents[2], launchCommand: 'builders run --profile quick' };
      if (optOut) readDevelopmentAssignment.mockResolvedValueOnce({ label: 'Parallel team', toggleLabel: 'Automatic development', launcherIds: [builders.id] });
      const own = { ...testers, members: testers.members.map(member => (member.role === paced.nodes[0].role ? { ...member, agentId: builders.id } : member)) };
      mockApi({ workflows: [paced], teams: [own], agents: agents.map(agent => (agent.id === builders.id ? builders : agent)) });
      await renderDialog();
      if (optOut) fireEvent.click(screen.getByLabelText('Automatic development'));
      expect(field()).toBeNull();
      expect(screen.queryByText('The builders check their own work.') !== null).toBe(!optOut);
    });

    it('shows what the server says about the number', async () => {
      const onStart = vi.fn(async () => { throw Object.assign(new Error('One or more fields failed validation.'), { status: 400, errors: [{ field: 'checks.everyPhases', message: 'This workflow already checks after every phase' }] }); });
      await open([paced], { onStart });
      fireEvent.change(field(), { target: { value: '2' } });
      await waitForPreview();
      fireEvent.click(startButton());
      await waitFor(() => expect(screen.getAllByText(/already checks after every phase/).length).toBeGreaterThan(0));
    });
  });

  it('requires a different team or agent if the team still assigns automatic development after opt out', async () => {
    mockApi();
    readDevelopmentAssignment.mockResolvedValueOnce({ label: 'Parallel team', toggleLabel: 'Automatic development', launcherIds: [agents[1].id] });
    await renderDialog();
    fireEvent.click(screen.getByLabelText('Automatic development'));
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'one run' } });
    expect(screen.getByText(/choose another agent.*Develop.*Fix/i)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Automatic development'));
    await waitForPreview();
    expect(screen.queryByText(/choose another agent/)).toBeNull();
  });

  it('shows the automatic assignment for Develop and Fix, leaving other roles with the team', async () => {
    const review = { ...workflowFields.nodes[0], name: 'Review', role: 'Reviewer' };
    mockApi({ teams: [{ ...team, members: [{ role: 'Reviewer', agentId: agents[1].id }] }],
      workflows: [{ ...workflows[0], nodes: [...workflowFields.nodes, review] }] });
    readDevelopmentAssignment.mockResolvedValueOnce({ label: 'Parallel team' });
    const { onStart } = await renderDialog();
    expect(screen.getByText(/Develop, Fix.*Parallel team/)).toBeTruthy();
    fireEvent.click(screen.getByText('Step assignments'));
    expect(screen.queryByLabelText('Develop agent')).toBeNull();
    expect(screen.queryByLabelText('Fix agent')).toBeNull();
    expect(screen.queryByLabelText('Develop effort')).toBeNull();
    expect(screen.getByLabelText('Review agent').selectedOptions[0].textContent).toContain('Team dev');
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'a change' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
    expect(onStart.mock.calls[0][0]).not.toHaveProperty('stepOverrides');
    expect(onStart.mock.calls[0][0]).not.toHaveProperty('developmentOptOut');
  });

  it('reports a failed development assignment check without offering a solo override', async () => {
    mockApi();
    readDevelopmentAssignment.mockRejectedValueOnce(new Error('Settings unavailable'));
    await renderDialog();
    expect(screen.getByText(/Settings unavailable/)).toBeTruthy();
    fireEvent.click(screen.getByText('Step assignments'));
    expect(screen.queryByLabelText('Develop agent')).toBeNull();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'a change' } });
    expect(startButton().disabled).toBe(true);
  });

  it('keeps the remote team assignment when automatic development is off', async () => {
    mockApi();
    await renderDialog({ host: 'lab' });
    expect(readDevelopmentAssignment).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Step assignments'));
    expect(screen.getByLabelText('Develop agent').selectedOptions[0].textContent).toContain('Team dev');
  });

  it('shows a missing repository check and blocks Start for automatic development', async () => {
    mockApi();
    readDevelopmentAssignment.mockResolvedValueOnce({ label: 'Parallel team' });
    const base = global.fetch;
    const message = 'No test or build command was found in the repository.';
    global.fetch = vi.fn(async (url, options) => url.includes('/runs/preflight')
      ? { ok: false, status: 409, json: async () => ({ message, detail: message }) } : base(url, options));
    await renderDialog();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'a change' } });
    expect(await screen.findByText(message)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
  });

  it('makes a task from a selected worktree and starts in its repository', async () => {
    const candidate = { path: '/git/worktrees/mobile-spec', name: 'mobile-spec', repository: 'mobile-app', own: false,
      branch: 'feature/spec', head: HEAD, uncommittedCount: 1, selectable: true, reason: null };
    const disabled = { ...candidate, path: '/git/worktrees/mobile-busy', name: 'mobile-busy', selectable: false,
      reason: { code: 'in_use', message: 'An open workflow run is already using it.' } };
    mockApi({ candidates: [candidate, disabled] });
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (url, options) => String(url) === '/api/tasks' && options?.method === 'POST'
      ? { ok: true, status: 201, json: async () => ({ ...TASK, title: 'Spec work', worktreePath: candidate.path,
        state: 'active', branch: candidate.branch, baseBranch: 'main', baseCommit: HEAD, prUrl: null, revision: 1,
        createdAt: stamp.createdAt, updatedAt: stamp.updatedAt, finishedAt: null, folder: null,
        worktrees: [part('7b000000-0000-4000-8000-000000000003', 'mobile-app', candidate.path, { own: false, branch: candidate.branch })] }) }
      : originalFetch(url, options));
    const { onStart } = await renderDialog({ tasks: [] });
    fireEvent.click(where('Worktree'));
    fireEvent.click(screen.getByRole('button', { name: 'Choose ' + candidate.path }));
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'docs/todo.md' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK.id })));
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Spec work') }));
  });

  it.each(['manual', 'terminal'])('preserves the %s selection when Worktree is clicked again', async source => {
    const tree = candidate();
    mockApi({ candidates: [candidate({ path: '/git/other', branch: 'other' }), tree] });
    await renderDialog({ tasks: [], initialCwd: source === 'terminal' ? tree.path + '/src' : null });
    if (source === 'manual') {
      fireEvent.click(where('Worktree'));
      fireEvent.click(screen.getByRole('button', { name: 'Choose ' + tree.path }));
    }
    expect(screen.getByText('Selected worktree')).toBeTruthy();
    if (source === 'manual') fireEvent.click(where('New task'));
    fireEvent.click(where('Worktree'));
    expect(screen.getByText('Selected worktree')).toBeTruthy();
    expect(screen.getByText(tree.path)).toBeTruthy();
  });

  it('disables every repository of a busy task and explains why', async () => {
    const reason = { code: 'in_use', message: 'An open workflow run is already using it.' };
    mockApi({ worktrees: [HOME, worktree({ selectable: false, reason })] });
    const mobile = part('7b000000-0000-4000-8000-000000000003', 'mobile', '/git/mobile', { own: false, first: false });
    await renderDialog({ tasks: [{ ...TASK, worktrees: [...TASK.worktrees, mobile] }] });
    fireEvent.click(where('Worktree'));
    const rows = screen.getAllByRole('button', { name: /Replies/ });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.disabled).toBe(true);
      expect(row.textContent).toContain(reason.message);
    }
  });

  it('keeps the sole selection when another task arrives', async () => {
    const tree = candidate({ path: '/git/other' });
    mockApi({ candidates: [tree] });
    const { refresh } = await renderDialog({ tasks: [] });
    fireEvent.click(where('Worktree'));
    expect(screen.getByText('Selected worktree')).toBeTruthy();
    refresh([TASK]);
    expect(screen.getByText('Selected worktree')).toBeTruthy();
    expect(screen.getByText(tree.path)).toBeTruthy();
  });

  it('keeps an adopted task and switches to it when starting the run fails', async () => {
    const candidate = { path: '/git/worktrees/demo-spec', name: 'demo-spec', repository: 'demo', own: true,
      branch: 'feature/spec', head: HEAD, uncommittedCount: 1, selectable: true, reason: null };
    mockApi({ candidates: [candidate] });
    const originalFetch = global.fetch;
    const made = { ...TASK, title: 'Spec', worktreePath: candidate.path, state: 'active', branch: candidate.branch,
      baseBranch: 'main', baseCommit: HEAD, prUrl: null, revision: 1, createdAt: stamp.createdAt,
      updatedAt: stamp.updatedAt, finishedAt: null, folder: null,
      worktrees: [part('7b000000-0000-4000-8000-000000000003', 'demo', candidate.path, { branch: candidate.branch })] };
    global.fetch = vi.fn(async (url, options) => String(url) === '/api/tasks' && options?.method === 'POST'
      ? { ok: true, status: 201, json: async () => made } : originalFetch(url, options));
    const onStart = vi.fn().mockRejectedValueOnce(new Error('Cannot start run')).mockResolvedValueOnce({ id: 'r2' });
    const { onClose } = await renderDialog({ tasks: [], onStart });
    fireEvent.click(where('Worktree'));
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'work' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(where('Open task').getAttribute('aria-checked')).toBe('true'));
    expect(screen.getByRole('combobox', { name: 'Task' }).value).toBe(TASK.id);
    expect(screen.getByRole('combobox', { name: 'Task' }).selectedOptions[0].disabled).toBe(false);
    expect(screen.getByText('Spec · uncommitted changes')).toBeTruthy();
    expect(screen.getByText('There are uncommitted changes here.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Cannot start run');
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Cannot start run' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry start' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(global.fetch.mock.calls.filter(([url, options]) => String(url) === '/api/tasks' && options?.method === 'POST')).toHaveLength(1);
  });

  it('sends the corrected input to the adopted task after the backend refused the first one', async () => {
    const candidate = { path: '/git/worktrees/demo-spec', name: 'demo-spec', repository: 'demo', own: true,
      branch: 'feature/spec', head: HEAD, uncommittedCount: 1, selectable: true, reason: null };
    mockApi({ candidates: [candidate] });
    const originalFetch = global.fetch;
    const made = { ...TASK, title: 'Spec', worktreePath: candidate.path, state: 'active', branch: candidate.branch,
      baseBranch: 'main', baseCommit: HEAD, prUrl: null, revision: 1, createdAt: stamp.createdAt,
      updatedAt: stamp.updatedAt, finishedAt: null, folder: null,
      worktrees: [part('7b000000-0000-4000-8000-000000000003', 'demo', candidate.path, { branch: candidate.branch })] };
    global.fetch = vi.fn(async (url, options) => String(url) === '/api/tasks' && options?.method === 'POST'
      ? { ok: true, status: 201, json: async () => made } : originalFetch(url, options));
    const refused = Object.assign(new Error('docs/wrong.md is not in the chosen worktree.'), { status: 400 });
    const onStart = vi.fn().mockRejectedValueOnce(refused).mockResolvedValueOnce({ id: 'r2' });
    const { refresh } = await renderDialog({ tasks: [], onStart });
    fireEvent.click(where('Worktree'));
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'docs/wrong.md' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(where('Open task').getAttribute('aria-checked')).toBe('true'));
    refresh([{ ...made, title: 'Refreshed' }]);
    expect(taskOptions()).toHaveLength(1);
    fireEvent.click(where('Worktree'));
    expect(screen.getAllByText(candidate.path)).toHaveLength(1);
    expect(screen.queryByText('Available')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Refreshed/ }));
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'docs/right.md' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(2));
    expect(onStart.mock.calls[1][0]).toMatchObject({ taskId: TASK.id, input: 'docs/right.md' });
    expect(global.fetch.mock.calls.filter(([url, options]) => String(url) === '/api/tasks' && options?.method === 'POST')).toHaveLength(1);
  });

  it('continues from the worktree the terminal is in, its workflow and its todo', async () => {
    const tree = candidate();
    mockApi({ candidates: [tree], workflows: [...workflows, pathWorkflow], suggestions: [suggestion()] });
    await renderDialog({ tasks: [], initialCwd: `${tree.path}/backend` });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workflow' }).value).toBe(pathWorkflow.id));
    expect(where('Worktree').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(tree.path)).toBeTruthy();
    expect(screen.getByLabelText('Input').value).toBe('todos/example.md');
    expect(screen.getByRole('dialog', { name: 'Run workflow' }).textContent).toContain('Continue in demo-feature · feature/x');
    expect(screen.getByText(/Found docs\/todos\/example\.md/)).toBeTruthy();
    expect(screen.getByText(/next is Phase 2 of 2: Next/)).toBeTruthy();
    await waitForPreview();
  });

  it('looks for a todo when the owner chooses an existing worktree by hand', async () => {
    const tree = candidate();
    mockApi({ candidates: [tree], workflows: [...workflows, pathWorkflow], suggestions: [suggestion()] });
    await renderDialog({ tasks: [] });
    fireEvent.click(where('Worktree'));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workflow' }).value).toBe(pathWorkflow.id));
    expect(screen.getByText(tree.path)).toBeTruthy();
    expect(screen.getByLabelText('Input').value).toBe('todos/example.md');
    expect(screen.getByText(/Found docs\/todos\/example\.md/)).toBeTruthy();
  });

  it('does not replace a workflow or input the owner changed while the todo lookup was running', async () => {
    const tree = candidate();
    mockApi({ candidates: [tree], workflows: [workflows[0], workflows[1], pathWorkflow] });
    const originalFetch = global.fetch;
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    global.fetch = vi.fn(async (url, options) => {
      if (String(url).includes('/worktree-suggestions')) {
        await waiting;
        return { ok: true, status: 200, json: async () => ({ worktreePath: tree.path, suggestions: [suggestion()] }) };
      }
      return originalFetch(url, options);
    });
    await renderDialog({ tasks: [], initialCwd: tree.path });
    await waitFor(() => expect(where('Worktree').getAttribute('aria-checked')).toBe('true'));
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/worktree-suggestions'))).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: workflows[1].id } });
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'my own input' } });
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.getByRole('combobox', { name: 'Workflow' }).value).toBe(workflows[1].id);
    expect(screen.getByLabelText('Input').value).toBe('my own input');
  });

  it('fills in a found todo only for the workflow that reads it', async () => {
    const tree = candidate();
    const adaptive = { ...workflowFields, id: '44444444-4444-4444-8444-444444444444', name: 'Adaptive Workflow',
      source: { ...localSource, kind: 'builtin', id: 'adaptive-workflow', version: 1, shipped: false } };
    const otherPath = { ...pathWorkflow, id: '55555555-5555-4555-8555-555555555555', name: 'Plan from spec', progressFile: 'docs/plans/{input}' };
    mockApi({ candidates: [tree], workflows: [...workflows, pathWorkflow, adaptive, otherPath], suggestions: [suggestion(),
      suggestion({ workflowId: otherPath.id, workflowName: otherPath.name, input: 'other.md', progressFile: 'docs/plans/other.md' })] });
    await renderDialog({ tasks: [], initialCwd: tree.path });
    const input = () => screen.getByLabelText('Input').value;
    const choose = ({ id }) => fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: id } });
    await waitFor(() => expect(input()).toBe('todos/example.md'));

    for (const described of [adaptive, workflows[1]]) {
      choose(described);
      expect(input()).toBe('');
      choose(pathWorkflow);
      expect(input()).toBe('todos/example.md');
    }
    choose(otherPath);
    expect(input()).toBe('other.md');
    expect(screen.getByText(/Found docs\/plans\/other\.md.*Plan from spec and its input are filled in/)).toBeTruthy();

    choose(adaptive);
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'Refuse an expired token' } });
    choose(workflows[1]);
    expect(input()).toBe('Refuse an expired token');
  });

  it('leaves the input empty when the owner chose a workflow without a todo before the lookup ended', async () => {
    const tree = candidate();
    mockApi({ candidates: [tree], workflows: [...workflows, pathWorkflow], suggestions: [suggestion()] });
    const originalFetch = global.fetch;
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    global.fetch = vi.fn(async (url, options) => {
      if (String(url).includes('/worktree-suggestions')) await waiting;
      return originalFetch(url, options);
    });
    await renderDialog({ tasks: [], initialCwd: tree.path });
    fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: workflows[1].id } });
    release();
    await waitFor(() => expect(screen.getByText(/Found docs\/todos\/example\.md/)).toBeTruthy());
    expect(screen.getByRole('combobox', { name: 'Workflow' }).value).toBe(workflows[1].id);
    expect(screen.getByLabelText('Input').value).toBe('');
  });

  it('shows an unselectable context worktree with its reason and does not look for a todo', async () => {
    const tree = candidate({ path: '/git/worktrees/demo-busy', name: 'demo-busy', selectable: false,
      reason: { code: 'in_use', message: 'An open workflow run is already using it.' } });
    mockApi({ candidates: [tree] });
    await renderDialog({ tasks: [], initialCwd: tree.path });
    expect(where('Worktree').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(tree.path)).toBeTruthy();
    expect(screen.getByText(/An open workflow run is already using it/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/worktree-suggestions'))).toBe(false);
  });

  it('keeps the context worktree when no todo is found or its lookup fails', async () => {
    const tree = candidate();
    mockApi({ candidates: [tree], workflows: [...workflows, pathWorkflow], suggestions: [] });
    await renderDialog({ tasks: [], initialCwd: tree.path });
    await waitFor(() => expect(screen.getByText(/No todo for a workflow that reads a Progress file/)).toBeTruthy());
    expect(where('Worktree').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('combobox', { name: 'Workflow' }).value).toBe(workflows[0].id);
    expect(screen.getByLabelText('Input').value).toBe('');

    cleanup();
    mockApi({ candidates: [tree] });
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (url, options) => String(url).includes('/worktree-suggestions')
      ? { ok: false, status: 500, json: async () => ({ message: 'The lookup is unavailable.' }) }
      : originalFetch(url, options));
    await renderDialog({ tasks: [], initialCwd: tree.path });
    await waitFor(() => expect(screen.getByText(/Could not look for a todo in this worktree: The lookup is unavailable/)).toBeTruthy());
    expect(where('Worktree').getAttribute('aria-checked')).toBe('true');
  });

  it('chooses an open task whose worktree holds the terminal directory', async () => {
    mockApi({ candidates: [], workflows: [...workflows, pathWorkflow], suggestions: [suggestion()] });
    await renderDialog({ tasks: [TASK], initialCwd: `${TASK.worktreePath}/docs` });
    await waitFor(() => expect(where('Open task').getAttribute('aria-checked')).toBe('true'));
    expect(screen.getByRole('combobox', { name: 'Task' }).value).toBe(TASK.id);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workflow' }).value).toBe(pathWorkflow.id));
  });

  it('keeps dictated paragraphs and selected files in order, then sends the remaining files', async () => {
    mockApi();
    const { onStart } = await renderDialog();
    const input = screen.getByLabelText('Input');
    expect(input.tagName).toBe('TEXTAREA');
    expect(input.rows).toBeGreaterThanOrEqual(6);
    const draft = 'First paragraph.\n\nSecond paragraph.';
    fireEvent.change(input, { target: { value: draft } });
    const first = new File(['first'], 'reference.txt');
    const second = new File(['second'], 'reference.txt');
    const empty = new File([], 'empty.txt');
    const picker = screen.getByLabelText('Attach files');
    expect(picker.multiple).toBe(true);
    fireEvent.change(picker, { target: { files: [first, second] } });
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Remove reference.txt' })).toHaveLength(2));
    fireEvent.drop(screen.getByRole('group', { name: 'Drop workflow attachments' }), { dataTransfer: { files: [empty] } });
    await screen.findByRole('button', { name: 'Remove empty.txt' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove reference.txt' })[0]);
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ input: draft, files: [second, empty] })));
  });

  it('keeps a multiline draft editable in path mode until it fits on one line', async () => {
    mockApi();
    workflows[1].progressFile = 'docs/{input}';
    try {
      await renderDialog();
      fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'First\nSecond' } });
      fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: workflows[1].id } });
      expect(screen.getByLabelText('Input').value).toBe('First\nSecond');
      expect(startButton().disabled).toBe(true);
      fireEvent.change(screen.getByLabelText('Input'), { target: { value: '/tmp/todo.md' } });
      expect(startButton().disabled).toBe(true);
      fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'todo.md' } });
      expect(screen.getByLabelText('Input').tagName).toBe('INPUT');
      await waitForPreview();
    } finally {
      workflows[1].progressFile = null;
    }
  });

  it('retries an unconfirmed start with the original file objects and request ID', async () => {
    mockApi();
    const onStart = vi.fn().mockRejectedValueOnce(new TypeError('Connection lost')).mockResolvedValueOnce({ id: 'r1' });
    const { onClose } = await renderDialog({ onStart });
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'My draft' } });
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [new File(['x'], 'ref.txt')] } });
    await screen.findByRole('button', { name: 'Remove ref.txt' });
    await waitForPreview();
    fireEvent.click(startButton());
    const retry = await screen.findByRole('button', { name: 'Retry start' });
    expect(screen.getByLabelText('Input').disabled).toBe(true);
    fireEvent.click(retry);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onStart.mock.calls[1][0]).toBe(onStart.mock.calls[0][0]);
  });

  it('closes a failed reservation before allowing an edited draft to use a fresh ID', async () => {
    mockApi();
    const runId = 'b00c698b-8a04-41dc-a8df-104b1527faaf';
    const originalFetch = global.fetch;
    let firstId;
    global.fetch = vi.fn(async (url, options) => url.endsWith(`/runs/${runId}/cleanup`)
      ? { ok: true, status: 200, json: async () => ({ runId, provisioningState: 'closed', terminalsClosed: [], terminalsNotClosed: [] }) }
      : originalFetch(url, options));
    const onStart = vi.fn().mockImplementationOnce(async ({ requestId }) => {
      firstId = requestId;
      throw Object.assign(new Error('Could not copy the file'), {
        status: 500, reservation: { requestId, runId, provisioningState: 'failed' },
      });
    }).mockResolvedValueOnce({ id: 'next' });
    await renderDialog({ onStart });
    const file = new File(['x'], 'ref.txt');
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'Keep this draft' } });
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } });
    await screen.findByRole('button', { name: 'Remove ref.txt' });
    await waitForPreview();
    fireEvent.click(startButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Close failed start' }));
    await waitFor(() => expect(screen.getByLabelText('Input').disabled).toBe(false));
    expect(screen.getByLabelText('Input').value).toBe('Keep this draft');
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'Edited\n\ndraft' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(2));
    expect(onStart.mock.calls[1][0]).toMatchObject({ input: 'Edited\n\ndraft', files: [file] });
    expect(onStart.mock.calls[1][0].requestId).not.toBe(firstId);
  });

  it('keeps valid files from a mixed selection and never uploads on cancel', async () => {
    mockApi();
    const { onStart, onClose } = await renderDialog();
    const tooBig = new File([], 'oversize.txt');
    Object.defineProperty(tooBig, 'size', { value: 20 * 1024 * 1024 + 1 });
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [tooBig, new File([], 'valid.txt')] } });
    await screen.findByRole('button', { name: 'Remove valid.txt' });
    expect(screen.getByRole('alert').textContent).toContain('oversize.txt');
    expect(startButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onStart).not.toHaveBeenCalled();
  });

  it('explains the input and path requirement only for a selected templated Progress file', async () => {
    mockApi();
    workflows[0].progressFile = 'docs/{input}';
    workflows[1].progressFile = 'docs/todo.md';
    try {
      await renderDialog();
      expect(screen.getByText("Paste a todo or spec path from this project, or enter the part that replaces {input} in docs/{input}.")).toBeTruthy();
      expect(screen.queryByText('A description of the work, or the path of a file its steps should work from.')).toBeNull();
      fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: workflows[1].id } });
      expect(screen.queryByText(/so this must be that file/)).toBeNull();
      expect(screen.getByText('A description of the work, or the path of a file its steps should work from.')).toBeTruthy();
    } finally {
      workflows[0].progressFile = null;
      workflows[1].progressFile = null;
    }
  });
  it('starts a run in a new task without a title, left to be named from the work, unless one is typed', async () => {
    mockApi();
    const { onStart, onClose } = await renderDialog();

    fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: workflows[0].id } });
    expect(chosenPlace()).toBe('New task');
    expect(startButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'ship the feature' } });
    expect(screen.getByLabelText('Task title').value).toBe('');
    expect(screen.getByLabelText('Task title').placeholder).toBe('Named from the work once the run starts, or type a title');
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith({
      workflowId: workflows[0].id, teamId: team.id, input: 'ship the feature', preflight: expect.objectContaining({digest:"a".repeat(64)}), requestId: expect.stringMatching(/^[\w-]{1,128}$/),
      newTask: {},
    }));
    expect(onClose).toHaveBeenCalled();
  });

  it('cuts a new task from the default base branch unless another is typed, and says which', async () => {
    mockApi({ defaultBaseBranch: 'develop' });
    const { onStart } = await renderDialog();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'ship the feature' } });
    const field = screen.getByLabelText('Base branch');
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('develop (the default)');
    expect(screen.getByText(/own copy of the project from develop,/)).toBeTruthy();
    fireEvent.change(field, { target: { value: ' release/2.1 ' } });
    expect(screen.getByText(/own copy of the project from release\/2\.1,/)).toBeTruthy();
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ newTask: { baseBranch: 'release/2.1' } })));
  });

  it('sends no base branch when none is typed, so the backend applies its default', async () => {
    mockApi();
    const { onStart } = await renderDialog();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'ship the feature' } });
    expect(screen.getByLabelText('Base branch').placeholder).toBe('main (the branch Main is on)');
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ newTask: {} })));
  });

  it('refuses to start with a base branch that is not a branch name', async () => {
    mockApi();
    await renderDialog();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'ship the feature' } });
    fireEvent.change(screen.getByLabelText('Base branch'), { target: { value: 'two words' } });
    expect(screen.getByText(/Use a Git branch name/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
  });

  it('asks for no base branch when the run works in an open task', async () => {
    mockApi();
    await renderDialog();
    fireEvent.click(where('Open task'));
    expect(screen.queryByLabelText('Base branch')).toBeNull();
  });

  it('sends no title again once a typed one is cleared', async () => {
    mockApi();
    const { onStart } = await renderDialog();
    fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: workflows[0].id } });
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'ship the feature' } });
    fireEvent.change(screen.getByLabelText('Task title'), { target: { value: 'Typed' } });
    fireEvent.change(screen.getByLabelText('Task title'), { target: { value: '   ' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ newTask: {} })));
  });

  it('keeps a typed task title whatever the input becomes, at most 80 characters', async () => {
    mockApi();
    const { onStart } = await renderDialog();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: `docs/${'x'.repeat(200)}.md` } });
    expect(screen.getByLabelText('Task title').value).toBe('');
    expect(screen.getByLabelText('Task title').maxLength).toBe(80);
    fireEvent.change(screen.getByLabelText('Task title'), { target: { value: '  WhatsApp replies ' } });
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'docs/todos/replies.md' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ input: 'docs/todos/replies.md', newTask: { title: 'WhatsApp replies' } })));
    expect(onStart.mock.calls[0][0]).not.toHaveProperty('worktreePath');
    expect(onStart.mock.calls[0][0]).not.toHaveProperty('taskId');
  });

  it('blocks Start when preflight is ineligible, lists reasons and does not ask for worktrees', async () => {
    mockApi({ preflight: eligible({
      eligible: false, branch: null, head: null,
      reasons: [{ code: 'not_git_toplevel', message: 'Project path is not a git top-level working tree.' }],
    }) });
    await renderDialog();

    expect(screen.getByText(/not a git top-level/i)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    expect(requestedWorktrees()).toBe(false);
    expect(screen.queryByRole('radiogroup', { name: 'Where to work' })).toBeNull();
  });

  it('warns that uncommitted changes in Main stay out of a new task, without blocking Start', async () => {
    mockApi({ preflight: eligible({ dirty: true }) });
    await renderDialog();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'x' } });

    expect(screen.getByText('Uncommitted changes in Main will not be in the task.')).toBeTruthy();
    expect(screen.getByText(/gets its own copy of the project from main/)).toBeTruthy();
    await waitForPreview();
  });

  it('finds an open task by branch alongside a single unclaimed worktree and starts without adoption', async () => {
    const tree = { path: '/git/other', name: 'other', repository: 'demo', own: true,
      branch: 'feature/spec', head: HEAD, uncommittedCount: 1, selectable: true, reason: null };
    mockApi({ worktrees: [HOME, worktree()], candidates: [tree] });
    const task = { ...TASK, worktrees: [{ ...TASK.worktrees[0], branch: 'task/customization' }] };
    const { onStart } = await renderDialog({ tasks: [BUSY, task] });
    fireEvent.click(where('Worktree'));
    const search = screen.getByRole('searchbox');
    expect(screen.getByRole('button', { name: /Busy one/ }).disabled).toBe(true);
    fireEvent.change(search, { target: { value: 'CUSTOM' } });
    expect(screen.queryByText('No matching worktrees.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Replies/ }));
    expect(chosenPlace()).toBe('Open task');
    expect(screen.getByLabelText('Task').value).toBe(TASK.id);
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'docs/todos/x.md' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK.id })));
    expect(global.fetch.mock.calls.some(([url, options]) => url === '/api/tasks' && options?.method === 'POST')).toBe(false);
  });

  it('searches task worktrees alone and selects the matching repository', async () => {
    mockApi({ worktrees: [HOME, worktree({ dirty: true })] });
    const mobile = part('7b000000-0000-4000-8000-000000000003', 'mobile', '/git/custom', { own: false, first: false });
    await renderDialog({ tasks: [{ ...TASK, worktrees: [...TASK.worktrees, mobile] }] });
    fireEvent.click(where('Worktree'));
    expect(screen.queryByLabelText('Task title')).toBeNull();
    expect(screen.queryByText(/Makes this worktree a task/)).toBeNull();
    expect(screen.getByRole('button', { name: /Replies.*demo/ }).textContent).toContain('uncommitted changes');
    expect(screen.getByRole('button', { name: /Replies.*mobile/ }).textContent).not.toContain('uncommitted changes');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'custom' } });
    fireEvent.click(screen.getByRole('button', { name: /Replies/ }));
    expect(screen.queryByText('There are uncommitted changes here.')).toBeNull();
    expect(screen.getByLabelText('Start in').value).toBe('mobile');
  });

  it('starts in the remaining repository after a merged first worktree', async () => {
    mockApi({ worktrees: [HOME] });
    const mobile = part('7b000000-0000-4000-8000-000000000003', 'mobile', '/git/mobile', { own: false, first: false });
    const { onStart } = await renderDialog({ tasks: [{ ...TASK, worktrees: [{ ...TASK.worktrees[0], state: 'merged' }, mobile] }] });
    fireEvent.click(where('Worktree'));
    const row = screen.getByRole('button', { name: /Replies/ });
    expect(row.disabled).toBe(false);
    fireEvent.click(row);
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'work' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK.id })));
  });

  it('offers a new task, the open tasks of this project by title, and Main', async () => {
    mockApi({ worktrees: [
      HOME,
      worktree({ dirty: true }),
      worktree({ path: '/git/worktrees/demo-busy', name: 'demo-busy', branch: 'busy', selectable: false, reason: { code: 'in_use', message: 'An open workflow run is already using it.' } }),
    ] });
    const gone = { id: '7a000000-0000-4000-8000-000000000003', project: 'Demo', title: 'Vanished', worktreePath: '/git/worktrees/demo-gone', worktrees: [part('7b000000-0000-4000-8000-000000000008', 'demo', '/git/worktrees/demo-gone')] };
    const foreign = { id: '7a000000-0000-4000-8000-000000000004', project: 'Other', title: 'Elsewhere', worktreePath: '/git/worktrees/other', worktrees: [part('7b000000-0000-4000-8000-000000000009', 'other', '/git/worktrees/other')] };
    await renderDialog({ tasks: [TASK, BUSY, gone, foreign] });

    expect(screen.getAllByRole('radio').map(radio => [radio.textContent, radio.disabled])).toEqual([['New task', false], ['Open task', false], ['Worktree', false], ['Main', false]]);
    fireEvent.click(where('Open task'));
    expect(taskOptions()).toEqual([
      { value: TASK.id, label: 'Replies · uncommitted changes', disabled: false },
      { value: BUSY.id, label: 'Busy one — An open workflow run is already using it.', disabled: true },
      { value: gone.id, label: 'Vanished — its files are no longer on disk', disabled: true },
    ]);
  });

  it('does not offer an open task when the project has none, or Main when it cannot take a run', async () => {
    mockApi({ worktrees: [{ ...HOME, selectable: false, reason: { code: 'in_use', message: 'An open workflow run is already using it.' } }] });
    await renderDialog({ tasks: [] });
    expect(where('Open task').disabled).toBe(true);
    expect(where('Open task').title).toBe('This project has no open tasks');
    expect(where('Main').disabled).toBe(true);
    expect(where('Main').title).toBe('An open workflow run is already using it.');
  });

  it('starts a run in the chosen open task and says what that means', async () => {
    mockApi({ preflight: eligible({ dirty: true }), worktrees: [HOME, worktree({ dirty: true })] });
    const { onStart } = await renderDialog();

    fireEvent.click(where('Open task'));
    expect(screen.getByRole('combobox', { name: 'Task' }).value).toBe(TASK.id);
    expect(screen.getByText('Runs in this task as it is, with no Setup step.')).toBeTruthy();
    expect(screen.getByText('There are uncommitted changes here.')).toBeTruthy();
    expect(screen.queryByLabelText('Task title')).toBeNull();
    expect(screen.queryByText(/will not be in the task/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'docs/todos/x.md' } });
    await waitForPreview();
    fireEvent.click(startButton());

    await waitFor(() => expect(onStart).toHaveBeenCalledWith({
      workflowId: workflows[0].id, teamId: team.id, input: 'docs/todos/x.md', preflight: expect.objectContaining({digest:"a".repeat(64)}), requestId: expect.stringMatching(/^[\w-]{1,128}$/), taskId: TASK.id,
    }));
  });

  it('starts in the task the owner is looking at, and in Main when asked', async () => {
    mockApi();
    const { onStart } = await renderDialog({ defaultTaskId: TASK.id });
    expect(chosenPlace()).toBe('Open task');
    expect(screen.getByRole('combobox', { name: 'Task' }).value).toBe(TASK.id);
    fireEvent.click(where('Main'));
    expect(screen.getByText('Runs directly in Main, with no copy of its own and no Setup step.')).toBeTruthy();
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ worktreePath: '/git/demo' })));
    expect(onStart.mock.calls[0][0]).not.toHaveProperty('newTask');
  });

  it('opens on a new task when the task the owner is looking at cannot take a run', async () => {
    mockApi({ worktrees: [
      HOME,
      worktree(),
      worktree({ path: '/git/worktrees/demo-busy', name: 'demo-busy', branch: 'busy', selectable: false, reason: { code: 'in_use', message: 'An open workflow run is already using it.' } }),
    ] });
    await renderDialog({ tasks: [BUSY, TASK], defaultTaskId: BUSY.id });
    expect(chosenPlace()).toBe('New task');
    // Asked for an open task, the owner gets the first one that can take a run.
    fireEvent.click(where('Open task'));
    expect(screen.getByRole('combobox', { name: 'Task' }).value).toBe(TASK.id);
    await waitForPreview();
  });

  it('shows the task the owner is looking at, and why it cannot take a run, when no open task can', async () => {
    mockApi({ worktrees: [
      HOME,
      worktree({ path: '/git/worktrees/demo-busy', name: 'demo-busy', branch: 'busy', selectable: false, reason: { code: 'in_use', message: 'An open workflow run is already using it.' } }),
    ] });
    await renderDialog({ tasks: [BUSY], defaultTaskId: BUSY.id });
    expect(chosenPlace()).toBe('New task');
    fireEvent.click(where('Open task'));
    expect(screen.getByRole('combobox', { name: 'Task' }).value).toBe(BUSY.id);
    expect(screen.getByText('An open workflow run is already using it.', { selector: '.ui-note' })).toBeTruthy();
    expect(startButton().disabled).toBe(true);
  });

  it('falls back to a new task when the task it opened on is no longer open', async () => {
    mockApi();
    await renderDialog({ tasks: [], defaultTaskId: TASK.id });
    expect(chosenPlace()).toBe('New task');
    expect(screen.getByLabelText('Task title')).toBeTruthy();
  });

  it('needs a setup agent only for a new task', async () => {
    mockApi({ preflight: eligible({ eligible: false, reasons: [SETUP_MISSING] }) });
    await renderDialog();
    fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'x' } });

    expect(screen.getByText(SETUP_MISSING.message)).toBeTruthy();
    expect(startButton().disabled).toBe(true);

    fireEvent.click(where('Open task'));
    expect(screen.queryByText(SETUP_MISSING.message)).toBeNull();
    await waitForPreview();
  });

  it('closes and asks for the workflow builder from Edit workflows', async () => {
    mockApi();
    const asked = vi.fn();
    window.addEventListener('codedeck:open-workflow-builder', asked);
    try {
      const { onClose, onStart } = await renderDialog();
      fireEvent.click(screen.getByRole('button', { name: 'Edit workflows…' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(asked).toHaveBeenCalledTimes(1);
      expect(onStart).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('codedeck:open-workflow-builder', asked);
    }
  });

  it('shows the API message when worktrees cannot be listed', async () => {
    global.fetch = vi.fn(async (url) => {
      const target = String(url);
      if (target.endsWith('/pipelines/settings')) return { ok: true, json: async () => ({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, agentPluginsOff: [], revision: 1 }) };
      if (target.includes('/agents') || target.includes('/teams')) return { ok: true, json: async () => ({ data: target.includes('/teams') ? [team] : agents, page: { hasNextPage: false } }) };
      if (target.includes('/workflows')) return { ok: true, json: async () => ({ data: workflows, page: { hasNextPage: false } }) };
      if (target.includes('/runs/preflight')) return json({digest:'a'.repeat(64),ready:true,pendingCount:0,data:[],page:{currentPage:0,size:20,totalElements:0,totalPages:0,hasNextPage:false}});
    if (target.includes('/preflight')) return { ok: true, json: async () => eligible() };
      return { ok: false, status: 500, json: async () => ({ message: 'Pipelines request failed' }) };
    });
    render(<RunWorkflowDialog projectName="Demo" onClose={() => {}} onStart={vi.fn()} />);

    expect((await screen.findByRole('alert')).textContent).toBe('Pipelines request failed');
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
  });

  it('refuses a preflight response with an invalid field', async () => {
    mockApi({ preflight: eligible({ reasons: 'none' }) });
    render(<RunWorkflowDialog projectName="Demo" onClose={() => {}} onStart={vi.fn()} />);

    expect((await screen.findByRole('alert')).textContent).toMatch(/Invalid preflight from the pipelines API: reasons/);
  });

  it('refuses a worktree record with an invalid field instead of rendering it', async () => {
    mockApi({ worktrees: [worktree({ selectable: 'yes' })] });
    render(<RunWorkflowDialog projectName="Demo" onClose={() => {}} onStart={vi.fn()} />);

    expect((await screen.findByRole('alert')).textContent).toMatch(/Invalid worktree from the pipelines API: selectable/);
  });
});

describe('RunWorkflowDialog in a project with several repositories', () => {
  const OTHERS = [{ name: 'mobile-app', path: '/git/mobile-app' }, { name: 'frontend', path: '/git/worktrees/frontend-main' }];
  const repo = (name, path, extra = {}) => ({ name, path, own: false, branch: 'main', head: HEAD, dirty: false, usable: true, reason: null, ...extra });
  const REPOSITORIES = [repo('demo', '/git/demo', { own: true }), repo('mobile-app', '/git/mobile-app', { branch: 'develop' }),
    repo('frontend', '/git/worktrees/frontend-main', { branch: null, head: null, dirty: null, usable: false, reason: { code: 'not_git_toplevel', message: 'This folder is not the top level of a Git working tree.' } })];
  const ACROSS = { id: '7a000000-0000-4000-8000-000000000003', project: 'Demo', title: 'Across', worktreePath: '/git/worktrees/across/mobile-app', worktrees: [
    part('7b000000-0000-4000-8000-000000000003', 'mobile-app', '/git/worktrees/across/mobile-app', { own: false }),
    part('7b000000-0000-4000-8000-000000000004', 'demo', '/git/worktrees/across/demo', { first: false }),
    part('7b000000-0000-4000-8000-000000000005', 'frontend', '/git/worktrees/across/frontend', { own: false, first: false, state: 'merged' }),
  ] };

  function mockRepositories(candidates = []) {
    mockApi({ candidates, worktrees: [HOME, worktree(),
      worktree({ path: '/git/worktrees/across/demo', dirty: true })] });
    const base = global.fetch;
    global.fetch = vi.fn(async (url, options) => {
      if (String(url).includes('/repositories')) return { ok: true, status: 200, json: async () => ({ data: REPOSITORIES, page: { hasNextPage: false, totalElements: REPOSITORIES.length } }) };
      return base(url, options);
    });
  }
  async function renderAcross(props = {}) {
    const onStart = vi.fn(async () => ({ id: 'r1' }));
    render(<RunWorkflowDialog projectName="Demo" repositories={OTHERS} tasks={props.tasks ?? [TASK, ACROSS]} defaultTaskId={props.defaultTaskId ?? null} onClose={vi.fn()} onStart={onStart} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workflow' })).toBeTruthy());
    return { onStart };
  }
  const startIn = () => screen.getByRole('combobox', { name: 'Start in' });
  const options = select => [...select.options].map(option => ({ label: option.textContent, disabled: option.disabled }));
  const type = value => fireEvent.change(screen.getByRole('textbox', { name: 'Input' }), { target: { value } });
  const sent = onStart => { const { requestId, preflight, ...rest } = onStart.mock.calls[0][0]; expect(requestId).toEqual(expect.any(String)); return rest; };

  it('starts an adopted worktree in its repository without including other repositories', async () => {
    const candidate = { path: '/git/worktrees/mobile-spec', name: 'mobile-spec', repository: 'mobile-app', own: false,
      branch: 'feature/spec', head: HEAD, uncommittedCount: 1, selectable: true, reason: null };
    mockRepositories([candidate]);
    const base = global.fetch;
    global.fetch = vi.fn(async (url, options) => String(url) === '/api/tasks' && options?.method === 'POST'
      ? { ok: true, status: 201, json: async () => ({ ...TASK, title: 'Spec', state: 'active', worktreePath: candidate.path,
        branch: candidate.branch, baseBranch: 'develop', baseCommit: HEAD, prUrl: null, revision: 1,
        createdAt: stamp.createdAt, updatedAt: stamp.updatedAt, finishedAt: null, folder: null,
        worktrees: [part('7b000000-0000-4000-8000-000000000003', 'mobile-app', candidate.path,
          { own: false, branch: candidate.branch, baseBranch: 'develop' })] }) }
      : base(url, options));
    const { onStart } = await renderAcross({ tasks: [] });
    fireEvent.click(where('Worktree'));
    type('docs/todo.md');
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalled());
    expect(sent(onStart)).toMatchObject({ taskId: TASK.id, startIn: 'mobile-app' });
    expect(sent(onStart)).not.toHaveProperty('newTask');
  });

  it('asks which repository a new task starts in and which others it includes', async () => {
    mockRepositories();
    const { onStart } = await renderAcross();
    expect(options(startIn())).toEqual([
      { label: 'demo', disabled: false },
      { label: 'mobile-app', disabled: false },
      { label: 'frontend — This folder is not the top level of a Git working tree.', disabled: true },
    ]);
    expect(startIn().value).toBe('demo');
    // The choice is named on screen, not only for assistive technology.
    expect(screen.getByText('Start in')).toBeTruthy();
    // The list New task shows: every repository with where its copy would start from.
    expect(screen.getByRole('group', { name: 'Repositories' })).toBeTruthy();
    expect(screen.getByText('from main')).toBeTruthy();
    expect(screen.getByText('from develop')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Also include/ })).toBeNull();
    // The repository the run starts in is always included; nothing else is unless ticked.
    expect(screen.getByRole('checkbox', { name: 'demo' }).checked).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'demo' }).disabled).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'mobile-app' }).checked).toBe(false);
    expect(screen.getByRole('checkbox', { name: 'frontend' }).disabled).toBe(true);
    type('docs/todos/replies.md');
    fireEvent.change(startIn(), { target: { value: 'mobile-app' } });
    expect(screen.getByRole('checkbox', { name: 'mobile-app' }).checked).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'mobile-app' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'demo' }));
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(sent(onStart)).toEqual({ workflowId: workflows[0].id, teamId: team.id, input: 'docs/todos/replies.md', newTask: { repositories: ['mobile-app', 'demo'] }, startIn: 'mobile-app' });
  });

  it('starts a new task in the project\'s own repository alone when nothing is changed', async () => {
    mockRepositories();
    const { onStart } = await renderAcross();
    fireEvent.change(screen.getByRole('textbox', { name: 'Task title' }), { target: { value: 'Replies' } });
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(sent(onStart)).toEqual({ workflowId: workflows[0].id, teamId: team.id, input: '', newTask: { title: 'Replies', repositories: ['demo'] }, startIn: 'demo' });
  });

  it('asks which repository of an open task the run starts in, among those still open', async () => {
    mockRepositories();
    const { onStart } = await renderAcross({ defaultTaskId: ACROSS.id });
    expect(chosenPlace()).toBe('Open task');
    expect(options(startIn())).toEqual([{ label: 'mobile-app', disabled: false }, { label: 'demo', disabled: false }]);
    expect(startIn().value).toBe('mobile-app');
    expect(screen.queryByText('There are uncommitted changes here.')).toBeNull();
    fireEvent.change(startIn(), { target: { value: 'demo' } });
    expect(screen.getByText('There are uncommitted changes here.')).toBeTruthy();
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(sent(onStart)).toEqual({ workflowId: workflows[0].id, teamId: team.id, input: '', taskId: ACROSS.id, startIn: 'demo' });
  });

  it('starts in an open task with one repository the way it always did', async () => {
    mockRepositories();
    const { onStart } = await renderAcross({ defaultTaskId: TASK.id });
    expect(screen.queryByRole('combobox', { name: 'Start in' })).toBeNull();
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(sent(onStart)).toEqual({ workflowId: workflows[0].id, teamId: team.id, input: '', taskId: TASK.id });
  });

  it('runs in Main of the repository chosen: the project\'s own, or another one\'s own checkout', async () => {
    mockRepositories();
    const { onStart } = await renderAcross();
    fireEvent.click(where('Main'));
    expect(options(startIn())).toEqual([{ label: 'demo', disabled: false }, { label: 'mobile-app', disabled: false }, { label: 'frontend — This folder is not the top level of a Git working tree.', disabled: true }]);
    fireEvent.change(startIn(), { target: { value: 'mobile-app' } });
    expect(screen.getByText('Runs directly in the checkout of mobile-app, with no copy of its own and no Setup step. It changes that repository only.')).toBeTruthy();
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(sent(onStart)).toEqual({ workflowId: workflows[0].id, teamId: team.id, input: '', worktreePath: '/git/mobile-app' });
  });

  it('says why when the repositories cannot be read, and starts nothing', async () => {
    mockApi();
    const base = global.fetch;
    global.fetch = vi.fn(async (url) => {
      if (String(url).includes('/repositories')) return { ok: false, status: 409, json: async () => ({ message: 'Repositories are only available for local projects.' }) };
      return base(url);
    });
    render(<RunWorkflowDialog projectName="Demo" repositories={OTHERS} tasks={[]} onClose={vi.fn()} onStart={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Repositories are only available for local projects.'));
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
  });
});

describe('RunWorkflowDialog reading a todo\'s Repositories line', () => {
  const OTHERS = [{ name: 'mobile-app', path: '/git/mobile-app' }, { name: 'frontend', path: '/git/frontend' }];
  const repo = (name, path, own = false) => ({ name, path, own, branch: 'main', head: HEAD, dirty: false, usable: true, reason: null });
  const REPOSITORIES = [repo('backend', '/git/demo', true), repo('mobile-app', '/git/mobile-app'), repo('frontend', '/git/frontend')];
  const TEMPLATED = [{ ...workflowFields, id: '33333333-3333-4333-8333-333333333333', name: 'Build', progressFile: 'docs/{input}' }, { ...workflowFields, id: '44444444-4444-4444-8444-444444444444', name: 'Loose', progressFile: null }];
  const entry = (repository, role, patch = {}) => ({ repository, role, todo: null, input: null, listed: true, present: null, ...patch });
  const PHONE = entry('mobile-app', 'todo', { todo: 'docs/todos/tag-phone.md', input: 'todos/tag-phone.md', present: true });
  const plan = (patch = {}) => ({ progressFile: 'docs/todos/tag.md', input: 'todos/tag.md', foundIn: 'backend', problem: null,
    repositories: [entry('backend', 'this'), PHONE, entry('frontend', 'minor')], uncommitted: null, ...patch });
  const NOTHING = { progressFile: 'docs/x.md', input: 'x.md', foundIn: null, problem: null, repositories: null, uncommitted: null };

  /** `plans`: what the backend answers for each input typed; a function answers by itself. */
  function mockPlans(plans) {
    const asked = [];
    global.fetch = vi.fn(async (url, options) => {
      const target = String(url);
      const json = body => ({ ok: true, status: 200, json: async () => body });
      if (target.includes('/run-plans')) {
        const body = JSON.parse(options.body);
        asked.push(body);
        const answer = typeof plans === 'function' ? plans(body) : plans[body.input] ?? NOTHING;
        return answer instanceof Error ? { ok: false, status: 409, json: async () => ({ message: answer.message }) } : json(answer);
      }
      if (target.endsWith('/pipelines/settings')) return json({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, agentPluginsOff: [], revision: 1 });
      if (target.includes('/agents') || target.includes('/teams')) return { ok: true, json: async () => ({ data: target.includes('/teams') ? [team] : agents, page: { hasNextPage: false } }) };
      if (target.includes('/workflows')) return json({ data: TEMPLATED, page: { hasNextPage: false } });
      if (target.includes('/runs/preflight')) return json({digest:'a'.repeat(64),ready:true,pendingCount:0,data:[],page:{currentPage:0,size:20,totalElements:0,totalPages:0,hasNextPage:false}});
    if (target.includes('/preflight')) return json(eligible());
      if (target.includes('/tasks/worktree-candidates')) return json({ data: [], page: { currentPage: 0, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false } });
      if (target.includes('/worktree-matches')) return json({ data: [], page: { currentPage: 0, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false } });
      if (target.includes('/worktrees')) return json({ data: [HOME], page: { hasNextPage: false } });
      if (target.includes('/repositories')) return json({ data: REPOSITORIES, page: { hasNextPage: false, totalElements: REPOSITORIES.length } });
      throw new Error(`unexpected request ${target}`);
    });
    return asked;
  }
  async function renderPlanned(props = {}) {
    const onStart = props.onStart ?? vi.fn(async request => ({ id: `run-${request.startIn}` }));
    const onClose = vi.fn();
    render(<RunWorkflowDialog projectName="Demo" repositories={props.repositories ?? OTHERS} tasks={props.tasks ?? []} planDelay={0} onClose={onClose} onStart={onStart} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workflow' })).toBeTruthy());
    return { onStart, onClose };
  }
  const type = value => fireEvent.change(screen.getByRole('textbox', { name: 'Input' }), { target: { value } });
  const startIn = () => screen.getByRole('combobox', { name: 'Start in' });
  const box = name => screen.getByRole('checkbox', { name });
  const calls = onStart => onStart.mock.calls.map(([request, options]) => { const { requestId, preflight, ...rest } = request; expect(requestId).toEqual(expect.any(String)); return [rest, options]; });

  it('pre-fills where the run starts, what the task includes and the other runs to start, and starts them all on Start', async () => {
    const asked = mockPlans({ 'todos/tag.md': plan() });
    const { onStart, onClose } = await renderPlanned();
    type('todos/tag.md');
    await waitFor(() => expect(screen.getByText('From the Repositories line of docs/todos/tag.md.')).toBeTruthy());
    expect(asked.at(-1)).toEqual({ workflowId: TEMPLATED[0].id, project: 'Demo', input: 'todos/tag.md' });
    expect(startIn().value).toBe('backend');
    expect(box('frontend').checked).toBe(true);
    expect(box('mobile-app').checked).toBe(false);
    expect(box('Also start a run in mobile-app with docs/todos/tag-phone.md').checked).toBe(true);

    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const ids = onStart.mock.calls.map(([request]) => request.requestId);
    expect(new Set(ids).size).toBe(2);
    expect(calls(onStart)).toEqual([
      [{ workflowId: TEMPLATED[0].id, teamId: team.id, input: 'todos/tag.md', newTask: { repositories: ['backend', 'frontend'] }, startIn: 'backend' }, undefined],
      // The other run gets a task of its own and does not take the owner away from the first.
      [{ workflowId: TEMPLATED[0].id, teamId: team.id, input: 'todos/tag-phone.md', newTask: { repositories: ['mobile-app'] }, startIn: 'mobile-app' }, { follow: false }],
    ]);
  });

  it('starts only what stays ticked, and lets the owner change every choice', async () => {
    mockPlans({ 'todos/tag.md': plan() });
    const { onStart } = await renderPlanned();
    type('todos/tag.md');
    await waitFor(() => expect(box('frontend').checked).toBe(true));
    fireEvent.click(box('frontend'));
    fireEvent.click(box('Also start a run in mobile-app with docs/todos/tag-phone.md'));
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(calls(onStart)).toEqual([[{ workflowId: TEMPLATED[0].id, teamId: team.id, input: 'todos/tag.md', newTask: { repositories: ['backend'] }, startIn: 'backend' }, undefined]]);
  });

  it('starts in the repository that holds the todo, until the owner picks another', async () => {
    mockPlans({ 'todos/tag-phone.md': { progressFile: 'docs/todos/tag-phone.md', input: 'todos/tag-phone.md', foundIn: 'mobile-app', problem: null, repositories: null, uncommitted: null } });
    await renderPlanned();
    expect(startIn().value).toBe('backend');
    type('todos/tag-phone.md');
    await waitFor(() => expect(startIn().value).toBe('mobile-app'));
    expect(screen.getByText('docs/todos/tag-phone.md is in mobile-app.')).toBeTruthy();
    expect(screen.queryByText(/From the Repositories line/)).toBeNull();
    fireEvent.change(startIn(), { target: { value: 'frontend' } });
    type('todos/tag-tablet.md');
    await waitFor(() => expect(global.fetch.mock.calls.filter(([url]) => String(url).includes('/run-plans')).length).toBeGreaterThan(1));
    expect(startIn().value).toBe('frontend');
  });

  it('does not offer a run it could not start, and says why', async () => {
    mockPlans({ 'todos/tag.md': plan({ repositories: [
      entry('backend', 'this'),
      entry('mobile-app', 'todo', { todo: 'docs/todos/tag-phone.md', input: 'todos/tag-phone.md', present: false }),
      entry('frontend', 'todo', { todo: 'plans/console.md', input: null, present: true }),
      entry('website', 'todo', { todo: 'docs/todos/site.md', input: 'todos/site.md', listed: false }),
      entry('tools', 'minor', { listed: false }),
    ] }) });
    const { onStart } = await renderPlanned();
    type('todos/tag.md');
    await waitFor(() => expect(screen.getByText('From the Repositories line of docs/todos/tag.md.')).toBeTruthy());
    for (const [name, reason] of [
      ['Also start a run in mobile-app with docs/todos/tag-phone.md', 'docs/todos/tag-phone.md is not committed in mobile-app.'],
      ['Also start a run in frontend with plans/console.md', 'plans/console.md does not fit this workflow\'s Progress file, docs/{input}.'],
      ['Also start a run in website with docs/todos/site.md', 'website is not one of this project\'s repositories.'],
    ]) {
      expect(box(name).disabled).toBe(true);
      expect(box(name).checked).toBe(false);
      expect(screen.getByText(reason)).toBeTruthy();
    }
    expect(screen.getByText('The todo names tools, which is not one of this project\'s repositories.')).toBeTruthy();
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
  });

  it('shows a line that could not be read and pre-fills nothing from it', async () => {
    mockPlans({ 'todos/tag.md': plan({ repositories: null, problem: 'backend (major): use this todo, minor, or the path of a .md file inside that repository' }) });
    await renderPlanned();
    type('todos/tag.md');
    await waitFor(() => expect(screen.getByText('The Repositories line of docs/todos/tag.md was not used: backend (major): use this todo, minor, or the path of a .md file inside that repository')).toBeTruthy());
    expect(box('frontend').checked).toBe(false);
    expect(screen.queryByRole('checkbox', { name: /Also start a run/ })).toBeNull();
  });

  describe('a todo that is only in Main\'s uncommitted files', () => {
    const ONLY_IN_MAIN = { progressFile: 'docs/todos/rota.md', input: 'todos/rota.md', foundIn: null, problem: null, repositories: null,
      uncommitted: { repository: 'backend', paths: ['README.md', 'docs/specifications/rota.md', 'docs/todos/rota.md'], more: 2 } };
    const prompt = () => screen.queryByRole('dialog', { name: 'Move Main\'s changes into the new task?' });

    it('says so before Start, asks on Start, and moves Main\'s changes into the new task on yes', async () => {
      mockPlans({ 'todos/rota.md': ONLY_IN_MAIN });
      const { onStart, onClose } = await renderPlanned();
      type('todos/rota.md');
      await waitFor(() => expect(screen.getByText('docs/todos/rota.md is not committed in backend: it is only in Main\'s uncommitted files. Start will offer to move them into the new task.')).toBeTruthy());
      expect(screen.queryByText('Uncommitted changes in Main will not be in the task.')).toBeNull();

      await waitForPreview();
    fireEvent.click(startButton());
      await waitFor(() => expect(prompt()).toBeTruthy());
      expect(onStart).not.toHaveBeenCalled();
      for (const file of ONLY_IN_MAIN.uncommitted.paths) expect(within(prompt()).getByText(file)).toBeTruthy();
      expect(within(prompt()).getByText('and 2 more')).toBeTruthy();

      fireEvent.click(within(prompt()).getByRole('button', { name: 'Move and start' }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(calls(onStart)).toEqual([[{ workflowId: TEMPLATED[0].id, teamId: team.id, input: 'todos/rota.md', newTask: { repositories: ['backend'] }, startIn: 'backend', moveMainChanges: true, skipSync: true }, undefined]]);
    });

    it('starts nothing when the owner keeps the changes in Main', async () => {
      mockPlans({ 'todos/rota.md': ONLY_IN_MAIN });
      const { onStart } = await renderPlanned();
      type('todos/rota.md');
      await waitFor(() => expect(screen.getByText(/only in Main's uncommitted files/)).toBeTruthy());
      await waitForPreview();
    fireEvent.click(startButton());
      await waitFor(() => expect(prompt()).toBeTruthy());
      fireEvent.click(within(prompt()).getByRole('button', { name: 'Keep them in Main' }));
      await waitFor(() => expect(prompt()).toBeNull());
      expect(onStart).not.toHaveBeenCalled();
    });

    it('offers the move in a project with one repository too', async () => {
      mockPlans({ 'todos/rota.md': { ...ONLY_IN_MAIN, uncommitted: { repository: 'demo', paths: ['docs/todos/rota.md'], more: 0 } } });
      const { onStart, onClose } = await renderPlanned({ repositories: [] });
      type('todos/rota.md');
      await waitFor(() => expect(screen.getByText('docs/todos/rota.md is not committed in demo: it is only in Main\'s uncommitted files. Start will offer to move them into the new task.')).toBeTruthy());
      await waitForPreview();
    fireEvent.click(startButton());
      await waitFor(() => expect(prompt()).toBeTruthy());
      fireEvent.click(within(prompt()).getByRole('button', { name: 'Move and start' }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(calls(onStart)).toEqual([[{ workflowId: TEMPLATED[0].id, teamId: team.id, input: 'todos/rota.md', newTask: {}, moveMainChanges: true, skipSync: true }, undefined]]);
    });

    it('offers nothing when the run starts in another repository than the one holding the changes', async () => {
      mockPlans({ 'todos/rota.md': ONLY_IN_MAIN });
      const { onStart } = await renderPlanned();
      type('todos/rota.md');
      await waitFor(() => expect(screen.getByText(/only in Main's uncommitted files/)).toBeTruthy());
      fireEvent.change(startIn(), { target: { value: 'frontend' } });
      expect(screen.queryByText(/only in Main's uncommitted files/)).toBeNull();
      await waitForPreview();
    fireEvent.click(startButton());
      await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
      expect(prompt()).toBeNull();
      expect(calls(onStart)[0][0]).not.toHaveProperty('moveMainChanges');
    });
  });

  it('says so when the todo cannot be looked up, and still lets the run start', async () => {
    mockPlans(() => new Error('Workflow runs are only available for local projects.'));
    const { onStart } = await renderPlanned();
    type('todos/tag.md');
    await waitFor(() => expect(screen.getByText('The todo could not be looked up: Workflow runs are only available for local projects.')).toBeTruthy());
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
  });

  it('keeps the dialog open when the first run does not start, and starts no other', async () => {
    mockPlans({ 'todos/tag.md': plan() });
    const onStart = vi.fn(async () => null);
    const { onClose } = await renderPlanned({ onStart });
    type('todos/tag.md');
    await waitFor(() => expect(box('Also start a run in mobile-app with docs/todos/tag-phone.md').checked).toBe(true));
    await waitForPreview();
    fireEvent.click(startButton());
    await screen.findByRole('button', { name: 'Retry start' });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends files only to the primary run and retries a failed extra independently', async () => {
    mockPlans({ 'todos/tag.md': plan() });
    const onStart = vi.fn().mockResolvedValueOnce({ id: 'primary' }).mockRejectedValueOnce(new TypeError('Offline')).mockResolvedValueOnce({ id: 'extra' });
    const { onClose } = await renderPlanned({ onStart });
    type('todos/tag.md');
    await screen.findByText('Attachments go to the primary run only.');
    const file = new File(['x'], 'ref.txt');
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } });
    await screen.findByRole('button', { name: 'Remove ref.txt' });
    await waitForPreview();
    fireEvent.click(startButton());
    const retry = await screen.findByRole('button', { name: 'Retry remaining runs' });
    expect(onStart.mock.calls[0][0].files).toEqual([file]);
    expect(onStart.mock.calls[1][0]).toMatchObject({ input: 'todos/tag-phone.md', startIn: 'mobile-app' });
    expect(onStart.mock.calls[1][0]).not.toHaveProperty('files');
    fireEvent.click(retry);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onStart.mock.calls[2][0]).toBe(onStart.mock.calls[1][0]);
  });

  it('asks only for a new task of a workflow that reads a Progress file', async () => {
    const asked = mockPlans({ 'todos/tag.md': plan() });
    await renderPlanned();
    fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: TEMPLATED[1].id } });
    type('todos/tag.md');
    fireEvent.change(screen.getByRole('combobox', { name: 'Workflow' }), { target: { value: TEMPLATED[0].id } });
    await waitFor(() => expect(screen.getByText('From the Repositories line of docs/todos/tag.md.')).toBeTruthy());
    expect(asked.every(body => body.workflowId === TEMPLATED[0].id)).toBe(true);
    const before = asked.length;
    fireEvent.click(where('Main'));
    type('todos/other.md');
    await waitFor(() => expect(screen.queryByText(/From the Repositories line/)).toBeNull());
    expect(asked.length).toBe(before);
  });
});

it('shows the inherited team effort in the run step assignments', async () => {
  mockApi({ teams: [{ ...team, members: [{ ...team.members[0], effort: 'high' }] }] });
  await renderDialog();
  fireEvent.click(screen.getByText('Step assignments'));
  const picker = screen.getByLabelText('Develop agent');
  expect(picker.selectedOptions[0].textContent).toBe('Use Team dev · high');
  expect(picker.options[2].textContent).toBe('Team dev');
});

it('uses a team and overrides just one of two steps sharing its role', async () => {
  mockApi();
  const { onStart } = await renderDialog();
  fireEvent.change(screen.getByLabelText('Team'), { target: { value: team.id } });
  fireEvent.click(screen.getByText('Step assignments'));
  expect(screen.getByLabelText('Develop agent').selectedOptions[0].textContent).toContain('Team dev');
  fireEvent.change(screen.getByLabelText('Fix agent'), { target: { value: agents[2].id } });
  fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'a change' } });
  await waitForPreview();
    fireEvent.click(startButton());
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ teamId: team.id, stepOverrides: { Fix: { agentId: agents[2].id, effort: null } } })));
});

it('chooses an effort for a step overridden with a preset agent', async () => {
  const codex = { ...agents[2], launchCommand: 'command codex --model gpt-6-sol' };
  mockApi({ agents: [agents[0], agents[1], codex] });
  const { onStart } = await renderDialog();
  fireEvent.change(screen.getByLabelText('Team'), { target: { value: team.id } });
  fireEvent.click(screen.getByText('Step assignments'));
  expect(screen.queryByLabelText('Fix effort')).toBeNull();
  fireEvent.change(screen.getByLabelText('Fix agent'), { target: { value: codex.id } });
  fireEvent.change(screen.getByLabelText('Fix effort'), { target: { value: 'high' } });
  fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'a change' } });
  await waitForPreview();
    fireEvent.click(startButton());
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ stepOverrides: { Fix: { agentId: codex.id, effort: 'high' } } })));
});

it('allows disabling a step for a single run from Step assignments', async () => {
  mockApi();
  const { onStart } = await renderDialog();
  fireEvent.click(screen.getByText('Step assignments'));
  const toggle = screen.getByLabelText('Run Fix');
  expect(toggle.checked).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.checked).toBe(false);
  expect(screen.getByLabelText('Fix agent').disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'a change' } });
  await waitForPreview();
    fireEvent.click(startButton());
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ disabledSteps: ['Fix'] })));
});

it.each([false, true])('launches Quick change with UX verification enabled: %s', async (enabled) => {
  const draft = buildTemplateDraft('quick-change');
  const members = ['Analyst', 'Developer', 'Tester', 'Committer'].map(role => ({ role, agentId: agents[1].id }));
  if (enabled) members.push({ role: 'UX Reviewer', agentId: agents[2].id });
  mockApi({
    workflows: [{ ...stamp, ...draft, id: workflows[0].id, source: localSource }],
    teams: [{ ...team, members }],
  });
  const { onStart } = await renderDialog();
  fireEvent.click(screen.getByText('Step assignments'));
  const name = 'UX verification and fixes';
  const toggle = screen.getByLabelText(`Run ${name}`);
  const agent = screen.getByLabelText(`${name} agent`);
  expect(toggle.checked).toBe(true);
  if (!enabled) expect(screen.getByText(/No team covers all required roles/).textContent).toContain('UX Reviewer');
  fireEvent.click(toggle);
  expect(toggle.checked).toBe(false);
  expect(agent.disabled).toBe(true);
  if (enabled) {
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(agent.selectedOptions[0].textContent).toBe('Use Trial');
    expect(screen.getByLabelText('Review & Test agent').selectedOptions[0].textContent).toBe('Use Team dev');
    fireEvent.change(agent, { target: { value: agents[0].id } });
  }
  fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'Improve the search form' } });
  await waitForPreview();
    fireEvent.click(startButton());
  await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
  const [body] = onStart.mock.calls[0];
  expect(body.disabledSteps).toEqual(enabled ? undefined : [name]);
  expect(body.stepOverrides).toEqual(enabled ? { [name]: { agentId: agents[0].id, effort: null } } : undefined);
});

it.each(['provide','replace','narrow','defer'])('shows only the page two blocker, rechecks and binds %s', async action => {
  mockApi();
  const base = global.fetch;
  const item = { id:'report', label:'Report contract', source:'spec.md', critical:true, available:false, check:'Validate exchange',reason:'Schema missing' };
  global.fetch = vi.fn(async (url, options) => {
    if (!url.includes('/runs/preflight')) return base(url, options);
    const {intent,decisions} = JSON.parse(options.body);
    expect(intent.project).toBe('Demo');
    const first = url.includes('page=0');
    return {ok:true,json:async()=>({digest:'a'.repeat(64),ready:!!decisions.length,pendingCount:decisions.length?0:1,
      data:first ? Array.from({length:20},(_,i)=>({...item,id:String(i),label:'Other '+i, critical:i>=10, available:i>=10, ...(i<10 && {check:'Check after the run'})})): [item],
      page:{currentPage:first?0:1,size:20,totalPages:2,totalElements:21,hasNextPage:first}})};
  });
  const {onStart} = await renderDialog();
  fireEvent.change(screen.getByLabelText('Input'), { target:{value:'write reports'} });
  expect(startButton().disabled).toBe(true);
  const select = await screen.findByLabelText('Decision for Report contract');
  // Items already provided for stay out of sight; what nobody will check during the run is named.
  expect(screen.getAllByText(/^Other /).map(item => item.textContent)).toEqual(Array.from({length:10},(_,i)=>'Other '+i));
  expect(screen.getAllByLabelText(/^Decision for /)).toHaveLength(1);
  expect(screen.queryByLabelText('Additional dependency')).toBeNull();
  fireEvent.change(select, {target:{value:action}});
  fireEvent.change(screen.getByLabelText('Reason for Report contract'),{target:{value:'test reason'}});
  fireEvent.change(screen.getByLabelText('Evidence or follow-up for Report contract'), {target:{value:'report.json'}});
  fireEvent.click(screen.getByText('Rescan dependencies'));
  await waitForPreview();
  expect(screen.queryByText('Report contract')).toBeNull();
  expect(screen.queryByLabelText(/^Decision for /)).toBeNull();
  expect(screen.getByText('10 checks for you after the run')).toBeTruthy();
  expect(onStart).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Rescan dependencies'));
  expect(startButton().disabled).toBe(true);
  await waitForPreview();
  fireEvent.click(startButton());
  expect(onStart).toHaveBeenCalledWith(expect.objectContaining({preflight:{digest:'a'.repeat(64),decisions:[{id:'report',action,reason:'test reason',value:'report.json'}], additions:[]}}));
});

describe('when a run needs you', () => {
  const step = (name, role, extra = {}) => ({ name, role, prompt: 'Work', repeat: { mode: 'once' }, askOwner: false, approval: false, readOnly: false, ...extra });
  const nodes = [
    step('Clarify', 'Developer', { askOwner: true }), step('Plan', 'Developer', { approval: true }), step('Develop', 'Developer'),
    step('Review', 'Reviewer', { askOwner: true }), step('Test', 'Tester', { askOwner: true, repeat: { mode: 'loop_back', to: 'Develop', max: 3 } }),
  ];
  const everyone = { ...team, members: ['Developer', 'Reviewer', 'Tester'].map(role => ({ role, agentId: agents[1].id })) };
  const stops = async (patch) => {
    mockApi({ teams: [everyone], workflows: [{ ...workflowFields, id: workflows[0].id, name: 'Feature', nodes, ...patch }] });
    await renderDialog();
    return screen.getByRole('note', { name: 'When this run needs you' }).textContent;
  };

  it('names the steps that ask or wait for approval, and never a step that checks the work', async () => {
    expect(await stops({ agentsDecide: true })).toBe('This run waits for you at Clarify (asks you) and Plan (your approval). Every other step runs without you.');
  });
  it('says which other steps can stop to ask while agents may not decide', async () => {
    expect(await stops({ agentsDecide: false })).toBe('This run waits for you at Clarify (asks you) and Plan (your approval). Develop can also stop to ask you, because "Let agents decide" is off in this workflow.');
  });
  it('says so when nothing in the run needs the owner', async () => {
    expect(await stops({ agentsDecide: true, nodes: nodes.slice(2) })).toBe('Every step of this run works without you.');
  });
  it('counts only the steps that will run', async () => {
    await stops({ agentsDecide: true });
    fireEvent.click(screen.getByLabelText('Run Clarify'));
    expect(screen.getByRole('note', { name: 'When this run needs you' }).textContent).toBe('This run waits for you at Plan (your approval). Every other step runs without you.');
  });
});

it('drops a stale launch decision on request when the blocker is resolved in the spec', async () => {
  mockApi();
  const base = global.fetch;
  let changed = false;
  global.fetch = vi.fn(async (url, options) => {
    if (!url.includes('/runs/preflight')) return base(url, options);
    const {decisions} = JSON.parse(options.body);
    if (changed && decisions.length) return {ok:false,status:409,json:async()=>({message:'Dependency changed'})};
    if (changed) return base(url, options);
    return {ok:true,json:async()=>({digest:'1'.repeat(64),ready:!!decisions.length,pendingCount:decisions.length?0:1,
      data:[{id:'report', label:'Report contract',source:'spec.md',critical:true,available:false,check:'Validate exchange',reason:'Schema missing'}],
      page:{currentPage:0,size:20,totalPages:1,totalElements:1,hasNextPage:false}})};
  });
  const {onStart}=await renderDialog();
  fireEvent.change(screen.getByLabelText('Input'), {target:{value:'test draft'}});
  fireEvent.change(await screen.findByLabelText('Decision for Report contract'),{target:{value:'defer'}});
  fireEvent.change(screen.getByLabelText('Reason for Report contract'),{target:{value:'test reason'}});
  fireEvent.change(screen.getByLabelText('Evidence or follow-up for Report contract'), {target:{value:'Review later'}});
  fireEvent.click(screen.getByText('Rescan dependencies'));
  await waitForPreview();
  changed = true;
  fireEvent.click(screen.getByText('Rescan dependencies'));
  await screen.findByText('Dependency changed');
  expect(startButton().disabled).toBe(true);
  fireEvent.click(screen.getByText('Clear launch decisions and rescan'));
  await waitForPreview();
  fireEvent.click(startButton());
  expect(onStart).toHaveBeenCalledWith(expect.objectContaining({preflight:{digest:'a'.repeat(64),decisions:[], additions:[]}}));
});

it('names the checks left for after the run, blocks on scan errors and starts with a fresh spec digest', async () => {
  mockApi();
  const base = global.fetch;
  const rows = Array.from({length:10}, (_, i) => ({
    id:String(i), label:'Live check '+i, source:'docs/integration/issues.md', critical:false,
    available:false, check:'Check after the run', reason:'Left to a person. The run does not wait for it.',
  }));
  const optional = { ...rows[0], id:'cache', label:'Redis cache', check:'Verify Redis cache' };
  let revision = 1;
  global.fetch = vi.fn(async (url, options) => {
    if (!url.includes('/runs/preflight')) return base(url, options);
    if (revision === 2) return {ok:false,status:400,json:async()=>({message:'Invalid dependency'})};
    return {ok:true,json:async()=>({digest:String(revision).repeat(64),ready:true,pendingCount:0,
      data:[...rows, optional],page:{currentPage:0,size:20,totalPages:1,totalElements:11,hasNextPage:false}})};
  });
  const {onStart}=await renderDialog();
  fireEvent.change(screen.getByLabelText('Input'), {target:{value:'test draft'}});
  await waitForPreview();
  expect(screen.getByText('Ready to start')).toBeTruthy();
  expect(screen.getByText('1 optional dependency, not needed to finish: Redis cache')).toBeTruthy();
  const after = screen.getByRole('group', { name: 'Checks for you after the run' });
  const summary = within(after).getByText('10 checks for you after the run');
  expect(after.open).toBe(false);
  expect(startButton().disabled).toBe(false);
  fireEvent.click(summary);
  expect(after.open).toBe(true);
  expect(within(after).getByText(/The run does not wait for them/)).toBeTruthy();
  expect(within(after).getAllByRole('listitem').map(item => item.textContent)).toEqual(rows.map(row => `${row.label}docs/integration/issues.md`));
  expect(screen.queryByLabelText(/^Decision for /)).toBeNull();
  expect(screen.queryByLabelText('Additional dependency')).toBeNull();
  expect(screen.queryByText('Hold')).toBeNull();
  revision = 2;
  fireEvent.click(screen.getByText('Rescan dependencies'));
  await screen.findByText('Invalid dependency');
  expect(startButton().disabled).toBe(true);
  expect(screen.queryByText('Ready to start')).toBeNull();
  revision = 3;
  fireEvent.click(screen.getByText('Rescan dependencies'));
  await waitForPreview();
  fireEvent.click(startButton());
  expect(onStart).toHaveBeenCalledWith(expect.objectContaining({preflight:{digest:'3'.repeat(64),decisions:[], additions:[]}}));
});

it('shows the field detail when a dependency scan is refused', async () => {
  mockApi();
  const base = global.fetch;
  global.fetch = vi.fn(async (url, options) => {
    if (url.includes('/runs/preflight')) {
      return { ok: false, status: 400, json: async () => ({
        message: 'One or more fields failed validation.',
        errors: [{ field: 'preflight', message: 'Requirement document cycle' }],
      }) };
    }
    return base(url, options);
  });
  await renderDialog();
  fireEvent.change(screen.getByLabelText('Input'), { target: { value: 'test draft' } });
  expect(await screen.findByText('Requirement document cycle')).toBeTruthy();
  expect(screen.queryByText('One or more fields failed validation.')).toBeNull();
  expect(startButton().disabled).toBe(true);
});

it('previews combined evidence before starting a renamed loop', async () => {
  const nodes = [workflowFields.nodes[0],{...workflowFields.nodes[1],name:'Controle',role:'Tester',repeat:{mode:'loop_back',max:3,to:'Develop'}}];
  mockApi({workflows:[{...workflows[0],nodes}]});
  await renderDialog();
  expect(await screen.findByText(/Controle — independent review and adverse tests/)).toBeTruthy();
});

it('keeps a dedicated reviewer and removes stale verification role overrides on re-enable',async()=>{
  const nodes=[...workflowFields.nodes,
    {...workflowFields.nodes[0],name:'Review',role:'Reviewer'},
    {...workflowFields.nodes[0],name:'Test',role:'Tester',repeat:{mode:'loop_back',max:3,to:'Develop'}}];
  const members=['Developer','Reviewer','Tester'].map(role=>({role,agentId:agents[1].id}));
  mockApi({workflows:[{...workflows[0],nodes}],teams:[{...team,members}]});
  const {onStart}=await renderDialog();
  fireEvent.click(screen.getByText('Step assignments'));
  const role = name => screen.getByLabelText(name+' verification role');
  const reviewOption = name => within(role(name)).queryByRole('option',{name:'Independent review'});
  expect(screen.getByText('Review — independent review')).toBeTruthy();
  expect(reviewOption('Develop')).toBeNull();
  fireEvent.click(screen.getByLabelText('Run Review'));
  expect(reviewOption('Develop')).toBeTruthy();
  fireEvent.change(role('Develop'),{target:{value:'review-v1'}});
  expect(screen.getByText('Develop — independent review')).toBeTruthy();
  expect(reviewOption('Fix')).toBeNull();
  fireEvent.click(screen.getByLabelText('Run Review'));
  expect(screen.getByText('Review — independent review')).toBeTruthy();
  expect(role('Develop').value).toBe('');
  expect(reviewOption('Develop')).toBeNull();
  fireEvent.change(screen.getByLabelText('Input'),{target:{value:'check it'}});
  await waitForPreview();
  fireEvent.click(startButton());
  await waitFor(()=>expect(onStart).toHaveBeenCalled());
  expect(onStart.mock.calls[0][0].verificationRoles).toBeUndefined();
});

it('maps custom verification roles in step assignments', async () => {
  const nodes = [...workflowFields.nodes,{...workflowFields.nodes[1],name:'Essai',repeat:{mode:'loop_back',max:3,to:'Develop'}}];
  mockApi({workflows:[{...workflows[0],nodes}]});
  const {onStart} = await renderDialog();
  fireEvent.click(screen.getByText('Step assignments'));
  fireEvent.change(screen.getByLabelText('Fix verification role'),{target:{value:'review-v1'}});
  expect(screen.getByText('Fix — independent review')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Input'),{target:{value:'check it'}});
  await waitForPreview();
  fireEvent.click(startButton());
  await waitFor(()=>expect(onStart).toHaveBeenCalledWith(expect.objectContaining({verificationRoles:{Fix:'review-v1'}})));
});

it('shows the owner why disabling the last verification step prevents start', async () => {
  const nodes = [workflowFields.nodes[0],{...workflowFields.nodes[1],name:'Essai',repeat:{mode:'loop_back',max:3,to:'Develop'}}];
  mockApi({workflows:[{...workflows[0],nodes}]});
  await renderDialog();
  fireEvent.click(screen.getByText('Step assignments'));
  fireEvent.click(screen.getByLabelText('Run Essai'));
  expect(screen.getByText(/Keep a verification loop enabled/)).toBeTruthy();
  expect(startButton().disabled).toBe(true);
});

it('shows changed repository suite scope on feature workflows', async () => {
  const nodes = [workflowFields.nodes[0], ...['Reviewer','UX Reviewer'].map(role=>({...workflowFields.nodes[1],name:role,role})),
    {...workflowFields.nodes[1],name:'Essai',role:'Tester',repeat:{mode:'loop_back',max:3,to:'Develop'}}];
  mockApi({workflows:[{...workflows[0],nodes}]});
  await renderDialog();
  expect(await screen.findByText(/suites for all changed repositories/)).toBeTruthy();
});

describe('finding a workflow location from its file', () => {
  const file = 'docs/todos/2026-01-02-124500-review-replies.md';
  const tree = candidate({ path: '/git/trees/a1/demo', name: 'demo' });
  const spec = tree.path + '/' + file.replace('todos/', 'specifications/').replace('.md', '-spec.md');
  const match = path => ({ path, progressFile: file, input: file.slice(5) });
  const detached = { ...tree, branch: null, selectable: false, reason: { code: 'detached', message: 'No branch is checked out in this worktree.' } };
  const type = value => fireEvent.change(screen.getByLabelText('Input'), { target: { value } });
  function setup(candidates, lookup, create) {
    mockApi({ candidates, workflows: [pathWorkflow], suggestions: [suggestion()] });
    const base = global.fetch;
    global.fetch = vi.fn(async (url, options) => {
      if (url.includes('/worktree-matches')) {
        const data = await lookup(new URL(url, 'https://example.test').searchParams.get('input'));
        return { ok: true, json: async () => ({ data, page: { currentPage: 0, size: 100, totalElements: data.length, totalPages: data.length ? 1 : 0, hasNextPage: false } }) };
      }
      if (url.endsWith('/worktree-branch')) return create(JSON.parse(options.body));
      return base(url, options);
    });
  }
  it('resolves a pasted spec in a detached tree, confirms a branch, then previews only the normalized todo', async () => {
    const candidates = [candidate(), detached];
    const create = vi.fn(body => {
      candidates[1] = { ...tree, branch: body.branch };
      return { ok: true, json: async () => ({ worktreePath: tree.path, branch: body.branch }) };
    });
    const lookup = vi.fn(() => [match(tree.path)]);
    setup(candidates, lookup, create);
    const { onStart } = await renderDialog({ tasks: [], initialCwd: candidate().path });
    type(spec);
    const button = await screen.findByRole('button', { name: 'Create branch' });
    expect(lookup).toHaveBeenCalledWith(spec);
    expect(chosenPlace()).toBe('Worktree');
    expect(screen.getByText(tree.path)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.click(button);
    expect(create).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Branch name').value).toBe('codex/review-replies');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm branch creation' }));
    await waitForPreview();
    expect(create).toHaveBeenCalledExactlyOnceWith({ project: 'Demo', worktreePath: tree.path, branch: 'codex/review-replies' });
    expect(onStart).not.toHaveBeenCalled();
    const previews = global.fetch.mock.calls.filter(([url]) => url.includes('/runs/preflight')).map(([, opts]) => JSON.parse(opts.body));
    expect(JSON.stringify(previews)).not.toContain('specifications/');
    expect(JSON.stringify(previews.at(-1))).toContain(file.slice(5));
    expect(JSON.stringify(previews.at(-1))).toContain(tree.path);
  });

  it('keeps branch conflicts visible and the detached checkout blocked', async () => {
    setup([detached], () => [match(tree.path)], () => ({ ok: false, status: 409, json: async () => ({ message: 'Branch already exists.' }) }));
    await renderDialog({ tasks: [] });
    type(file);
    fireEvent.click(await screen.findByRole('button', { name: 'Create branch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm branch creation' }));
    expect(await screen.findByText(/Branch already exists/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
  });

  it('requires an explicit choice among identical todos including Main and open tasks', async () => {
    setup([tree], () => [match(tree.path), match(HOME.path), match(TASK.worktreePath)]);
    const { onStart } = await renderDialog();
    type(file);
    expect(await screen.findByText(/3 locations contain this todo/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Use task Replies' }));
    expect(chosenPlace()).toBe('Open task');
    await waitForPreview();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ input: file.slice(5), taskId: TASK.id })));
  });

  it('lets the owner pick between two matching worktrees and keeps their choice', async () => {
    setup([tree, candidate()], () => [match(tree.path), match(candidate().path)]);
    await renderDialog({ tasks: [] });
    type(file);
    expect(await screen.findByText(/2 locations contain this todo/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Choose ' + tree.path }));
    await waitForPreview();
    expect(screen.getByText(tree.path)).toBeTruthy();
    fireEvent.click(where('New task'));
    expect(chosenPlace()).toBe('New task');
  });

  it('prevents accidental adoption when a manual choice does not contain the resolved todo', async () => {
    setup([tree, candidate()], () => [match(tree.path)]);
    await renderDialog({ tasks: [] });
    type(spec);
    fireEvent.click(await screen.findByRole('button', { name: 'Change location' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose ' + candidate().path }));
    expect(screen.getByText(/This worktree does not contain the selected todo/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Change location' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose ' + tree.path }));
    await waitForPreview();
  });

  it('keeps a unique matching open task visible and sends its normalized input', async () => {
    setup([tree], () => [match(TASK.worktreePath)]);
    const { onStart } = await renderDialog();
    type(file);
    await waitForPreview();
    expect(chosenPlace()).toBe('Open task');
    expect(screen.getByText(TASK.worktreePath)).toBeTruthy();
    fireEvent.click(startButton());
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK.id, input: file.slice(5) })));
  });

  it('allows changing a suggested open task and repository without starting on the wrong path', async () => {
    const across = { ...TASK, worktrees: [...TASK.worktrees, part('7b000000-0000-4000-8000-000000000004', 'mobile', '/git/trees/other', { own: false, first: false })] };
    setup([], () => [match('/git/trees/other')]);
    await renderDialog({ tasks: [across, { ...BUSY, worktrees: [{ ...BUSY.worktrees[0], own: false }] }] });
    type(file);
    const repo = await screen.findByRole('combobox', { name: 'Start in' });
    expect(repo.value).toBe('mobile');
    fireEvent.change(repo, { target: { value: 'demo' } });
    expect(repo.value).toBe('demo');
    expect(startButton().disabled).toBe(true);
    const task = screen.getByRole('combobox', { name: 'Task' });
    fireEvent.change(task, { target: { value: BUSY.id } });
    expect(task.value).toBe(BUSY.id);
  });

  it('ignores stale lookup responses and prevents an unmatched absolute path from reaching preflight', async () => {
    let release;
    const first = new Promise(resolve => { release = resolve; });
    const lookup = vi.fn(value => value === spec ? first : []);
    setup([tree], lookup);
    await renderDialog({ tasks: [] });
    type(spec);
    await waitFor(() => expect(lookup).toHaveBeenCalledWith(spec));
    type('/other/docs/todos/unknown.md');
    expect(await screen.findByText(/No matching todo/)).toBeTruthy();
    release([match(tree.path)]);
    await first;
    expect(chosenPlace()).toBe('New task');
    expect(startButton().disabled).toBe(true);
    expect(global.fetch.mock.calls.some(([url]) => url.includes('/runs/preflight') || url.includes('/run-plans'))).toBe(false);
  });
});
