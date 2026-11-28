import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));

const api = vi.hoisted(() => {
  class TestEvalApiError extends Error {
    constructor(message, { errors = [] } = {}) {
      super(message);
      this.errors = errors;
    }
  }
  return {
    EvalApiError: TestEvalApiError,
    TestEvalApiError,
    listEvalCases: vi.fn(),
    createEvalCase: vi.fn(),
    updateEvalCase: vi.fn(),
    setEvalCaseState: vi.fn(),
    deleteEvalCase: vi.fn(),
    validateEvalCase: vi.fn(),
    listEvalRuns: vi.fn(),
    getEvalRun: vi.fn(),
  };
});
vi.mock('../../../utils/evalsApi', () => api);

const pipelinesApi = vi.hoisted(() => ({
  getRun: vi.fn(),
  listRunNotes: vi.fn(),
}));
vi.mock('../../../utils/pipelinesApi', () => pipelinesApi);

vi.mock('../../Terminal', () => ({
  default: (props) => (
    <div data-testid={`eval-terminal-${props.sessionId}`} data-readonly={String(props.readOnly)} />
  ),
}));

import EvalCases from '../EvalCases';

const ID = '7a000000-0000-4000-8000-000000000001';
const COMMIT = 'a'.repeat(40);
const evaluation = (overrides = {}) => ({
  id: ID, name: 'Value case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api',
  state: 'draft', revision: 1,
  manifest: {
    sourceCommit: COMMIT, seed: null, seedCommitted: false, solution: null, prompt: 'Do it.',
    readOnly: false, progressFile: null, notes: [], setup: false,
    checks: [{ id: 'value-check', label: 'value', command: 'exit 0', patch: false, expect: 'pass', before: 'fail', required: true, timeoutSec: 60 }],
    ticks: [], signal: null, hiddenCommit: COMMIT, hiddenPaths: [], referenceSec: 60, timeLimitSec: 120,
  },
  files: [{ name: 'source.tar', bytes: 512 }],
  validation: null,
  createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:00:00.000Z',
  ...overrides,
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('EvalCases', () => {
  it('lists cases per role with state and the last validation', async () => {
    api.listEvalCases.mockResolvedValue([evaluation({
      state: 'ready',
      validation: { revision: 1, at: '2026-11-28T10:20:40.000Z', passed: true, before: [], after: [], problems: [] },
    })]);
    render(<EvalCases />);
    expect(await screen.findByText('Value case')).toBeTruthy();
    expect(screen.getByText(/Developer/)).toBeTruthy();
    expect(screen.getByText('ready')).toBeTruthy();
    expect(screen.getByText(/Validation passed/)).toBeTruthy();
  });

  it('shows field errors at the field when creation fails validation', async () => {
    api.listEvalCases.mockResolvedValue([]);
    const error = new api.TestEvalApiError('One or more fields failed validation.');
    error.errors = [
      { field: 'name', message: 'Use 1–80 characters' },
      { field: 'checks[0].command', message: 'Use 1–2000 characters' },
    ];
    api.createEvalCase.mockRejectedValue(error);
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('New case'));
    fireEvent.click(screen.getByText('Create case'));
    expect(await screen.findByText(/Use 1–80 characters/)).toBeTruthy();
    // The check error names its field and appears at the checks field.
    expect(screen.getByText(/checks\[0\]\.command/)).toBeTruthy();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('shows validation problems in words', async () => {
    api.listEvalCases.mockResolvedValue([evaluation()]);
    api.validateEvalCase.mockResolvedValue({
      revision: 1, at: '2026-11-28T10:20:40.000Z', passed: false,
      before: [{ checkId: 'value-check', expected: 'fail', observed: 'pass', exitCode: 0, ms: 12 }],
      after: null, problems: ['Check value-check was pass before the solution but must be fail.'],
    });
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('Validate'));
    expect(await screen.findByText(/Check value-check was pass before the solution but must be fail\./)).toBeTruthy();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('retires and deletes with a toast for every outcome', async () => {
    api.listEvalCases.mockResolvedValue([evaluation({ state: 'ready', revision: 2 })]);
    api.setEvalCaseState.mockResolvedValue(evaluation({ state: 'retired', revision: 2 }));
    api.deleteEvalCase.mockResolvedValue({});
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('Retire'));
    await waitFor(() => expect(api.setEvalCaseState).toHaveBeenCalledWith(ID, { state: 'retired', revision: 2 }));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));

    fireEvent.click(await screen.findByText('Delete'));
    await waitFor(() => expect(api.deleteEvalCase).toHaveBeenCalledWith(ID));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('restores a retired case with a toast', async () => {
    api.listEvalCases.mockResolvedValue([evaluation({ state: 'retired', revision: 2 })]);
    api.setEvalCaseState.mockResolvedValue(evaluation({ state: 'draft', revision: 2 }));
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('Restore'));
    await waitFor(() => expect(api.setEvalCaseState).toHaveBeenCalledWith(ID, { state: 'draft', revision: 2 }));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('expands a case eval runs with check results, ticks and the signal', async () => {
    const RID = 'b0000001-0000-4000-8000-000000000001';
    api.listEvalCases.mockResolvedValue([evaluation()]);
    api.listEvalRuns.mockResolvedValue([{
      id: RID, batchId: RID, caseId: ID, caseRevision: 1, ordinal: 1, retryOf: null,
      state: 'failed', reason: 'check_failed', pipelineRunId: null, activeMs: 61000,
      results: {
        signal: 'COMPLETE',
        checks: [{ checkId: 'value-check', expected: 'pass', observed: 'fail', exitCode: 1, ms: 12, timedOut: false, tail: 'value was 1' }],
        ticks: [{ task: 'Write the test', expected: 'unticked', actual: 'ticked' }],
      },
      startedAt: '2026-11-28T12:00:00.000Z', finishedAt: '2026-11-28T12:01:01.000Z',
    }]);
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('Runs'));
    await waitFor(() => expect(api.listEvalRuns).toHaveBeenCalledWith({ caseId: ID }));
    expect(await screen.findByText('failed')).toBeTruthy();
    expect(screen.getByText('check_failed')).toBeTruthy();
    fireEvent.click(screen.getByText(/Run 1/));
    expect(await screen.findByText(/expected pass, observed fail/)).toBeTruthy();
    expect(screen.getByText(/12 ms/)).toBeTruthy();
    expect(screen.getByText(/value was 1/)).toBeTruthy();
    expect(screen.getByText(/Write the test/)).toBeTruthy();
    expect(screen.getByText(/signal COMPLETE/)).toBeTruthy();
  });

  it('shows a run notes read-only and its terminal read-only when the session lives', async () => {
    const RID = 'b0000002-0000-4000-8000-000000000002';
    const PID = 'c0000002-0000-4000-8000-000000000002';
    api.listEvalCases.mockResolvedValue([evaluation()]);
    api.listEvalRuns.mockResolvedValue([{
      id: RID, batchId: RID, caseId: ID, caseRevision: 1, ordinal: 1, retryOf: null,
      state: 'passed', reason: null, pipelineRunId: PID, activeMs: 5000,
      results: { signal: 'COMPLETE', checks: [], ticks: [] },
      startedAt: '2026-11-28T12:00:00.000Z', finishedAt: '2026-11-28T12:00:05.000Z',
    }]);
    pipelinesApi.listRunNotes.mockResolvedValue({
      notes: [{ id: 'n1', stepName: 'Develop', pass: 1, summary: 'Did the thing', content: 'Changed value to two.' }],
      hasNextPage: false,
    });
    pipelinesApi.getRun.mockResolvedValue({
      id: PID, steps: [{ sessionId: 'eval-session-1', priorSessionIds: [] }],
    });
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('Runs'));
    fireEvent.click(await screen.findByText(/Run 1/));
    fireEvent.click(await screen.findByText('Notes'));
    expect(await screen.findByText(/Did the thing/)).toBeTruthy();
    expect(screen.getByText(/Changed value to two/)).toBeTruthy();
    fireEvent.click(screen.getByText('Terminal'));
    expect(await screen.findByTestId('eval-terminal-eval-session-1')).toBeTruthy();
    expect(screen.getByTestId('eval-terminal-eval-session-1').dataset.readonly).toBe('true');
  });

  it('says the terminal closed with scoring when no session lives', async () => {
    const RID = 'b0000003-0000-4000-8000-000000000003';
    const PID = 'c0000003-0000-4000-8000-000000000003';
    api.listEvalCases.mockResolvedValue([evaluation()]);
    api.listEvalRuns.mockResolvedValue([{
      id: RID, batchId: RID, caseId: ID, caseRevision: 1, ordinal: 1, retryOf: null,
      state: 'passed', reason: null, pipelineRunId: PID, activeMs: 5000,
      results: { signal: 'COMPLETE', checks: [], ticks: [] },
      startedAt: '2026-11-28T12:00:00.000Z', finishedAt: '2026-11-28T12:00:05.000Z',
    }]);
    pipelinesApi.getRun.mockResolvedValue({ id: PID, steps: [{ sessionId: null, priorSessionIds: [] }] });
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('Runs'));
    fireEvent.click(await screen.findByText(/Run 1/));
    fireEvent.click(screen.getByText('Terminal'));
    expect(await screen.findByText(/terminals were closed/)).toBeTruthy();
  });

  it('keeps the role and the kind fixed when a case is edited', async () => {
    api.listEvalCases.mockResolvedValue([evaluation()]);
    render(<EvalCases />);
    fireEvent.click(await screen.findByText('Edit'));
    expect(screen.getByLabelText('Role').disabled).toBe(true);
    expect(screen.getByLabelText('Kind').disabled).toBe(true);
    expect(screen.getByLabelText('Project').disabled).toBe(true);
    expect(screen.getByLabelText('Repository').disabled).toBe(true);
  });
});

it('opens the create form with every drafted field and leaves the owner’s fields editable', async () => {
  api.listEvalCases.mockResolvedValue([]);
  const draft = { role: 'Reviewer', kind: 'reviewer', project: 'shop', repository: 'api', sourceCommit: COMMIT,
    prompt: 'Review the frozen accounts input', readOnly: true, progressFile: 'docs/todo.md',
    notes: [{ name: '01-develop.md', content: 'Earlier round note' }], setup: true, referenceSec: 350, timeLimitSec: 700 };
  render(<EvalCases draft={draft} />);
  const form = await screen.findByRole('dialog', { name: 'New eval case' });
  expect(form).toBeTruthy();
  for (const [label, value] of Object.entries({
    Role: 'Reviewer', Kind: 'reviewer', Project: 'shop', Repository: 'api', 'Source commit': COMMIT,
    Prompt: draft.prompt, 'Progress file': draft.progressFile, 'Reference seconds': '350', 'Time limit seconds': '700',
    Name: '', Seed: 'null', Solution: 'null', 'Hidden paths': '', Checks: '[]', Ticks: '[]',
  })) {
    const input = screen.getByLabelText(label, { exact: true });
    expect(input.value).toBe(value);
    expect(input.disabled).toBe(false);
  }
  expect(JSON.parse(screen.getByLabelText('Notes').value)).toEqual(draft.notes);
  expect(screen.getByLabelText('Read-only step').checked).toBe(true);
  expect(screen.getByLabelText('Setup step first').checked).toBe(true);
  expect(api.createEvalCase).not.toHaveBeenCalled();
});
