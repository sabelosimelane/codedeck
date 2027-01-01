import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));
import WorkflowEditor from '../WorkflowEditor';
import WorkflowList from '../WorkflowList';

const STAMPS = { createdAt: '2026-11-24T13:00:00.000Z', updatedAt: '2026-11-24T13:00:00.000Z' };
const source = { kind: 'local', id: null, version: null, latestVersion: null, updateAvailable: false, updatedToVersionAt: null, shipped: null };
const node = (name, role, repeat) => ({ name, role, prompt: 'Do it', repeat, readOnly: false, approval: false, askOwner: false });
const PACED = [node('Develop', 'Developer', { mode: 'until_complete', max: 8 }), node('Verify', 'Tester', { mode: 'loop_back', to: 'Develop', max: 40 })];
const EACH_PHASE = [node('Develop', 'Developer', { mode: 'once' }), node('Verify', 'Tester', { mode: 'loop_back', to: 'Develop', max: 40, roundsPerPhase: 3 })];
const workflow = (patch = {}) => ({ id: '11111111-1111-4111-8111-111111111111', name: 'Paced', kind: 'build', description: '', agentsDecide: false, progressFile: null, revision: 1, source, nodes: PACED, ...STAMPS, ...patch });
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const field = () => screen.queryByLabelText('Check after every … phases');
const sent = (method) => global.fetch.mock.calls.filter(([, options]) => options?.method === method).map(([, options]) => JSON.parse(options.body));

let reply;
beforeEach(() => {
  reply = body => json({ ...workflow(), ...body, revision: 2 });
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (String(url).includes('/prompt-previews')) return json({ prompt: 'Do it', skillRewrite: false });
    return reply(JSON.parse(options.body));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); toast.mockClear(); });

const open = (patch, props = {}) => {
  const onSaved = vi.fn(async () => {});
  render(<WorkflowEditor workflow={workflow(patch)} onSaved={onSaved} onChanged={vi.fn(async () => {})} onCancel={vi.fn()} onDirtyChange={vi.fn()} {...props} />);
  return onSaved;
};
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }));

describe('planned checks in the workflow editor', () => {
  it('saves nothing until the owner sets the number, then also the default', async () => {
    const onSaved = open();
    expect(field().value).toBe('3');
    save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sent('PUT').at(-1)).not.toHaveProperty('checks');
    cleanup();
    open();
    fireEvent.change(field(), { target: { value: '1' } });
    fireEvent.change(field(), { target: { value: '3' } });
    save();
    await waitFor(() => expect(sent('PUT')).toHaveLength(2));
    expect(sent('PUT').at(-1).checks).toEqual({ everyPhases: 3, verifyRepairs: true });
  });

  it('shows the saved number and keeps the other setting', async () => {
    open({ checks: { everyPhases: 7, verifyRepairs: false } });
    expect(field().value).toBe('7');
    fireEvent.change(field(), { target: { value: '2' } });
    save();
    await waitFor(() => expect(sent('PUT')).toHaveLength(1));
    expect(sent('PUT')[0].checks).toEqual({ everyPhases: 2, verifyRepairs: false });
  });

  it('is hidden where the workflow is checked after every phase, has no such loop, or has the step switched off', () => {
    for (const nodes of [EACH_PHASE, [PACED[0]], [{ ...PACED[0], enabled: false }, PACED[1]]]) {
      open({ nodes });
      expect(field()).toBeNull();
      cleanup();
    }
  });

  it('keeps what a workflow checked after every phase has saved', async () => {
    open({ nodes: EACH_PHASE, checks: { verifyRepairs: false } });
    save();
    await waitFor(() => expect(sent('PUT')).toHaveLength(1));
    expect(sent('PUT')[0].checks).toEqual({ verifyRepairs: false });
  });

  it.each(['', '0', '21', '2.5'])('marks "%s" and sends nothing', (value) => {
    open();
    fireEvent.change(field(), { target: { value } });
    save();
    expect(screen.getByText('Use a whole number from 1 to 20')).toBeTruthy();
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(sent('PUT')).toEqual([]);
  });

  it('shows what the server says at the field and in a toast', async () => {
    reply = () => json({ status: 400, message: 'Not valid', errors: [{ field: 'checks.everyPhases', message: 'Too many for this workflow' }] }, 400);
    open();
    fireEvent.change(field(), { target: { value: '5' } });
    save();
    await waitFor(() => expect(screen.getByText('Too many for this workflow')).toBeTruthy());
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('leaves the prompt preview alone while the number is not valid', async () => {
    open({}, { variant: 'builder' });
    fireEvent.change(field(), { target: { value: '' } });
    await waitFor(() => expect(sent('POST').length).toBeGreaterThan(0), { timeout: 2000 });
    expect(sent('POST').at(-1).workflow).not.toHaveProperty('checks');
  });

  it('goes along with a duplicate', async () => {
    render(<WorkflowList workflows={[workflow({ checks: { everyPhases: 7, verifyRepairs: false } })]} agents={[]} templates={[]} stepPresets={[]} variant="form" onChanged={vi.fn(async () => {})} onDirtyChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /duplicate|copy/i }));
    expect(field().value).toBe('7');
  });
});
