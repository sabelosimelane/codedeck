import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import RunDeferrals from '../RunDeferrals.jsx';
import * as pipelinesApi from '../../../utils/pipelinesApi';

const toast = vi.fn();
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  toast.mockReset();
});

const checks = [
  { id: 'owner.release', kind: 'check', outcome: 'skip', note: 'Owner check after the commit', deferred: false },
  { id: 'AC-7', kind: 'requirement', outcome: null, note: null, deferred: false },
  { id: 'suite.sockets', kind: 'check', outcome: 'flaky', note: 'Fails one run in four at base', deferred: true },
];
const row = id => screen.getByText(id).closest('li');
const reasonBox = () => screen.getByLabelText('Why the selected checks are deferred');
const deferButton = () => screen.getByRole('button', { name: /^Defer \d+ selected$|^Defer selected$/ });

describe('RunDeferrals', () => {
  it('lists each check with how it stands and lets only one not deferred yet be ticked', () => {
    render(<RunDeferrals runId="run-1" checks={checks} onRecorded={() => {}} />);
    expect(within(row('owner.release')).getByText(/skipped/i)).toBeTruthy();
    expect(within(row('owner.release')).getByText('Owner check after the commit')).toBeTruthy();
    expect(within(row('AC-7')).getByText(/no proof recorded/i)).toBeTruthy();
    expect(within(row('suite.sockets')).getByText(/deferred by you/i)).toBeTruthy();
    expect(within(row('suite.sockets')).queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Select owner.release' })).toBeTruthy();
  });

  it('needs both a ticked check and a reason before it can record', () => {
    render(<RunDeferrals runId="run-1" checks={checks} onRecorded={() => {}} />);
    expect(deferButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select AC-7' }));
    expect(deferButton().disabled).toBe(true);
    fireEvent.change(reasonBox(), { target: { value: '   ' } });
    expect(deferButton().disabled).toBe(true);
    fireEvent.change(reasonBox(), { target: { value: 'Later' } });
    expect(deferButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select AC-7' }));
    expect(deferButton().disabled).toBe(true);
  });

  it('records every ticked check with the one reason, says so and asks for a reload', async () => {
    const defer = vi.spyOn(pipelinesApi, 'deferRunCheck').mockResolvedValue({ id: 'e1' });
    const onRecorded = vi.fn();
    render(<RunDeferrals runId="run-1" checks={checks} onRecorded={onRecorded} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('checkbox', { name: 'Select owner.release' }).checked).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'Select AC-7' }).checked).toBe(true);
    fireEvent.change(reasonBox(), { target: { value: '  I check these after the commit  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Defer 2 selected' }));
    await waitFor(() => expect(onRecorded).toHaveBeenCalledTimes(1));
    expect(defer.mock.calls).toEqual([
      ['run-1', { checkId: 'owner.release', reason: 'I check these after the commit' }],
      ['run-1', { checkId: 'AC-7', reason: 'I check these after the commit' }],
    ]);
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Deferred 2 checks' });
    expect(reasonBox().value).toBe('');
  });

  it('names the check the backend refused, keeps it ticked with the reason and still records the others', async () => {
    const defer = vi.spyOn(pipelinesApi, 'deferRunCheck').mockImplementation(async (_run, { checkId }) => {
      if (checkId === 'AC-7') throw new Error('This check failed in this run.');
      return { id: 'e1' };
    });
    const onRecorded = vi.fn();
    render(<RunDeferrals runId="run-1" checks={checks} onRecorded={onRecorded} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    fireEvent.change(reasonBox(), { target: { value: 'Later' } });
    fireEvent.click(screen.getByRole('button', { name: 'Defer 2 selected' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not defer AC-7: This check failed in this run.' }));
    expect(defer).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Deferred 1 check' });
    expect(onRecorded).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('checkbox', { name: 'Select AC-7' }).checked).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'Select owner.release' }).checked).toBe(false);
    expect(reasonBox().value).toBe('Later');
  });

  it('reports a failure to reach the backend and records nothing as done', async () => {
    vi.spyOn(pipelinesApi, 'deferRunCheck').mockRejectedValue(new Error('Server unreachable'));
    const onRecorded = vi.fn();
    render(<RunDeferrals runId="run-1" checks={checks} onRecorded={onRecorded} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select AC-7' }));
    fireEvent.change(reasonBox(), { target: { value: 'Later' } });
    fireEvent.click(screen.getByRole('button', { name: 'Defer 1 selected' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not defer AC-7: Server unreachable' }));
    expect(onRecorded).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('offers nothing to tick or record once every check is deferred', () => {
    render(<RunDeferrals runId="run-1" checks={[checks[2]]} onRecorded={() => {}} />);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByLabelText('Why the selected checks are deferred')).toBeNull();
  });
});
