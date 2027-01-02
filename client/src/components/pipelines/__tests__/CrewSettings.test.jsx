import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));
import CrewSettings from '../CrewSettings';
import { readDevelopmentAssignment } from '../AgentSettings';

const profile = (more = {}) => ({
  staffing: 'fixed',
  members: [
    { name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 1 },
    { name: 'second', provider: 'codex', model: 'gpt-6', effort: null, count: 2 },
  ],
  reporter: 'builder', skipPermissions: true,
  limits: { active: 2, total: 3, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null },
  ...more,
});
const revision = n => String(n).repeat(64);
const PROVIDERS = [{ id: 'claude', efforts: ['low', 'high'] }, { id: 'codex', efforts: ['minimal', 'high'] }, { id: 'opencode', efforts: ['high'] }];
const AGENTS = [
  { id: '1', name: 'Team of agents', launchCommand: 'node /srv/app/crew/bin/codedeck-crew.mjs run --profile small' },
  { id: '2', name: 'Plain', launchCommand: 'codex --model gpt-6' },
];

let stored, offered, refusal, puts, onDirtyChange, records;
beforeEach(() => {
  stored = { enabled: true, revision: revision(1), providers: PROVIDERS, profiles: { small: profile(), solo: profile() }, example: { standard: profile() } };
  offered = [
    { id: 'claude', models: ['opus', 'sonnet'], problem: null },
    { id: 'codex', models: ['gpt-7', 'gpt-6'], problem: null },
    { id: 'opencode', models: ['lab/one', 'lab/two', 'shop/one'], problem: null },
  ];
  refusal = null;
  records = [];
  puts = [];
  onDirtyChange = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    if (url.startsWith('/api/crew-settings/models')) {
      if (offered === null) return { ok: false, status: 500, json: async () => ({ message: 'The models could not be read' }) };
      return { ok: true, status: 200, json: async () => ({ data: offered, page: { currentPage: 0, size: 100, totalElements: offered.length, totalPages: 1, hasNextPage: false } }) };
    }
    if (url.startsWith('/api/crew-settings/starters')) {
      const profile = new URL(url, 'http://localhost').searchParams.get('profile');
      if (records === null) return { ok: false, status: 500, json: async () => ({ message: 'The records could not be read' }) };
      return { ok: true, status: 200, json: async () => ({
        asOf: '2026-01-05T09:00:00.000Z', profile, rotation: 2, data: records, page: { currentPage: 0, size: 100, totalElements: records.length, totalPages: records.length ? 1 : 0, hasNextPage: false },
      }) };
    }
    if (method === 'PUT') puts.push(JSON.parse(body));
    if (refusal) return { ok: false, status: refusal.status, json: async () => refusal };
    if (method === 'PUT') stored = { ...stored, ...puts.at(-1), revision: revision(puts.length + 1) };
    return { ok: true, status: 200, json: async () => structuredClone(stored) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const open = async () => {
  const view = render(<CrewSettings active agents={AGENTS} onDirtyChange={onDirtyChange} />);
  await screen.findByRole('heading', { name: 'Crew' });
  return view;
};
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = name => fireEvent.click(screen.getByRole('button', { name }));

describe('Settings → Agents → Crew', () => {
  it('explains the selected workflow host, member access and first checks for a new project', async () => {
    await open();
    const assignment = screen.getByText(/new and resumed workflows/i).textContent;
    expect(assignment).toMatch(/Develop.*Developer.*team.*step.*Use Crew/i);
    expect(assignment).toMatch(/selected host.*without asking.*your permissions/i);
    expect(screen.getByText(/exactly one saved/i).textContent).toMatch(/all projects.*local and remote/i);
    const checks = screen.getByText(/test and build commands/i).textContent;
    expect(checks).toMatch(/only documentation.*test.*fail.*pass/i);
    expect(checks).toMatch(/existing projects.*diagnos.*require/i);
    expect(screen.getByText(/Team of agents handles development/)).toBeTruthy();
  });

  it.each(['active', 'total', 'members'])('flags insufficient %s before launching automatic development', async field => {
    const selected = stored.profiles.small;
    if (field === 'members') selected.members = [selected.members[0]];
    else selected.limits[field] = 1;
    expect((await readDevelopmentAssignment(AGENTS)).problem).toMatch(/requires at least two agents/);
  });

  it('uses the saved launch agent when enabled, and ignores unconfigured and disabled settings', async () => {
    expect(await readDevelopmentAssignment(AGENTS)).toMatchObject({ label: 'Crew · Team of agents', toggleLabel: 'Use Crew', launcherIds: ['1'] });
    stored.enabled = false;
    expect(await readDevelopmentAssignment(AGENTS)).toBeNull();
    stored.enabled = true;
    stored.revision = null;
    stored.profiles = {};
    expect(await readDevelopmentAssignment(AGENTS)).toBeNull();
  });

  it('offers every saved profile for one run, with why one cannot be used', async () => {
    stored.profiles.solo.limits.active = 1;
    const { profile: current, profiles } = await readDevelopmentAssignment(AGENTS);
    expect(current).toBe('small');
    expect(profiles).toEqual([
      { name: 'small', staffing: 'fixed', agents: ['opus', 'gpt-6 ×2'], problem: null }, { name: 'solo', staffing: 'fixed', agents: ['opus', 'gpt-6 ×2'], problem: expect.stringMatching(/at least two agents/) },
    ]);
    expect((await readDevelopmentAssignment(AGENTS, 'solo')).problem).toMatch(/at least two agents/);
    expect((await readDevelopmentAssignment(AGENTS, 'gone')).problem).toMatch(/gone/);
    delete stored.profiles.small;
    stored.profiles.solo.limits.active = 2;
    expect(await readDevelopmentAssignment(AGENTS)).toMatchObject({ profile: null, problem: expect.stringMatching(/profile/), profiles: [{ name: 'solo' }] });
    expect((await readDevelopmentAssignment(AGENTS, 'solo')).problem).toBeUndefined();
  });

  it('names the agents of a profile by their model, without the plan it comes from', async () => {
    stored.profiles.small.members = [
      { name: 'a', provider: 'opencode', model: 'some-plan/model-one', effort: null, count: 1 },
      { name: 'b', provider: 'codex', model: 'model-two', effort: null, count: 2 },
    ];
    const { profiles } = await readDevelopmentAssignment(AGENTS);
    expect(profiles.find(item => item.name === 'small').agents).toEqual(['model-one', 'model-two ×2']);
  });

  it('reports a missing, ambiguous or unknown launch profile, and unavailable settings', async () => {
    expect(await readDevelopmentAssignment([])).toMatchObject({ problem: expect.stringMatching(/exactly one saved/i), toggleLabel: 'Use Crew' });
    expect((await readDevelopmentAssignment([...AGENTS, AGENTS[0]])).problem).toMatch(/exactly one saved/i);
    stored.profiles = { other: profile() };
    expect((await readDevelopmentAssignment(AGENTS)).problem).toMatch(/profile/);
    refusal = { status: 409, message: 'Settings changed' };
    await expect(readDevelopmentAssignment(AGENTS)).rejects.toThrow('Settings changed');
  });

  it('shows who uses the crew and how large it can become', async () => {
    await open();
    expect(screen.getByText(/used by Team of agents/)).toBeTruthy();
    expect(screen.getByLabelText('Most agents at once').value).toBe('2');
    expect(screen.getByRole('status').textContent).toMatch(/assigns at least two developers to parallel tasks in separate terminals.*at most 2 agents at once.*lists 3/);
    fireEvent.change(screen.getByLabelText('Crew profile'), { target: { value: 'solo' } });
    expect(screen.getByText(/no saved agent uses it/)).toBeTruthy();
  });

  it('saves the limits as numbers and shows what the backend answered', async () => {
    await open();
    expect(screen.getByRole('button', { name: 'Save crew' }).disabled).toBe(true);
    type('Most agents at once', '1');
    type('Most agents started in a round', '1');
    type('Tokens per round (blank: no limit)', '500000');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    press('Save crew');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Crew settings saved' }));
    expect(puts).toEqual([{
      enabled: true, revision: revision(1),
      profiles: { small: profile({ limits: { ...profile().limits, active: 1, total: 1, tokens: 500000 } }), solo: profile() },
    }]);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole('status').textContent).toMatch(/requires at least two agents/);
  });

  it('lets the agents decide, within the same limits', async () => {
    await open();
    fireEvent.click(screen.getByRole('radio', { name: 'The agents decide' }));
    expect(screen.getByRole('status').textContent).toMatch(/assigns at least two developers to parallel tasks in separate terminals.*at most 2 agents at once/);
    expect(screen.getByRole('status').textContent).toMatch(/agents split the work.*scheduler assigns.*independent/i);
    expect(screen.queryByLabelText('How many of member 1')).toBeNull();
    press('Save crew');
    await waitFor(() => expect(puts[0]?.profiles.small.staffing).toBe('self'));
  });

  it('switches crews off by itself and keeps an unsaved change as a draft', async () => {
    await open();
    type('Most agents at once', '1');
    press('Switch crews off');
    await screen.findByText('Crews are off');
    expect(puts).toEqual([{ enabled: false, revision: revision(1), profiles: { small: profile(), solo: profile() } }]);
    expect(screen.getByLabelText('Most agents at once').value).toBe('1');
    press('Save crew');
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toMatchObject({ enabled: false, revision: revision(2), profiles: { small: { limits: { active: 1 } } } });
  });

  it('shows how each agent did as they took turns to start, until its row is changed', async () => {
    const record = more => ({ waiting: true, started: 6, sentBack: [1, 1, 1, 1, 1], completed: 5, agentMs: 600_000, othersAverage: 4, advice: null, nextEffort: null, ...more });
    records = [
      record({ name: 'builder', provider: 'claude', model: 'opus', effort: 'high', sentBack: [4, 4, 4, 4, 4], othersAverage: 1, advice: 'replace' }),
      record({ name: 'second', provider: 'codex', model: 'gpt-6', effort: null }),
    ];
    await open();
    const [first, second] = (await screen.findAllByText(/^Started 6 runs/)).map(one => one.closest('li'));
    expect(within(first).getByLabelText('Name of member 1')).toBeTruthy();
    expect(within(first).getByText(/Not holding its place.*Replace it with another agent/)).toBeTruthy();
    expect(within(second).queryByText(/Not holding its place/)).toBeNull();
    expect(screen.getByText(/take turns to start a run/)).toBeTruthy();

    // What it did as one model says nothing about another.
    type('Model of member 1', 'sonnet');
    expect(within(first).queryByText(/Started|Not holding/)).toBeNull();
    const reads = () => fetch.mock.calls.filter(([url]) => url.startsWith('/api/crew-settings/starters')).length;
    const before = reads();
    press('Save crew');
    await waitFor(() => expect(reads()).toBe(before + 1));
  });

  it('asks nothing about a profile that is not saved, and still edits when the records cannot be read', async () => {
    records = null;
    await open();
    expect((await screen.findByRole('alert')).textContent).toBe('How the agents did could not be read: The records could not be read');
    type('Name of member 1', 'first');
    expect(screen.getByRole('button', { name: 'Save crew' }).disabled).toBe(false);
    press('New profile');
    type('Name of the new profile', 'night');
    press('Create profile');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes('profile=night'))).toBe(false);
  });

  it('distinguishes native Cursor, its Grok Build successor and Antigravity in a self-staffed crew', async () => {
    stored.providers = [...PROVIDERS, { id: 'agy', efforts: ['medium'] }, { id: 'cursor', efforts: [] }, { id: 'grok', efforts: ['high'] }];
    stored.profiles.small.staffing = 'self';
    offered.push({ id: 'agy', models: ['gemini-4-neon-medium'], problem: null },
      { id: 'cursor', models: [], problem: 'cursor-agent opens Grok Build. Select Grok Build.' },
      { id: 'grok', models: ['grok-4.7'], problem: null });
    await open();
    const options = within(screen.getByLabelText('CLI of member 1'));
    expect(options.getByRole('option', { name: 'Antigravity (agy)' }).value).toBe('agy');
    expect(options.getByRole('option', { name: 'Cursor (native)' }).value).toBe('cursor');
    expect(options.getByRole('option', { name: 'Grok Build' }).value).toBe('grok');
    type('CLI of member 1', 'cursor');
    expect(await screen.findByText(/cursor-agent opens Grok Build/)).toBeTruthy();
    type('CLI of member 1', 'grok');
    type('Model of member 1', 'grok-4.7');
    type('CLI of member 2', 'agy');
    type('Model of member 2', 'gemini-4-neon-medium');
    press('Save crew');
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].profiles.small.members.map(m => m.provider)).toEqual(['grok', 'agy']);
  });

  it('changes the line-up, and the reporter stays one of it', async () => {
    await open();
    type('Name of member 1', 'lead');
    expect(screen.getByLabelText('Who writes the report').value).toBe('lead');
    type('CLI of member 1', 'codex');
    expect(screen.getByLabelText('Model of member 1').value).toBe('');
    expect(within(screen.getByLabelText('Effort of member 1')).getAllByRole('option').map(one => one.value)).toEqual(['', 'minimal', 'high']);
    press('Remove member 1');
    expect(screen.getByLabelText('Who writes the report').value).toBe('second');
    expect(screen.queryByRole('button', { name: 'Remove member 1' })).toBeNull();
    press('Add an agent');
    type('Model of member 2', 'opus');
    press('Save crew');
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].profiles.small).toMatchObject({
      reporter: 'second', members: [profile().members[1], { name: 'member-2', provider: 'claude', model: 'opus', effort: null, count: 1 }],
    });
  });

  it('shows a reporter of its own, changes it, and hands the report back to a member', async () => {
    stored.profiles.small.reporter = { provider: 'claude', model: 'sonnet', effort: 'low' };
    await open();
    await waitFor(() => expect(screen.getByLabelText('Model of the reporter').disabled).toBe(false));
    expect(screen.getByLabelText('CLI of the reporter').value).toBe('claude');
    expect(screen.getByLabelText('Model of the reporter').value).toBe('sonnet');
    expect(screen.getByLabelText('Effort of the reporter').value).toBe('low');
    press('Remove member 1');
    type('CLI of the reporter', 'codex');
    expect(screen.getByLabelText('Model of the reporter').value).toBe('');
    type('Model of the reporter', 'gpt-7');
    refusal = { status: 400, message: 'One or more fields failed validation.', errors: [{ field: 'profiles.small.reporter.model', message: 'is not offered' }] };
    press('Save crew');
    expect(await screen.findByText('is not offered')).toBeTruthy();
    expect(puts[0].profiles.small.reporter).toEqual({ provider: 'codex', model: 'gpt-7', effort: null });
    refusal = null;
    type('Who writes the report', 'second');
    expect(screen.queryByLabelText('CLI of the reporter')).toBeNull();
    press('Save crew');
    await waitFor(() => expect(puts[1]?.profiles.small.reporter).toBe('second'));
  });

  it('gives the report to an agent of its own, starting from the member that wrote it', async () => {
    await open();
    type('Who writes the report', 'an agent of its own');
    press('Save crew');
    await waitFor(() => expect(puts[0]?.profiles.small.reporter).toEqual({ provider: 'claude', model: 'opus', effort: 'high' }));
  });

  it.each([{ provider: 'claude', model: '', effort: null }, { provider: '', model: 'opus', effort: null }, { provider: 'claude', model: 'opus' }, '', null])(
    'refuses a stored reporter it cannot read (%o)', async reporter => {
      stored.profiles.small.reporter = reporter;
      render(<CrewSettings active agents={AGENTS} onDirtyChange={onDirtyChange} />);
      expect((await screen.findByRole('alert')).textContent).toMatch(/profiles\.small\.reporter/);
    });

  const choices = async (n) => {
    await waitFor(() => expect(screen.getByLabelText(`Model of member ${n}`).disabled).toBe(false));
    return within(screen.getByLabelText(`Model of member ${n}`)).getAllByRole('option').map(one => one.textContent);
  };

  it('offers the models of the CLI that is chosen', async () => {
    await open();
    expect(await choices(1)).toEqual(['opus', 'sonnet', 'Another model…']);
    type('CLI of member 1', 'codex');
    expect(await choices(1)).toEqual(['Choose a model', 'gpt-7', 'gpt-6', 'Another model…']);
    type('Model of member 1', 'gpt-7');
    type('CLI of member 2', 'opencode');
    await choices(2);
    // Hundreds of them: they are grouped by who serves them.
    expect([...screen.getByLabelText('Model of member 2').querySelectorAll('optgroup')].map(one => one.label)).toEqual(['lab', 'shop']);
    type('Model of member 2', 'shop/one');
    press('Save crew');
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].profiles.small.members.map(one => one.model)).toEqual(['gpt-7', 'shop/one']);
  });

  it('keeps a saved model that is not offered, and takes one that is typed', async () => {
    stored.profiles.small.members[0].model = 'claude-exact-1';
    await open();
    expect(await choices(1)).toEqual(['claude-exact-1 (not in the list)', 'opus', 'sonnet', 'Another model…']);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    fireEvent.change(screen.getByLabelText('Model of member 1'), { target: { value: 'another model' } });
    expect(screen.getByLabelText('Model of member 1').tagName).toBe('INPUT');
    expect(screen.getByLabelText('Model of member 1').value).toBe('claude-exact-1');
    type('Model of member 1', 'claude-exact-2');
    press('Choose the model of member 1 from the list');
    expect(screen.getByLabelText('Model of member 1').value).toBe('claude-exact-2');
    press('Save crew');
    await waitFor(() => expect(puts[0]?.profiles.small.members[0].model).toBe('claude-exact-2'));
  });

  it('lets a model be typed where a CLI has no list, and says why', async () => {
    offered[1] = { id: 'codex', models: [], problem: 'Codex has not stored its models' };
    await open();
    expect(await screen.findByText(/Codex has not stored its models/)).toBeTruthy();
    expect(screen.getByLabelText('Model of member 2').tagName).toBe('INPUT');
    expect(screen.getByLabelText('Model of member 1').tagName).toBe('SELECT');
  });

  it('lets models be typed when the lists cannot be read, and says so', async () => {
    offered = null;
    await open();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The models could not be read' }));
    expect(screen.getByLabelText('Model of member 1').tagName).toBe('INPUT');
  });

  it('shows a refusal at its field, drops none, and keeps what was typed', async () => {
    await open();
    type('Most agents at once', 'many');
    refusal = { status: 400, message: 'One or more fields failed validation.', errors: [
      { field: 'profiles.small.limits.active', message: 'must be a whole number from 1 to 8' },
      { field: 'profiles.solo.limits.total', message: 'must be a whole number from 2 to 32' },
    ] };
    press('Save crew');
    expect(await screen.findByText('must be a whole number from 1 to 8')).toBeTruthy();
    expect(screen.getByText(/must be a whole number from 2 to 32/)).toBeTruthy();
    expect(puts[0].profiles.small.limits.active).toBe('many');
    expect(screen.getByLabelText('Most agents at once').value).toBe('many');
    expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'One or more fields failed validation.' });
  });

  it('adds a profile as a copy of the selected one, with what is typed in it, and saves it', async () => {
    delete stored.profiles.solo;
    await open();
    type('Most agents at once', '3');
    press('New profile');
    type('Name of the new profile', ' large ');
    press('Create profile');
    expect(puts).toEqual([]);
    expect(screen.getByLabelText('Crew profile').value).toBe('large');
    expect(screen.queryByLabelText('Name of the new profile')).toBeNull();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByText(/no saved agent uses it/).textContent).toMatch(/your Crew agent.*run --profile large/);
    type('Most agents started in a round', '6');
    press('Save crew');
    await waitFor(() => expect(puts).toHaveLength(1));
    const limits = { ...profile().limits, active: 3 };
    expect(puts[0].profiles).toEqual({ small: profile({ limits }), large: profile({ limits: { ...limits, total: 6 } }) });
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(screen.getByLabelText('Crew profile').value).toBe('large');
  });

  it.each([
    ['', /1 to 32/], ['Two Words', /1 to 32/], ['a'.repeat(33), /1 to 32/], ['solo', /already/],
  ])('refuses %j as the name of a new profile', async (name, reason) => {
    await open();
    press('New profile');
    type('Name of the new profile', name);
    press('Create profile');
    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.getByLabelText('Name of the new profile').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByLabelText('Crew profile').value).toBe('small');
    expect(screen.getByRole('button', { name: 'Save crew' }).disabled).toBe(true);
  });

  it('creates a new profile on Enter, and drops it on Cancel or Discard changes', async () => {
    await open();
    press('New profile');
    type('Name of the new profile', 'large');
    press('Cancel');
    expect(screen.queryByLabelText('Name of the new profile')).toBeNull();
    press('New profile');
    expect(screen.getByLabelText('Name of the new profile').value).toBe('');
    type('Name of the new profile', 'large');
    fireEvent.keyDown(screen.getByLabelText('Name of the new profile'), { key: 'Enter' });
    expect(screen.getByLabelText('Crew profile').value).toBe('large');
    press('Discard changes');
    expect(within(screen.getByLabelText('Crew profile')).getAllByRole('option').map(one => one.value)).toEqual(['small', 'solo']);
    expect(screen.getByLabelText('Crew profile').value).toBe('small');
  });

  it('offers the example where no crew is set up', async () => {
    stored = { ...stored, profiles: {}, revision: null };
    await open();
    expect(screen.queryByRole('button', { name: /Switch crews/ })).toBeNull();
    press('Set up a crew');
    press('Save crew');
    await waitFor(() => expect(puts).toEqual([{ enabled: true, revision: null, profiles: { standard: profile() } }]));
  });

  it('says why the settings cannot be read, and reads them again', async () => {
    refusal = { status: 409, message: 'Stored Crew settings are invalid' };
    await open();
    expect(screen.getByRole('alert').textContent).toBe('Stored Crew settings are invalid');
    refusal = null;
    press('Read the crew settings again');
    expect(await screen.findByText('Crews are on')).toBeTruthy();
  });

  it('refuses an answer it does not understand', async () => {
    stored = { ...stored, enabled: 'yes' };
    await open();
    expect(screen.getByRole('alert').textContent).toMatch(/Invalid crew settings field enabled/);
  });
});
