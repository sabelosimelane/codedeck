/** How the agents of a crew profile do as they take turns to start its runs. Agents are invented. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));
import { StarterRecord, StarterRule, StarterWarnings, useCrewStarters } from '../CrewStarters';

const row = (more = {}) => ({
  name: 'ash', provider: 'claude', model: 'opus', effort: 'medium', waiting: false, started: 6, sentBack: [4, 1, 2, 3, 2], completed: 4,
  agentMs: 5 * 38 * 60_000, othersAverage: 1.14, advice: null, nextEffort: null, ...more,
});
const birch = (more = {}) => row({ name: 'birch', provider: 'codex', model: 'gpt-6-sol', ...more });
const page = (data, profile = 'trial') => ({
  asOf: '2026-01-05T09:00:00.000Z', profile, rotation: 3, data, page: { currentPage: 0, size: 100, totalElements: data.length, totalPages: 1, hasNextPage: false },
});

let answers;
beforeEach(() => {
  answers = { trial: page([row(), birch({ waiting: true })]) };
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const profile = new URL(url, 'http://localhost').searchParams.get('profile');
    const body = answers[profile];
    return body.status ? { ok: false, status: body.status, json: async () => body } : { ok: true, status: 200, json: async () => body };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const member = ({ name, provider, model, effort }) => ({ name, provider, model, effort });
function Probe({ profile = 'trial', version = 1, members = [member(row()), member(birch())] }) {
  const starters = useCrewStarters(profile, version);
  return <><StarterRule starters={starters} />{members.map(one => <p key={one.name} data-testid={one.name}><StarterRecord starters={starters} member={one} /></p>)}</>;
}
const words = async (rows, name = 'ash') => {
  answers.trial = page(rows);
  render(<Probe members={rows.map(member)} />);
  await waitFor(() => expect(screen.getByTestId(name).textContent).not.toBe(''));
  return screen.getByTestId(name).textContent;
};

describe('the record of an agent', () => {
  it.each([
    ['checked runs beside those of the others', row(), 'Started 6 runs · sent back per run: 2.4 (others 1.1) · completed 4 of 5 · 38m a run'],
    ['nobody to compare it with', row({ othersAverage: null }), 'Started 6 runs · sent back per run: 2.4 · completed 4 of 5 · 38m a run'],
    ['never sent back', row({ sentBack: [0], started: 1, completed: 1, agentMs: 60_000 }), 'Started 1 run · sent back per run: 0 (others 1.1) · completed 1 of 1 · 1m a run'],
    ['nothing checked yet', row({ sentBack: [], started: 2, completed: 0, agentMs: 0 }), 'Started 2 runs, none checked yet'],
    ['no run yet', row({ sentBack: [], started: 0, completed: 0, agentMs: 0 }), 'Has not started a run yet'],
  ])('says what it has to show: %s', async (_what, one, text) => {
    expect(await words([one, birch({ waiting: true })])).toBe(text + '');
  });

  it('says whose turn it is', async () => {
    expect(await words([row({ waiting: true }), birch({ waiting: true })])).toMatch(/ · may start the next run$/);
    cleanup();
    expect(await words([row({ waiting: true }), birch()])).toMatch(/ · starts the next run$/);
  });

  it.each([
    ['more effort', { advice: 'raise_effort', nextEffort: 'high' }, 'Raise its effort to high.'],
    ['any effort above the default', { effort: null, advice: 'raise_effort' }, 'Choose a higher effort than its CLI takes by itself.'],
    ['another agent', { advice: 'replace' }, 'Replace it with another agent.'],
  ])('is marked when it is not holding its place, and asks for %s', async (_what, more, action) => {
    const text = await words([row({ sentBack: [5, 5, 4, 5, 5], othersAverage: 1.2, ...more }), birch({ waiting: true })]);
    expect(text).toContain(`Not holding its place: its runs were sent back 4.8× on average, those of the others 1.2×. ${action}`);
    expect(screen.getByText(/Not holding its place/).className).toContain('pipeline-reliability-warning');
    expect(screen.getByTestId('birch').textContent).not.toContain('Not holding');
  });

  it('belongs to the agent as it was saved, whatever it is called', async () => {
    render(<Probe members={[{ ...member(row()), name: 'renamed' }, { ...member(row()), name: 'other', effort: 'high' }, { ...member(birch()), name: 'third', model: '' }]} />);
    await waitFor(() => expect(screen.getByTestId('renamed').textContent).toMatch(/^Started 6 runs/));
    expect(screen.getByTestId('other').textContent).toBe('');
    expect(screen.getByTestId('third').textContent).toBe('');
  });

  it('explains the rule once, and not for an agent alone', async () => {
    render(<Probe />);
    const rule = await screen.findByText(/take turns to start a run/);
    expect(rule.textContent).toMatch(/random order.*sent back.*last 10 rotations.*5 checked runs.*twice as often/);
    cleanup();
    answers.trial = page([row({ othersAverage: null })]);
    render(<Probe members={[member(row())]} />);
    await waitFor(() => expect(screen.getByTestId('ash').textContent).toMatch(/^Started/));
    expect(screen.queryByText(/take turns/)).toBeNull();
  });
});

describe('reading them', () => {
  it('asks for one profile, again for another and after a change, and for none at all', async () => {
    answers['night shift'] = page([row()], 'trial');
    const view = render(<Probe />);
    await screen.findByText(/take turns/);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/crew-settings/starters?profile=trial&size=100']);
    view.rerender(<Probe version={2} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    view.rerender(<Probe version={2} profile="night shift" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(fetch.mock.calls[2][0]).toBe('/api/crew-settings/starters?profile=night%20shift&size=100');
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    view.rerender(<Probe version={2} profile={null} />);
    expect(screen.getByTestId('ash').textContent).toBe('');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('says why it could not, once', async () => {
    answers.trial = { status: 500, message: 'Invalid verifier evidence in run 1, step 2, attempt 1.' };
    render(<Probe />);
    expect((await screen.findByRole('alert')).textContent).toBe('How the agents did could not be read: Invalid verifier evidence in run 1, step 2, attempt 1.');
    expect(showToast.mock.calls).toEqual([[{ type: 'error', message: 'Invalid verifier evidence in run 1, step 2, attempt 1.' }]]);
    expect(screen.getByTestId('ash').textContent).toBe('');
  });

  it('refuses an answer it does not understand or that is not whole', async () => {
    for (const broken of [page([row({ started: -1 })]), { ...page([row()]), page: { currentPage: 0, size: 1, totalElements: 2, totalPages: 2, hasNextPage: true } }]) {
      answers.trial = broken;
      render(<Probe />);
      expect((await screen.findByRole('alert')).textContent).toMatch(/could not be read: Invalid crew/);
      cleanup();
    }
  });
});

describe('the warning before a run', () => {
  it('names each agent that is not holding its place, and only those', async () => {
    answers.trial = page([row({ sentBack: [5, 5, 4, 5, 5], othersAverage: 1.2, advice: 'raise_effort', nextEffort: 'high' }), birch({ waiting: true })]);
    render(<StarterWarnings profile="trial" />);
    expect((await screen.findByText(/ash is not holding its place/)).textContent)
      .toBe('ash is not holding its place: its runs were sent back 4.8× on average, those of the others 1.2×. Raise its effort to high in Settings → Agents.');
    expect(screen.queryByText(/birch/)).toBeNull();
  });

  it('is nothing at all when everyone holds it', async () => {
    const { container } = render(<StarterWarnings profile="trial" />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await fetch.mock.results[0].value;
    expect(container.textContent).toBe('');
  });
});
