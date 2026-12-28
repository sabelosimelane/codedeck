import { expect, it } from 'vitest';
import { parseRun, parseRunAutonomy } from '../pipelineRunRecords.js';
import { validRun } from './pipelineRunFixture.js';

it('reads pre-Adaptive running and stopped responses and keeps Stop authoritative', () => {
  // This wire fixture and its strict reader also exist at e40b943a.
  const running = validRun('Sample');
  const finishedAt = '2026-11-13T12:01:00.000Z';
  const stopped = {
    ...running, status: 'stopped', stopReason: 'user', finishedAt, updatedAt: finishedAt,
    steps: [{ ...running.steps[0], status: 'stopped', finishedAt, elapsedMs: 60_000 }],
    actions: { ...running.actions, stop: false, resume: true },
  };

  expect(parseRun(running)).toEqual(running);
  expect(parseRun(stopped)).toEqual(stopped);
  expect(() => parseRunAutonomy(running)).not.toThrow();
  expect(() => parseRunAutonomy(stopped)).not.toThrow();
  expect(() => parseRun({ ...stopped, stopReason: 'scope_hold' })).toThrow(/field stopReason/);
});
