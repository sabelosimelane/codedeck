import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { firstUseSettings } from '../../../../../shared/prompt-suggestions.mjs';

const { showToast, api } = vi.hoisted(() => {
  class SuggestionApiError extends Error {
    constructor(kind, message, { status = 0, errors = [] } = {}) { super(message); Object.assign(this, { kind, status, errors }); }
  }
  return {
    showToast: vi.fn(),
    api: { SuggestionApiError, getSuggestionSettings: vi.fn(), saveSuggestionSettings: vi.fn(), getAgentBackground: vi.fn(), saveAgentBackground: vi.fn() },
  };
});
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));
vi.mock('../../../utils/promptSuggestionsApi', () => api);
vi.mock('../AgentList', () => ({ default: () => <section aria-label="Agents" /> }));
vi.mock('../CrewSettings', () => ({ default: () => null, readDevelopmentAssignment: vi.fn() }));
const { listAgents } = vi.hoisted(() => ({ listAgents: vi.fn() }));
vi.mock('../../../utils/pipelinesApi', async importOriginal => ({ ...(await importOriginal()), listAgents }));

import SuggestionSettings from '../SuggestionSettings';
import AgentSettings from '../AgentSettings';

const id = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const STAMPS = { createdAt: '2026-12-26T10:00:00.000Z', updatedAt: '2026-12-26T10:00:00.000Z' };
const agent = (n, name, launchCommand, revision = 1) => ({ id: id(n), name, launchCommand, resetCommand: '/clear', revision, ...STAMPS });
const CLAUDE = agent(1, 'Quick reviewer', 'command claude --model opus');
const CODEX = agent(2, 'Plain codex', 'command codex');
const MUSE = agent(3, 'Muse helper', 'command muse');
const CUSTOM = agent(4, 'Team launcher', 'node /srv/app/launch.mjs run', 3);
const AGENTS = [CLAUDE, CODEX, MUSE, CUSTOM];
const LABELS = ['Claude Code', 'Codex', 'Cursor', 'Antigravity', 'OpenCode', 'Muse', 'Kiro', 'Aider'];

const refused = (status, message, errors) => new api.SuggestionApiError('refused', message, { status, errors });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

let settings, backgrounds, onDirtyChange, onReloadAgents;
const auto = agentId => ({ agentId, agentRevision: AGENTS.find(one => one.id === agentId).revision, revision: 0, mode: 'auto', executable: null, args: [] });
const explicit = (one, more = {}) => ({ agentId: one.id, agentRevision: one.revision, revision: 1, mode: 'explicit', executable: '/opt/example/advisor', args: ['--text-only'], ...more });
const storeSettings = more => { settings = { ...firstUseSettings(), revision: 4, agentId: CLAUDE.id, ...more }; };

beforeEach(() => {
  settings = firstUseSettings();
  backgrounds = {};
  onDirtyChange = vi.fn();
  onReloadAgents = vi.fn();
  api.getSuggestionSettings.mockImplementation(async () => structuredClone(settings));
  api.saveSuggestionSettings.mockImplementation(async (value) => { settings = { ...structuredClone(value), revision: value.revision + 1 }; return structuredClone(settings); });
  api.getAgentBackground.mockImplementation(async agentId => structuredClone(backgrounds[agentId] ?? auto(agentId)));
  api.saveAgentBackground.mockImplementation(async (value) => { backgrounds[value.agentId] = { ...structuredClone(value), revision: value.revision + 1 }; return structuredClone(backgrounds[value.agentId]); });
  listAgents.mockResolvedValue(AGENTS);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks(); });

