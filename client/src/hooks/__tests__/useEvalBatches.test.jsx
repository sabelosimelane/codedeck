import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const { listEvalBatches, getEvalBatch, showToast } = vi.hoisted(() => ({
  listEvalBatches: vi.fn(), getEvalBatch: vi.fn(), showToast: vi.fn(),
}));
vi.mock('../../utils/evalsApi', () => ({ listEvalBatches, getEvalBatch }));
vi.mock('../../components/ToastContext', () => ({ useToast: () => ({ showToast }) }));
import { useEvalBatches, noteEvalBatchesStarted } from '../useEvalBatches';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('reads only while working, serializes refreshes and toasts a finished batch once wherever mounted', async () => {
  vi.useFakeTimers();
  const batch = { id: 'done', state: 'running', role: 'Developer', agentName: 'Fast developer',
    cases: Array.from({ length: 3 }, () => ({ result: 'passed', medianActiveMs: 960_000 })) };
  const cancelled = { ...batch, id: 'cancelled', role: 'Reviewer' };
  let available = [];
  let unblock;
  listEvalBatches.mockImplementation(async ({ state }) => {
    if (state === 'queued' && unblock === undefined && available.length) {
      await new Promise(resolve => { unblock = resolve; });
    }
    return state === 'running' ? available : [];
  });
  getEvalBatch.mockImplementation(async id => id === batch.id
    ? { ...batch, state: 'done' } : { ...cancelled, state: 'cancelled' });
  const { result } = renderHook(() => useEvalBatches());
  await act(async () => {});
  expect(listEvalBatches).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(listEvalBatches).toHaveBeenCalledTimes(2);
  available = [batch, cancelled];
  await act(async () => noteEvalBatchesStarted(available));
  expect(result.current.working.map(item => item.id)).toEqual(['done', 'cancelled']);
  expect(listEvalBatches).toHaveBeenCalledTimes(3);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(listEvalBatches).toHaveBeenCalledTimes(3);
  await act(async () => unblock());
  expect(listEvalBatches).toHaveBeenCalledTimes(4);
  available = [];
  await act(() => vi.advanceTimersByTimeAsync(4999));
  expect(listEvalBatches).toHaveBeenCalledTimes(4);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(listEvalBatches).toHaveBeenCalledTimes(6);
  expect(getEvalBatch.mock.calls.map(([id]) => id).sort()).toEqual(['cancelled', 'done']);
  expect(showToast).toHaveBeenCalledExactlyOnceWith({ type: 'success', message: 'Fast developer · Developer: qualified in 48m' });
  expect(result.current.working).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(listEvalBatches).toHaveBeenCalledTimes(6);
  expect(showToast).toHaveBeenCalledTimes(1);
});

it('resumes polling for queued batches on mount and reports failed and incomplete results', async () => {
  vi.useFakeTimers();
  const passed = { result: 'passed', medianActiveMs: 1000 };
  const failed = { id: 'failed', state: 'queued', role: 'Reviewer', agentName: 'Careful reviewer',
    cases: [passed, passed, { result: 'failed' }] };
  const incomplete = { id: 'incomplete', state: 'queued', role: 'Tester', agentName: 'Fast tester',
    cases: [passed, passed, { result: 'incomplete' }] };
  let queued = [failed, incomplete];
  listEvalBatches.mockImplementation(async ({ state }) => state === 'queued' ? queued : []);
  getEvalBatch.mockImplementation(async id => ({ ...(id === failed.id ? failed : incomplete), state: 'done' }));
  const { result } = renderHook(() => useEvalBatches());
  await act(async () => {});
  expect(result.current.working).toEqual(queued);
  expect(showToast).not.toHaveBeenCalled();
  queued = [];
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(result.current.working).toEqual([]);
  expect(showToast.mock.calls).toEqual([
    [{ type: 'warning', message: 'Careful reviewer · Reviewer: failed 1 of 3' }],
    [{ type: 'warning', message: 'Fast tester · Tester: incomplete' }],
  ]);
});
