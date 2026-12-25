import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));
import CrewSettings from '../CrewSettings';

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
const PROVIDERS = [{ id: 'claude', efforts: ['low', 'high'] }, { id: 'codex', efforts: ['minimal', 'high'] }];
const AGENTS = [
  { id: '1', name: 'Team of agents', launchCommand: 'node /srv/app/crew/bin/codedeck-crew.mjs run --profile small' },
  { id: '2', name: 'Plain', launchCommand: 'codex --model gpt-6' },
];

let stored, refusal, puts, onDirtyChange;
beforeEach(() => {
  stored = { enabled: true, revision: revision(1), providers: PROVIDERS, profiles: { small: profile(), solo: profile() }, example: { standard: profile() } };
  refusal = null;
  puts = [];
  onDirtyChange = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (_url, { method = 'GET', body } = {}) => {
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
  it('shows who uses the crew and how large it can become', async () => {
    await open();
    expect(screen.getByText(/used by Team of agents/)).toBeTruthy();
    expect(screen.getByLabelText('Most agents at once').value).toBe('2');
    expect(screen.getByRole('status').textContent).toMatch(/at most 2 agents at once.*lists 3/);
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
    expect(screen.getByRole('status').textContent).toMatch(/at most 1 agent at once/);
  });

  it('lets the agents decide, within the same limits', async () => {
    await open();
    fireEvent.click(screen.getByRole('radio', { name: 'The agents decide' }));
    expect(screen.getByRole('status').textContent).toMatch(/Starts with one agent \(builder\).*never more than 2 at once, 3 agents in a round/);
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

  it('offers the example where no crew is set up', async () => {
    stored = { ...stored, profiles: {}, revision: null };
    await open();
    expect(screen.queryByRole('button', { name: /Switch crews/ })).toBeNull();
    press('Set up a crew');
    press('Save crew');
    await waitFor(() => expect(puts).toEqual([{ enabled: true, revision: null, profiles: { standard: profile() } }]));
  });

  it('says why the settings cannot be read, and reads them again', async () => {
    refusal = { status: 409, message: 'profiles.json is not JSON' };
    await open();
    expect(screen.getByRole('alert').textContent).toBe('profiles.json is not JSON');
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
