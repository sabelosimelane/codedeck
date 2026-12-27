// @vitest-environment node
import { expect, it } from 'vitest';
import { TIME_FRAMES, periodOf, customProblem } from '../timeFrames';

it('lists the seven frames in order and calculates rolling periods', () => {
  expect(TIME_FRAMES.map((frame) => frame.id)).toEqual(['recent', 'day', 'week', 'month', 'quarter', 'all', 'custom']);
  const now = new Date('2026-10-12T12:00:00.000Z');
  expect(periodOf({ id: 'recent' }, now)).toBeNull();
  expect(periodOf({ id: 'day' }, now)).toEqual({ from: '2026-10-11T12:00:00.000Z', to: null });
  expect(periodOf({ id: 'week' }, now)).toEqual({ from: '2026-10-05T12:00:00.000Z', to: null });
  expect(periodOf({ id: 'month' }, now)).toEqual({ from: '2026-09-12T12:00:00.000Z', to: null });
  expect(periodOf({ id: 'quarter' }, now)).toEqual({ from: '2026-07-14T12:00:00.000Z', to: null });
  expect(periodOf({ id: 'all' }, now)).toEqual({ from: '1970-01-01T00:00:00.000Z', to: null });
});

it('uses inclusive local calendar dates and validates both custom inputs', () => {
  const result = periodOf({ id: 'custom', from: '2026-03-28', to: '2026-03-29' });
  expect(result.from).toBe(new Date(2026, 2, 28).toISOString());
  expect(result.to).toBe(new Date(2026, 2, 30).toISOString());
  expect(customProblem({ from: '', to: '' })).toBe('Choose both dates.');
  expect(customProblem({ from: '0202-03-28', to: '2026-03-29' })).toBe('Choose both dates.');
  expect(customProblem({ from: '1970-01-01', to: '2026-03-29' })).toBeNull();
  expect(customProblem({ from: '2026-03-30', to: '2026-03-29' })).toBe('The first date must not be after the last.');
  expect(customProblem({ from: '2026-03-28', to: '2026-03-29' })).toBeNull();
  expect(() => periodOf({ id: 'custom', from: 'bad', to: '2026-03-29' })).toThrow('from');
  expect(() => periodOf({ id: 'unknown' })).toThrow('id');
});
