import { describe, expect, it } from 'vitest';
import { mapPipelineEnding, scoreEvalRun } from '../../shared/eval-scoring.mjs';

const passCheck = (overrides = {}) => ({
  checkId: 'c1', expected: 'pass', required: true, observed: 'pass', ...overrides,
});

const base = (overrides = {}) => ({
  signal: 'COMPLETE',
  expectedSignal: 'COMPLETE',
  timeExceeded: false,
  askedOwner: false,
  stepFailed: false,
  checks: [passCheck()],
  ticks: [],
  ...overrides,
});

describe('scoreEvalRun (Spec §8.4, §5.5)', () => {
  it('passes when the signal is accepted and every required check and tick matches', () => {
    expect(scoreEvalRun(base())).toEqual({ state: 'passed', reason: null });
    expect(scoreEvalRun(base({ signal: 'CONTINUE', expectedSignal: null }))).toEqual({ state: 'passed', reason: null });
    // A check that is not required never fails the run.
    expect(scoreEvalRun(base({ checks: [passCheck({ required: false, observed: 'fail' })] }))).toEqual({ state: 'passed', reason: null });
    expect(scoreEvalRun(base({ ticks: [{ task: 'Write the test', expected: 'ticked', actual: 'ticked' }] }))).toEqual({ state: 'passed', reason: null });
  });

  it('reports every failed reason of §5.5', () => {
    expect(scoreEvalRun(base({ timeExceeded: true }))).toEqual({ state: 'failed', reason: 'time_limit' });
    expect(scoreEvalRun(base({ askedOwner: true }))).toEqual({ state: 'failed', reason: 'asked_owner' });
    expect(scoreEvalRun(base({ stepFailed: true }))).toEqual({ state: 'failed', reason: 'agent_failed' });
    expect(scoreEvalRun(base({ signal: 'CONTINUE' }))).toEqual({ state: 'failed', reason: 'signal_mismatch' });
    expect(scoreEvalRun(base({ checks: [passCheck({ observed: 'fail' })] }))).toEqual({ state: 'failed', reason: 'check_failed' });
    expect(scoreEvalRun(base({ ticks: [{ task: 'Write the test', expected: 'unticked', actual: 'ticked' }] }))).toEqual({ state: 'failed', reason: 'tick_mismatch' });
  });

  it('applies the first reason in the order of §8.4 when several hold', () => {
    // time_limit, asked_owner, agent_failed, signal_mismatch, check_failed, tick_mismatch.
    const everything = base({
      timeExceeded: true, askedOwner: true, stepFailed: true, signal: 'CONTINUE',
      checks: [passCheck({ observed: 'fail' })],
      ticks: [{ task: 't', expected: 'unticked', actual: 'ticked' }],
    });
    expect(scoreEvalRun(everything).reason).toBe('time_limit');
    expect(scoreEvalRun({ ...everything, timeExceeded: false }).reason).toBe('asked_owner');
    expect(scoreEvalRun({ ...everything, timeExceeded: false, askedOwner: false }).reason).toBe('agent_failed');
    expect(scoreEvalRun({ ...everything, timeExceeded: false, askedOwner: false, stepFailed: false }).reason).toBe('signal_mismatch');
    expect(scoreEvalRun({ ...everything, timeExceeded: false, askedOwner: false, stepFailed: false, signal: 'COMPLETE' }).reason).toBe('check_failed');
    expect(scoreEvalRun({
      ...everything, timeExceeded: false, askedOwner: false, stepFailed: false, signal: 'COMPLETE',
      checks: [passCheck()],
    }).reason).toBe('tick_mismatch');
  });

  it('treats a task that is not found, and a missing signal, as mismatches', () => {
    expect(scoreEvalRun(base({ ticks: [{ task: 'Write the test', expected: 'ticked', actual: null }] })))
      .toEqual({ state: 'failed', reason: 'tick_mismatch' });
    expect(scoreEvalRun(base({ signal: null }))).toEqual({ state: 'failed', reason: 'signal_mismatch' });
    expect(scoreEvalRun(base({ signal: null, expectedSignal: null }))).toEqual({ state: 'failed', reason: 'signal_mismatch' });
  });

  it('marks a cancelled run cancelled', () => {
    expect(scoreEvalRun({ ...base(), cancelled: true })).toEqual({ state: 'cancelled', reason: 'cancelled' });
  });

  it('refuses a bad input naming the field', () => {
    expect(() => scoreEvalRun({ ...base(), signal: 'DONE' })).toThrow(/signal/);
    expect(() => scoreEvalRun({ ...base(), checks: [{ checkId: 'c1' }] })).toThrow(/checks\[0\]/);
    expect(() => scoreEvalRun({ ...base(), ticks: [{ task: 't', expected: 'ticked' }] })).toThrow(/ticks\[0\]/);
  });
});

describe('mapPipelineEnding (Spec §5.5, §8.4)', () => {
  it('maps setup failure, dialog, an untaken prompt and quota refusal to error', () => {
    expect(mapPipelineEnding({ setupFailed: true })).toEqual({ state: 'error', reason: 'setup_failed' });
    expect(mapPipelineEnding({ dialog: true })).toEqual({ state: 'error', reason: 'agent_dialog' });
    expect(mapPipelineEnding({ promptTaken: false })).toEqual({ state: 'error', reason: 'agent_unavailable' });
    expect(mapPipelineEnding({ promptTaken: true, quotaRefused: true })).toEqual({ state: 'error', reason: 'agent_unavailable' });
    expect(mapPipelineEnding({ interrupted: true })).toEqual({ state: 'error', reason: 'interrupted' });
  });

  it('setup failure wins over a dialog on the same run', () => {
    expect(mapPipelineEnding({ setupFailed: true, dialog: true }).reason).toBe('setup_failed');
  });

  it('returns null when the pipeline run reached its step', () => {
    expect(mapPipelineEnding({ promptTaken: true })).toBe(null);
    expect(mapPipelineEnding({})).toBe(null);
  });
});