const ui = (agents = AGENTS, active = true) => <SuggestionSettings agents={agents} active={active} onDirtyChange={onDirtyChange} onReloadAgents={onReloadAgents} />;
async function open(agents) {
  const view = render(ui(agents));
  await screen.findByLabelText('Suggestion advisor');
  return view;
}
const advisor = () => screen.getByLabelText('Suggestion advisor');
const box = label => screen.getByRole('checkbox', { name: `Suggest in ${label} terminals` });
const switches = () => Object.fromEntries(LABELS.map(label => [label, box(label).checked]));
const destination = () => screen.getByRole('group', { name: 'Suggestion destination' });
const button = name => screen.getByRole('button', { name });
const press = name => fireEvent.click(button(name));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const choose = value => type('Suggestion advisor', value);
const loadedCommand = () => screen.findByLabelText('Background command mode');
const dirty = () => onDirtyChange.mock.calls.at(-1)[0];
const toast = (kind, message) => expect(showToast).toHaveBeenCalledWith({ type: kind, message });
const SAVE = 'Save suggestion settings';
const SAVE_COMMAND = 'Save background command';

it('unlocks a stalled settings save, keeps the draft, and offers to read the saved settings', async () => {
  const realApi = await vi.importActual('../../../utils/promptSuggestionsApi');
  api.saveSuggestionSettings.mockImplementationOnce(realApi.saveSuggestionSettings);
  const stalled = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  vi.stubGlobal('fetch', stalled);

  await open();
  vi.useFakeTimers();
  fireEvent.click(box('Claude Code'));
  press(SAVE);
  expect(button('Saving…').disabled).toBe(true);
  expect(box('Claude Code').closest('fieldset').disabled).toBe(true);

  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(stalled).toHaveBeenCalledTimes(1);
  expect(stalled.mock.calls[0][1].signal.aborted).toBe(true);
  expect(screen.getByText('The CodeDeck backend did not answer within 10 seconds.')).toBeTruthy();
  expect(box('Claude Code').checked).toBe(true);
  expect(box('Claude Code').closest('fieldset').disabled).toBe(false);
  expect(button(SAVE).disabled).toBe(false);

  await act(async () => press('Load saved settings'));
  expect(box('Claude Code').checked).toBe(false);
  expect(stalled).toHaveBeenCalledTimes(1);
});

