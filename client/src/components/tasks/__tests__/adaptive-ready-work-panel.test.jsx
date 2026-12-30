import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import RunClarificationsPanel from '../RunClarificationsPanel.jsx';
import * as api from '../../../utils/objectiveApi';
import { clarificationFixture, clarificationSummary, workFixture } from '../../../utils/__tests__/clarificationFixture.js';

vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const open = async (work, over) => {
  vi.spyOn(api, 'getRunClarifications').mockResolvedValue({ supported: true, verified: 1, held: 2, work, ...clarificationSummary([clarificationFixture()], over) });
  render(<RunClarificationsPanel runId={RUN} updatedAt="t1" />);
  const button = await screen.findByRole('button', { name: /^Needs your input/ });
  await act(async () => { fireEvent.click(button); });
};
const group = () => screen.getByRole('group', { name: 'Ready and waiting work' });
const lines = () => within(group()).getAllByRole('listitem').map(one => one.textContent);

describe('adaptive-ready-work in the task view', () => {
  it('does not say that nothing can be built while an answer has just released an item', async () => {
    await open(workFixture());
    expect(group().textContent).not.toContain('Nothing more can be built');
    expect(group().textContent).toContain('What is ready is taken up as soon as the members go on.');
  });

  it('shows ready and held items together with what each waits for', async () => {
    await open(workFixture());
    expect(lines()).toEqual([
      'T1 · Print the label: built', 'T2 · Clean up workspaces: waits for your answer to Q3', 'T3 · Weigh the parcel: ready',
      'T4 · List old workspaces: after T2', 'T5 · Sum the volume: being built', 'T6 · Save once: waits for the blocked repair R2',
    ]);
    expect(group().textContent).toContain('1 ready · 1 being built · 2 waiting');
    expect(screen.getByRole('form', { name: 'Question Q3' })).toBeTruthy();
  });

  it.each([
    [{ items: workFixture().items.filter(item => !['ready', 'building'].includes(item.state)) }, 'Nothing more can be built until you answer Q3. No agent works meanwhile.'],
    [{ waiting: null, asked: [] }, 'The members go on with what waits for nobody.'],
    [{ waiting: 'limit', asked: ['Q9'] }, 'A limit of the run is reached. Answer the question in the terminal to go on.'],
    [{ waiting: 'service', asked: ['Q9'] }, 'The members need an answer in the terminal to go on.'],
  ])('says what happens now for %j', async (over, words) => {
    await open(workFixture(over));
    expect(group().textContent).toContain(words);
  });

  it('does not ask again for an answer that is on its way', async () => {
    vi.spyOn(api, 'getRunClarifications').mockResolvedValue({ supported: true, verified: 1, held: 2, work: workFixture({ items: workFixture().items.filter(item => item.state === 'held') }), ...clarificationSummary([clarificationFixture({ state: 'answered', answer: 'Retain it' })]) });
    render(<RunClarificationsPanel runId={RUN} updatedAt="t1" />);
    const button = await screen.findByRole('button', { name: /^Needs your input/ });
    await act(async () => { fireEvent.click(button); });
    expect(group().textContent).toContain('Your answers are being passed on.');
  });

  it('says nothing of members at work when the run was stopped', async () => {
    await open(workFixture({ waiting: null, asked: [] }), { delivery: 'stopped' });
    expect(group().textContent).not.toContain('go on with');
  });

  it('shows what was used of the limits, and that it may be more', async () => {
    await open(workFixture());
    expect(group().textContent).toContain('Used so far: 12 of 60 minutes, 900 tokens');
    cleanup();
    await open(workFixture({ total: 130, budget: { minutesUsed: 12, minutesLimit: 60, tokensUsed: 900, tokensLimit: 5000, unknownTurns: 2 } }));
    expect(group().textContent).toContain('Used so far: 12 of 60 minutes, at least 900 of 5000 tokens');
    expect(group().textContent).toContain('124 more items are not listed');
  });

  it('shows no list when the server says nothing of it', async () => {
    await open(null);
    expect(screen.queryByRole('group', { name: 'Ready and waiting work' })).toBeNull();
  });
});
