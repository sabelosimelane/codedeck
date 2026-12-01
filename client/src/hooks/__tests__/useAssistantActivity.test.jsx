import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAssistantActivity } from '../useAssistantActivity';

const mocks = vi.hoisted(() => ({ listAssistantActivity: vi.fn() }));
vi.mock('../../utils/assistantApi', async original => ({ ...await original(), ...mocks }));
const showToast = vi.fn();
beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); mocks.listAssistantActivity.mockReset(); showToast.mockReset(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('keeps only non-idle projects and replaces them on the next poll', async () => {
  mocks.listAssistantActivity.mockResolvedValueOnce([{ project: 'Alpha', state: 'answering', background: [] }, { project: 'Beta', state: 'idle', background: [] }]).mockResolvedValue([]);
  const { result } = renderHook(() => useAssistantActivity(showToast));
  await waitFor(() => expect(result.current.get('Alpha')).toEqual({ state: 'answering', background: [] }));
  expect(result.current.has('Beta')).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(result.current.size).toBe(0);
});
it('does not overlap requests or update after unmount', async () => {
  let resolve;
  mocks.listAssistantActivity.mockReturnValue(new Promise(done => { resolve = done; }));
  const { result, unmount } = renderHook(() => useAssistantActivity(showToast));
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(mocks.listAssistantActivity).toHaveBeenCalledTimes(1);
  const previous = result.current;
  unmount();
  await act(async () => { resolve([{ project: 'Alpha', state: 'answering', background: [] }]); });
  expect(result.current).toBe(previous);
});
it('toasts once per failure streak and keeps the last value', async () => {
  mocks.listAssistantActivity.mockResolvedValueOnce([{ project: 'Alpha', state: 'answering', background: [] }]).mockRejectedValue(new Error('Activity unavailable'));
  const { result } = renderHook(() => useAssistantActivity(showToast));
  await waitFor(() => expect(result.current.has('Alpha')).toBe(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(showToast).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Activity unavailable' });
  expect(result.current.has('Alpha')).toBe(true);
  mocks.listAssistantActivity.mockResolvedValueOnce([]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(result.current.size).toBe(0);
});