describe('first use and the choice of an advisor', () => {
  it('shows Claude off, the other seven on and no advisor, and saves nothing by itself', async () => {
    await open();
    expect(screen.getByRole('region', { name: 'Next prompt suggestions' })).toBeTruthy();
    expect(switches()).toEqual({ 'Claude Code': false, Codex: true, Cursor: true, Antigravity: true, OpenCode: true, Muse: true, Kiro: true, Aider: true });
    expect(screen.getAllByRole('checkbox')).toHaveLength(8);
    expect(advisor().value).toBe('');
    expect(screen.queryByRole('group', { name: 'Background command' })).toBeNull();
    expect(button(SAVE).disabled).toBe(true);
    expect(api.saveSuggestionSettings).not.toHaveBeenCalled();
    expect(api.getAgentBackground).not.toHaveBeenCalled();
    expect(dirty()).toBe(false);
  });

  it('offers every saved agent, custom commands included', async () => {
    await open();
    const options = within(advisor()).getAllByRole('option');
    expect(options.map(option => [option.textContent, option.disabled])).toEqual([
      ['No advisor (suggestions off)', false], ...AGENTS.map(({ name }) => [name, false]),
    ]);
  });

  it('says before saving who gets what: disclosure, agent, provider and model', async () => {
    await open();
    expect(screen.getByText(/conversation text and project instructions.*may be sent to the chosen agent's provider/i)).toBeTruthy();
    choose(CLAUDE.id);
    await loadedCommand();
    for (const text of ['Quick reviewer', 'Claude Code', 'opus']) expect(destination().textContent).toContain(text);
    choose(CODEX.id);
    await waitFor(() => expect(destination().textContent).toContain('CLI default'));
    expect(destination().textContent).toContain('Codex');
    expect(destination().textContent).not.toContain('opus');
    expect(api.saveSuggestionSettings).not.toHaveBeenCalled();
  });

  it.each([['a provider without automatic detection', MUSE], ['a custom command', CUSTOM]])('names the setup that %s needs', async (_what, one) => {
    await open();
    choose(one.id);
    await loadedCommand();
    expect(destination().textContent).toContain(one.name);
    expect(within(destination()).getByRole('status').textContent.length).toBeGreaterThan(10);
    expect(destination().textContent).not.toContain('launch.mjs');
  });

  it('changes the advisor without touching the switches', async () => {
    storeSettings({ enabled: { ...firstUseSettings().enabled, claude: true, kiro: false } });
    await open();
    const before = switches();
    fireEvent.click(box('Aider'));
    choose(CODEX.id);
    expect(switches()).toEqual({ ...before, Aider: false });
    press(SAVE);
    await waitFor(() => toast('success', 'Suggestion settings saved'));
    expect(api.saveSuggestionSettings).toHaveBeenCalledExactlyOnceWith({
      revision: 4, agentId: CODEX.id,
      enabled: { claude: true, codex: true, cursor: true, agy: true, opencode: true, muse: true, kiro: false, aider: false },
    });
  });
});

describe('the eight switches', () => {
  it.each(LABELS)('switches %s alone', async (label) => {
    await open();
    const before = switches();
    fireEvent.click(box(label));
    expect(switches()).toEqual({ ...before, [label]: !before[label] });
    expect(dirty()).toBe(true);
    fireEvent.click(box(label));
    expect(dirty()).toBe(false);
  });

  it('saves all off, with no advisor', async () => {
    await open();
    for (const label of LABELS) if (box(label).checked) fireEvent.click(box(label));
    press(SAVE);
    await waitFor(() => expect(dirty()).toBe(false));
    expect(Object.values(settings.enabled)).toEqual(Array(8).fill(false));
    expect(settings.agentId).toBeNull();
    expect(Object.values(switches())).toEqual(Array(8).fill(false));
  });

  it('clears the advisor and keeps the switches', async () => {
    storeSettings();
    await open();
    choose('');
    press(SAVE);
    await waitFor(() => expect(settings.revision).toBe(5));
    expect(settings).toMatchObject({ agentId: null, enabled: firstUseSettings().enabled });
  });
});

describe('loading and saving', () => {
  it('shows that it is reading, and no switch until it has read', async () => {
    const read = deferred();
    api.getSuggestionSettings.mockReturnValueOnce(read.promise);
    render(ui());
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    await act(async () => read.resolve(firstUseSettings()));
    expect(screen.getAllByRole('checkbox')).toHaveLength(8);
  });

  it('shows a failed read instead of defaults, and reads again on Retry', async () => {
    api.getSuggestionSettings.mockRejectedValueOnce(refused(500, 'The suggestion settings could not be read'));
    render(ui());
    expect((await screen.findByRole('alert')).textContent).toContain('The suggestion settings could not be read');
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(showToast).not.toHaveBeenCalled();
    press('Retry');
    await screen.findByLabelText('Suggestion advisor');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sends one save however often the button is pressed, and locks the form meanwhile', async () => {
    const save = deferred();
    api.saveSuggestionSettings.mockReturnValueOnce(save.promise);
    await open();
    fireEvent.click(box('Kiro'));
    const saving = button(SAVE);
    fireEvent.click(saving); fireEvent.click(saving);
    expect(saving.disabled).toBe(true);
    expect(box('Kiro').matches(':disabled')).toBe(true);
    expect(advisor().matches(':disabled')).toBe(true);
    await act(async () => save.resolve({ ...firstUseSettings(), revision: 1, enabled: { ...firstUseSettings().enabled, kiro: false } }));
    expect(api.saveSuggestionSettings).toHaveBeenCalledTimes(1);
    expect(box('Kiro').matches(':disabled')).toBe(false);
    expect(box('Kiro').checked).toBe(false);
  });

  it('keeps the draft on a refusal and puts each field error beside its control', async () => {
    api.saveSuggestionSettings.mockRejectedValueOnce(refused(400, 'One or more fields failed validation.', [
      { field: 'agentId', message: 'Choose another agent' }, { field: 'enabled.kiro', message: 'Expected a boolean' }, { field: 'revision', message: 'Expected a nonnegative safe integer' },
    ]));
    await open();
    choose(CLAUDE.id);
    fireEvent.click(box('Kiro'));
    press(SAVE);
    expect((await screen.findByRole('alert')).textContent).toContain('One or more fields failed validation.');
    toast('error', 'One or more fields failed validation.');
    const describedBy = control => document.getElementById(control.getAttribute('aria-describedby'))?.textContent;
    expect(describedBy(advisor())).toBe('Choose another agent');
    expect(describedBy(box('Kiro'))).toBe('Expected a boolean');
    expect(screen.getByText('revision: Expected a nonnegative safe integer')).toBeTruthy();
    expect(advisor().value).toBe(CLAUDE.id);
    expect(box('Kiro').checked).toBe(false);
    expect(dirty()).toBe(true);
  });

  it('shows why an activation was refused, without calling it a conflict', async () => {
    api.saveSuggestionSettings.mockRejectedValueOnce(refused(409, 'Set up a background command first'));
    await open();
    choose(CUSTOM.id);
    press(SAVE);
    expect((await screen.findByRole('alert')).textContent).toContain('Set up a background command first');
    expect(screen.queryByRole('button', { name: 'Load saved settings' })).toBeNull();
    expect(advisor().value).toBe(CUSTOM.id);
  });

  it('keeps the draft on a conflicting save until the saved settings are asked for', async () => {
    await open();
    fireEvent.click(box('Claude Code'));
    storeSettings({ agentId: CODEX.id, enabled: { ...firstUseSettings().enabled, aider: false } });
    api.saveSuggestionSettings.mockRejectedValueOnce(refused(409, 'The settings were changed elsewhere'));
    press(SAVE);
    await screen.findByRole('button', { name: 'Load saved settings' });
    expect(box('Claude Code').checked).toBe(true);
    expect(advisor().value).toBe('');
    press('Load saved settings');
    await waitFor(() => expect(advisor().value).toBe(CODEX.id));
    expect(switches()).toMatchObject({ 'Claude Code': false, Aider: false });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(dirty()).toBe(false);
    fireEvent.click(box('Aider'));
    press(SAVE);
    await waitFor(() => expect(settings.revision).toBe(5));
  });

  it('keeps the draft when the saved settings cannot be read after a conflict', async () => {
    await open();
    fireEvent.click(box('Kiro'));
    api.saveSuggestionSettings.mockRejectedValueOnce(refused(409, 'The settings were changed elsewhere'));
    api.getSuggestionSettings.mockRejectedValue(refused(503, 'Busy, try again'));
    press(SAVE);
    fireEvent.click(await screen.findByRole('button', { name: 'Load saved settings' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Busy, try again'));
    expect(box('Kiro').checked).toBe(false);
    expect(button('Load saved settings')).toBeTruthy();
  });

  it('asks before a conflict reload replaces a different advisor’s command draft', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    storeSettings();
    await open();
    await loadedCommand();
    type('Background command mode', 'explicit');
    type('Executable', '/opt/example/mine');
    fireEvent.click(box('Kiro'));
    storeSettings({ revision: 9, agentId: CODEX.id });
    api.saveSuggestionSettings.mockRejectedValueOnce(refused(409, 'The settings were changed elsewhere'));
    press(SAVE);
    await screen.findByRole('button', { name: 'Load saved settings' });
    await act(async () => press('Load saved settings'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(advisor().value).toBe(CLAUDE.id);
    expect(screen.getByLabelText('Executable').value).toBe('/opt/example/mine');
    await act(async () => press('Load saved settings'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(advisor().value).toBe(CODEX.id);
    expect(api.saveAgentBackground).not.toHaveBeenCalled();
  });

  it('offers the saved settings when the outcome of a save is unknown', async () => {
    api.saveSuggestionSettings.mockRejectedValueOnce(new api.SuggestionApiError('network', 'The backend cannot be reached'));
    await open();
    fireEvent.click(box('Kiro'));
    press(SAVE);
    await screen.findByRole('button', { name: 'Load saved settings' });
    expect(api.saveSuggestionSettings).toHaveBeenCalledTimes(1);
  });
});

describe('the background command', () => {
  it('edits the executable and literal arguments, and sends them unsplit with the reviewed revisions', async () => {
    await open();
    choose(CUSTOM.id);
    await loadedCommand();
    expect(screen.queryByLabelText('Executable')).toBeNull();
    type('Background command mode', 'explicit');
    type('Executable', '/opt/example/advisor');
    press('Add argument'); press('Add argument'); press('Add argument');
    type('Argument 1', '--say'); type('Argument 2', 'dropped'); type('Argument 3', 'two words; $HOME');
    press('Remove argument 2');
    expect(screen.getByLabelText('Argument 2').value).toBe('two words; $HOME');
    expect(dirty()).toBe(true);
    press(SAVE_COMMAND);
    await waitFor(() => toast('success', 'Background command saved'));
    expect(api.saveAgentBackground).toHaveBeenCalledExactlyOnceWith({
      agentId: CUSTOM.id, agentRevision: 3, revision: 0, mode: 'explicit', executable: '/opt/example/advisor', args: ['--say', 'two words; $HOME'],
    });
    expect(api.saveSuggestionSettings).not.toHaveBeenCalled();
    expect(destination().textContent).toContain('/opt/example/advisor');
    expect(within(destination()).queryByRole('status')).toBeNull();
    expect(button(SAVE_COMMAND).disabled).toBe(true);
    expect(advisor().value).toBe(CUSTOM.id);
  });

  it('returns to automatic detection', async () => {
    storeSettings();
    backgrounds[CLAUDE.id] = explicit(CLAUDE);
    await open();
    await loadedCommand();
    expect(screen.getByLabelText('Argument 1').value).toBe('--text-only');
    type('Background command mode', 'auto');
    press(SAVE_COMMAND);
    await waitFor(() => expect(backgrounds[CLAUDE.id]).toEqual({ agentId: CLAUDE.id, agentRevision: 1, revision: 2, mode: 'auto', executable: null, args: [] }));
    await waitFor(() => expect(destination().textContent).toContain('opus'));
  });

  it('asks for a review of a stale command, and saving it unchanged is the review', async () => {
    storeSettings({ agentId: CUSTOM.id });
    backgrounds[CUSTOM.id] = explicit(CUSTOM, { agentRevision: 2 });
    await open();
    await loadedCommand();
    expect(within(destination()).getByRole('status')).toBeTruthy();
    expect(dirty()).toBe(false);
    press(SAVE_COMMAND);
    await waitFor(() => expect(within(destination()).queryByRole('status')).toBeNull());
    expect(backgrounds[CUSTOM.id]).toMatchObject({ agentRevision: 3, revision: 2, args: ['--text-only'] });
  });

  it('puts field errors beside the inputs and keeps what was typed', async () => {
    api.saveAgentBackground.mockRejectedValueOnce(refused(400, 'One or more fields failed validation.', [
      { field: 'executable', message: 'No such file' }, { field: 'args.1', message: 'Looks like a credential' }, { field: 'args', message: 'Too many' },
    ]));
    storeSettings();
    backgrounds[CLAUDE.id] = explicit(CLAUDE, { args: ['a', 'b'] });
    await open();
    await loadedCommand();
    type('Executable', '/opt/example/missing');
    press(SAVE_COMMAND);
    expect((await screen.findByRole('alert')).textContent).toContain('One or more fields failed validation.');
    const describedBy = label => document.getElementById(screen.getByLabelText(label).getAttribute('aria-describedby'))?.textContent;
    expect(describedBy('Executable')).toBe('No such file');
    expect(describedBy('Argument 2')).toBe('Looks like a credential');
    expect(screen.getByText('args: Too many')).toBeTruthy();
    expect(screen.getByLabelText('Executable').value).toBe('/opt/example/missing');
    // An error belongs to the argument it was reported for, not to the one that takes its place.
    press('Remove argument 1');
    expect(screen.getByLabelText('Argument 1').getAttribute('aria-describedby')).toBeNull();
  });

  it('keeps the draft on a conflict and loads the saved command, and the agents, when asked', async () => {
    storeSettings();
    backgrounds[CLAUDE.id] = explicit(CLAUDE);
    await open();
    await loadedCommand();
    type('Argument 1', '--mine');
    backgrounds[CLAUDE.id] = explicit(CLAUDE, { revision: 2, args: ['--theirs'] });
    api.saveAgentBackground.mockRejectedValueOnce(refused(409, 'The command was changed elsewhere'));
    press(SAVE_COMMAND);
    await screen.findByRole('button', { name: 'Load saved command' });
    expect(screen.getByLabelText('Argument 1').value).toBe('--mine');
    press('Load saved command');
    await waitFor(() => expect(screen.getByLabelText('Argument 1').value).toBe('--theirs'));
    expect(onReloadAgents).toHaveBeenCalled();
    expect(dirty()).toBe(false);
  });

  it('shows a failed read of the command and reads it again on Retry', async () => {
    storeSettings();
    api.getAgentBackground.mockRejectedValueOnce(refused(500, 'The command could not be read'));
    await open();
    expect((await screen.findByRole('alert')).textContent).toContain('The command could not be read');
    expect(screen.queryByLabelText('Background command mode')).toBeNull();
    press('Retry');
    await loadedCommand();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores a late answer for an agent that is no longer selected', async () => {
    const late = deferred();
    api.getAgentBackground.mockImplementation(agentId => (agentId === CLAUDE.id ? late.promise : Promise.resolve(auto(agentId))));
    await open();
    choose(CLAUDE.id);
    choose(CODEX.id);
    await loadedCommand();
    await act(async () => late.resolve(explicit(CLAUDE)));
    expect(screen.getByLabelText('Background command mode').value).toBe('auto');
    expect(destination().textContent).not.toContain('/opt/example/advisor');
  });

  it('asks before another advisor replaces an unsaved command', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await open();
    choose(CUSTOM.id);
    await loadedCommand();
    type('Background command mode', 'explicit');
    choose(CLAUDE.id);
    expect(advisor().value).toBe(CUSTOM.id);
    expect(screen.getByLabelText('Background command mode').value).toBe('explicit');
    choose(CLAUDE.id);
    expect(advisor().value).toBe(CLAUDE.id);
    expect(confirm).toHaveBeenCalledTimes(2);
  });
});

describe('changes made elsewhere', () => {
  it('shows a removed advisor as unavailable, and lets the owner clear it', async () => {
    storeSettings({ agentId: CODEX.id });
    await open([CLAUDE]);
    expect(advisor().selectedOptions[0].textContent).toBe('Unavailable agent');
    expect(within(destination()).getByRole('status')).toBeTruthy();
    expect(api.getAgentBackground).not.toHaveBeenCalled();
    choose('');
    press(SAVE);
    await waitFor(() => expect(settings.agentId).toBeNull());
    expect(within(advisor()).queryByText('Unavailable agent')).toBeNull();
  });

  it('follows a rename and asks for the review it calls for', async () => {
    storeSettings({ agentId: CUSTOM.id });
    backgrounds[CUSTOM.id] = explicit(CUSTOM);
    const { rerender } = await open();
    await loadedCommand();
    expect(within(destination()).queryByRole('status')).toBeNull();
    rerender(ui([CLAUDE, { ...CUSTOM, name: 'Renamed', revision: 4 }]));
    expect(advisor().value).toBe(CUSTOM.id);
    expect(destination().textContent).toContain('Renamed');
    expect(within(destination()).getByRole('status')).toBeTruthy();
    await act(async () => {});
    press(SAVE_COMMAND);
    await waitFor(() => expect(backgrounds[CUSTOM.id].agentRevision).toBe(4));
  });

  it('reads again when the tab becomes active', async () => {
    const { rerender } = render(ui(AGENTS, false));
    await screen.findByLabelText('Suggestion advisor');
    storeSettings({ agentId: CODEX.id });
    rerender(ui(AGENTS, true));
    await waitFor(() => expect(advisor().value).toBe(CODEX.id));
  });

  it.each(['before the refresh', 'during the refresh'])('keeps a command edited %s when only the saved advisor changes', async timing => {
    storeSettings();
    const { rerender } = await open();
    await loadedCommand();
    const refresh = deferred();
    api.getSuggestionSettings.mockReturnValueOnce(refresh.promise);
    const changeAdvisor = () => rerender(ui([...AGENTS]));
    if (timing === 'during the refresh') changeAdvisor();
    type('Background command mode', 'explicit');
    type('Executable', '/opt/example/mine');
    if (timing === 'before the refresh') changeAdvisor();
    storeSettings({ revision: 9, agentId: CODEX.id });
    await act(async () => refresh.resolve(settings));
    expect(advisor().value).toBe(CLAUDE.id);
    expect(screen.getByLabelText('Executable').value).toBe('/opt/example/mine');
    expect(dirty()).toBe(true);
    press(SAVE_COMMAND);
    await waitFor(() => expect(backgrounds[CLAUDE.id]?.executable).toBe('/opt/example/mine'));
    expect(backgrounds[CODEX.id]).toBeUndefined();
    expect(api.saveSuggestionSettings).not.toHaveBeenCalled();
    await waitFor(() => expect(advisor().value).toBe(CODEX.id));
  });

  it('keeps both unsaved drafts, and the revisions they were made from, when it reads again', async () => {
    storeSettings();
    const { rerender } = await open();
    await loadedCommand();
    fireEvent.click(box('Kiro'));
    type('Background command mode', 'explicit');
    type('Executable', '/opt/example/mine');
    storeSettings({ revision: 9, agentId: CODEX.id });
    backgrounds[CLAUDE.id] = explicit(CLAUDE, { revision: 7 });
    rerender(ui([...AGENTS]));
    await act(async () => {});
    expect(advisor().value).toBe(CLAUDE.id);
    expect(box('Kiro').checked).toBe(false);
    expect(screen.getByLabelText('Executable').value).toBe('/opt/example/mine');
    press(SAVE_COMMAND);
    await waitFor(() => expect(api.saveAgentBackground.mock.calls[0]?.[0].revision).toBe(0));
    press(SAVE);
    await waitFor(() => expect(api.saveSuggestionSettings.mock.calls[0]?.[0].revision).toBe(4));
  });

  it('does not let a read that started before a save undo it', async () => {
    const { rerender } = await open();
    const slow = deferred();
    api.getSuggestionSettings.mockReturnValueOnce(slow.promise);
    rerender(ui([...AGENTS]));
    fireEvent.click(box('Kiro'));
    press(SAVE);
    await waitFor(() => expect(settings.revision).toBe(1));
    await act(async () => slow.resolve(firstUseSettings()));
    expect(box('Kiro').checked).toBe(false);
    expect(dirty()).toBe(false);
  });

  it('says when a later read fails and keeps what it showed', async () => {
    storeSettings();
    const { rerender } = await open();
    api.getSuggestionSettings.mockRejectedValueOnce(refused(500, 'The suggestion settings could not be read'));
    rerender(ui([...AGENTS]));
    expect((await screen.findByRole('alert')).textContent).toContain('The suggestion settings could not be read');
    expect(advisor().value).toBe(CLAUDE.id);
    press('Retry');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

describe('in Settings → Agents', () => {
  it('shows the section with the saved agents and joins its unsaved state', async () => {
    render(<AgentSettings active onDirtyChange={onDirtyChange} />);
    await screen.findByLabelText('Suggestion advisor');
    await waitFor(() => expect(within(advisor()).getAllByRole('option')).toHaveLength(5));
    await act(async () => {});
    expect(dirty()).toBe(false);
    fireEvent.click(box('Kiro'));
    await waitFor(() => expect(dirty()).toBe(true));
    fireEvent.click(box('Kiro'));
    await waitFor(() => expect(dirty()).toBe(false));
  });
});
